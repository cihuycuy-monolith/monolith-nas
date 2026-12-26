package main

import (
	"crypto/rand"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"sort"
	"strings"
	"syscall"
	"time"
)

// clean menormalkan path. os.Root tetap menjadi pagar utama, termasuk untuk symlink.
func clean(p string) (string, bool) {
	if len(p) > 4096 || strings.ContainsRune(p, 0) {
		return "", false
	}
	p = strings.TrimPrefix(path.Clean("/"+p), "/")
	// Nama .monolithos* milik internal (Recycle Bin, unggahan sementara).
	for _, part := range strings.Split(p, "/") {
		if strings.HasPrefix(part, ".monolithos") {
			return "", false
		}
	}
	if p == "" {
		p = "."
	}
	return p, true
}

// protected: akar, folder sistem, dan titik mount tidak boleh diubah namanya atau dihapus.
func (s *Server) protected(p string) bool {
	if p == "." || p == "drives" || p == "media" || strings.HasPrefix(p, ".monolithos") {
		return true
	}
	if name, ok := strings.CutPrefix(p, "drives/"); ok && !strings.Contains(name, "/") {
		return true
	}
	for _, sh := range s.store.snapshot().Shares {
		if p == sh.Folder {
			return true
		}
	}
	return false
}

// writable menolak path lewat symlink (bisa melewati perlindungan) dan penulisan
// ke drives/ yang diskinya tidak ter-mount (data akan jatuh ke disk sistem).
func (s *Server) writable(w http.ResponseWriter, p string) bool {
	parts := strings.Split(p, "/")
	for i := 1; i < len(parts); i++ {
		if fi, err := s.root.Lstat(strings.Join(parts[:i], "/")); err == nil && fi.Mode()&fs.ModeSymlink != 0 {
			fail(w, 403, "tidak bisa mengubah lewat symlink")
			return false
		}
	}
	if name, ok := driveName(p); ok && (name == p[len("drives/"):] || !s.mounted(s.mountPoint(name))) {
		fail(w, 409, "disk tidak ter-mount atau folder dilindungi")
		return false
	}
	return true
}

func pathArg(w http.ResponseWriter, p string) (string, bool) {
	c, ok := clean(p)
	if !ok {
		fail(w, 400, "path tidak valid")
	}
	return c, ok
}

func fileError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		fail(w, 404, "tidak ditemukan")
	case errors.Is(err, fs.ErrExist):
		fail(w, 409, "sudah ada")
	case errors.Is(err, syscall.ENOSPC):
		fail(w, 507, "disk penuh")
	default:
		fail(w, 400, "operasi file ditolak")
	}
}

type entry struct {
	Name string    `json:"name"`
	Dir  bool      `json:"dir"`
	Size int64     `json:"size"`
	Mod  time.Time `json:"mod"`
}

func (s *Server) listFiles(w http.ResponseWriter, r *http.Request) {
	p, ok := pathArg(w, r.URL.Query().Get("path"))
	if !ok {
		return
	}
	d, err := s.root.OpenFile(p, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NONBLOCK, 0)
	if err != nil {
		fileError(w, err)
		return
	}
	defer d.Close()
	des, err := d.ReadDir(10_000)
	if err != nil && err != io.EOF {
		fileError(w, err)
		return
	}
	out := []entry{}
	for _, de := range des {
		i, err := de.Info()
		if err != nil || strings.HasPrefix(de.Name(), ".monolithos") {
			continue
		}
		out = append(out, entry{de.Name(), de.IsDir(), i.Size(), i.ModTime()})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Dir != out[j].Dir {
			return out[i].Dir
		}
		return out[i].Name < out[j].Name
	})
	writeJSON(w, 200, out)
}

func (s *Server) download(w http.ResponseWriter, r *http.Request) {
	p, ok := pathArg(w, r.URL.Query().Get("path"))
	if !ok {
		return
	}
	f, err := s.root.OpenFile(p, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		fileError(w, err)
		return
	}
	defer f.Close()
	i, err := f.Stat()
	if err != nil || !i.Mode().IsRegular() {
		fail(w, 400, "bukan file biasa")
		return
	}
	// Selalu unduhan: file HTML/SVG tidak pernah dijalankan di origin dashboard.
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": i.Name()}))
	w.Header().Set("Content-Type", "application/octet-stream")
	http.ServeContent(w, r, "", i.ModTime(), f)
}

// idleReader memutus unggahan yang macet tanpa membatasi ukuran file besar.
type idleReader struct {
	r  io.Reader
	rc *http.ResponseController
}

func (i idleReader) Read(p []byte) (int, error) {
	_ = i.rc.SetReadDeadline(time.Now().Add(time.Minute))
	return i.r.Read(p)
}

func (s *Server) upload(w http.ResponseWriter, r *http.Request) {
	p, ok := pathArg(w, r.URL.Query().Get("path"))
	if !ok || p == "." {
		if ok {
			fail(w, 400, "nama file kosong")
		}
		return
	}
	if !s.writable(w, p) {
		return
	}
	if _, err := s.root.Lstat(p); err == nil {
		fail(w, 409, "file sudah ada")
		return
	}
	tmp := path.Join(path.Dir(p), ".monolithos-upload-"+rand.Text())
	f, err := s.root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
	if err != nil {
		fileError(w, err)
		return
	}
	defer s.root.Remove(tmp)
	_, err = io.Copy(f, idleReader{r.Body, http.NewResponseController(w)})
	if err == nil && s.uid >= 0 {
		err = f.Chown(s.uid, s.gid)
	}
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		fileError(w, err)
		return
	}
	// Link gagal bila target sudah ada (atomik); rename sebagai cadangan untuk FAT/exFAT.
	err = s.root.Link(tmp, p)
	if err != nil && !errors.Is(err, fs.ErrExist) {
		if _, e := s.root.Lstat(p); errors.Is(e, fs.ErrNotExist) {
			err = s.root.Rename(tmp, p)
		}
	}
	if err != nil {
		fileError(w, err)
		return
	}
	writeJSON(w, 201, map[string]bool{"ok": true})
}

func (s *Server) mkdir(w http.ResponseWriter, r *http.Request) {
	var q struct{ Path string }
	if !readJSON(w, r, &q) {
		return
	}
	p, ok := pathArg(w, q.Path)
	if !ok {
		return
	}
	if !s.writable(w, p) {
		return
	}
	if err := s.root.Mkdir(p, 0o750); err != nil {
		fileError(w, err)
		return
	}
	if s.uid >= 0 {
		if err := s.root.Lchown(p, s.uid, s.gid); err != nil {
			fileError(w, err)
			return
		}
	}
	writeJSON(w, 201, map[string]bool{"ok": true})
}

func (s *Server) rename(w http.ResponseWriter, r *http.Request) {
	var q struct{ From, To string }
	if !readJSON(w, r, &q) {
		return
	}
	from, ok := pathArg(w, q.From)
	if !ok {
		return
	}
	to, ok := pathArg(w, q.To)
	if !ok {
		return
	}
	if s.protected(from) || s.protected(to) {
		fail(w, 403, "folder ini dilindungi")
		return
	}
	if !s.writable(w, from) || !s.writable(w, to) {
		return
	}
	if _, err := s.root.Lstat(to); err == nil {
		fail(w, 409, "tujuan sudah ada")
		return
	}
	if err := s.root.Rename(from, to); err != nil {
		fileError(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (s *Server) remove(w http.ResponseWriter, r *http.Request) {
	p, ok := pathArg(w, r.URL.Query().Get("path"))
	if !ok {
		return
	}
	// drives/ berisi disk yang ter-mount; hapus rekursif tidak boleh menyentuh titik mount.
	if s.protected(p) {
		fail(w, 403, "folder ini dilindungi")
		return
	}
	if !s.writable(w, p) {
		return
	}
	if _, err := s.root.Lstat(p); err != nil {
		fileError(w, err)
		return
	}
	if err := s.root.RemoveAll(p); err != nil {
		fileError(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}
