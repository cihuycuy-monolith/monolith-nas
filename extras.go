package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const trashDir = ".monolithos-trash"

// Hanya tipe media pasif yang boleh tampil inline. SVG, HTML, dan PDF sengaja tidak ada.
var inlineTypes = map[string]string{
	".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp",
	".mp4": "video/mp4", ".webm": "video/webm",
	".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".flac": "audio/flac",
}

func (s *Server) view(w http.ResponseWriter, r *http.Request) {
	p, ok := pathArg(w, r.URL.Query().Get("path"))
	if !ok {
		return
	}
	ct := inlineTypes[strings.ToLower(path.Ext(p))]
	if ct == "" {
		fail(w, 415, "tipe ini tidak bisa dipratinjau")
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
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	http.ServeContent(w, r, "", i.ModTime(), f)
}

type found struct {
	Path string    `json:"path"`
	Name string    `json:"name"`
	Dir  bool      `json:"dir"`
	Size int64     `json:"size"`
	Mod  time.Time `json:"mod"`
}

// search menelusuri folder data. Jumlah entri yang dikunjungi dibatasi agar tidak membebani server.
func (s *Server) search(w http.ResponseWriter, r *http.Request) {
	query := strings.ToLower(r.URL.Query().Get("q"))
	prefix := map[string]string{"image": "image/", "video": "video/", "audio": "audio/"}[r.URL.Query().Get("kind")]
	if query == "" && prefix == "" {
		writeJSON(w, 200, []found{})
		return
	}
	out, visited := []found{}, 0
	_ = fs.WalkDir(s.root.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if visited++; visited > 50_000 || len(out) >= 500 || r.Context().Err() != nil {
			return fs.SkipAll
		}
		name := d.Name()
		if p != "." && strings.HasPrefix(name, ".monolithos") {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		match := p != "." && strings.Contains(strings.ToLower(name), query)
		if prefix != "" {
			match = match && !d.IsDir() && strings.HasPrefix(inlineTypes[strings.ToLower(path.Ext(name))], prefix)
		}
		if match {
			if i, err := d.Info(); err == nil {
				out = append(out, found{p, name, d.IsDir(), i.Size(), i.ModTime()})
			}
		}
		return nil
	})
	writeJSON(w, 200, out)
}

// copyTree menyalin file biasa dan folder. Symlink dan file khusus dilewati.
func (s *Server) copyTree(from, to string, left *int) error {
	if *left--; *left < 0 {
		return errors.New("terlalu banyak file")
	}
	i, err := s.root.Lstat(from)
	if err != nil {
		return err
	}
	switch {
	case i.IsDir():
		if err := s.root.Mkdir(to, 0o750); err != nil {
			return err
		}
		d, err := s.root.Open(from)
		if err != nil {
			return err
		}
		names, err := d.Readdirnames(-1)
		d.Close()
		if err != nil {
			return err
		}
		for _, n := range names {
			if err := s.copyTree(path.Join(from, n), path.Join(to, n), left); err != nil {
				return err
			}
		}
	case i.Mode().IsRegular():
		in, err := s.root.OpenFile(from, os.O_RDONLY|syscall.O_NONBLOCK, 0)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := s.root.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
		if err != nil {
			return err
		}
		_, err = io.Copy(out, in)
		if cerr := out.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			return err
		}
	default:
		return nil
	}
	if s.uid >= 0 {
		return s.root.Lchown(to, s.uid, s.gid)
	}
	return nil
}

func (s *Server) copyFile(w http.ResponseWriter, r *http.Request) {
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
	if from == "." || to == from || strings.HasPrefix(to, from+"/") {
		fail(w, 400, "tidak bisa menyalin ke dalam dirinya sendiri")
		return
	}
	if !s.writable(w, to) {
		return
	}
	if _, err := s.root.Lstat(to); err == nil {
		fail(w, 409, "tujuan sudah ada")
		return
	}
	left := 20_000
	if err := s.copyTree(from, to, &left); err != nil {
		_ = s.root.RemoveAll(to) // tujuan belum ada sebelumnya, jadi aman dibersihkan
		fileError(w, err)
		return
	}
	writeJSON(w, 201, map[string]bool{"ok": true})
}

type trashItem struct {
	ID      string    `json:"id"`
	Path    string    `json:"path"`
	Deleted time.Time `json:"deleted"`
	Dir     bool      `json:"dir"`
}

// trash memindahkan ke Recycle Bin. Disk eksternal adalah filesystem lain,
// sehingga itemnya tidak bisa dipindah dan harus dihapus permanen.
func (s *Server) trash(w http.ResponseWriter, r *http.Request) {
	p, ok := pathArg(w, r.URL.Query().Get("path"))
	if !ok {
		return
	}
	if s.protected(p) {
		fail(w, 403, "folder ini dilindungi")
		return
	}
	if !s.writable(w, p) {
		return
	}
	i, err := s.root.Lstat(p)
	if err != nil {
		fileError(w, err)
		return
	}
	item := trashItem{rand.Text(), p, time.Now(), i.IsDir()}
	dir := path.Join(trashDir, item.ID)
	if err := s.root.MkdirAll(dir, 0o700); err != nil {
		fileError(w, err)
		return
	}
	b, _ := json.Marshal(item)
	if err := s.root.WriteFile(path.Join(dir, "meta.json"), b, 0o600); err == nil {
		err = s.root.Rename(p, path.Join(dir, "item"))
	}
	if err != nil {
		_ = s.root.RemoveAll(dir)
		if errors.Is(err, syscall.EXDEV) {
			fail(w, 409, "item di disk eksternal hanya bisa dihapus permanen")
			return
		}
		fileError(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (s *Server) trashItems() []trashItem {
	out := []trashItem{}
	d, err := s.root.Open(trashDir)
	if err != nil {
		return out
	}
	defer d.Close()
	ids, _ := d.Readdirnames(-1)
	for _, id := range ids {
		var it trashItem
		b, err := s.root.ReadFile(path.Join(trashDir, id, "meta.json"))
		if err == nil && json.Unmarshal(b, &it) == nil && it.ID == id {
			out = append(out, it)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Deleted.After(out[j].Deleted) })
	return out
}

func (s *Server) listTrash(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, s.trashItems())
}

func (s *Server) findTrash(w http.ResponseWriter, id string) (trashItem, bool) {
	items := s.trashItems()
	if i := slices.IndexFunc(items, func(t trashItem) bool { return t.ID == id }); i >= 0 {
		return items[i], true
	}
	fail(w, 404, "tidak ada di Recycle Bin")
	return trashItem{}, false
}

func (s *Server) restoreTrash(w http.ResponseWriter, r *http.Request) {
	it, ok := s.findTrash(w, r.PathValue("id"))
	if !ok {
		return
	}
	p, ok := pathArg(w, it.Path)
	if !ok || !s.writable(w, p) {
		return
	}
	if _, err := s.root.Lstat(p); err == nil {
		fail(w, 409, "lokasi asal sudah berisi item dengan nama yang sama")
		return
	}
	if err := s.root.MkdirAll(path.Dir(p), 0o750); err != nil {
		fileError(w, err)
		return
	}
	if err := s.root.Rename(path.Join(trashDir, it.ID, "item"), p); err != nil {
		fileError(w, err)
		return
	}
	_ = s.root.RemoveAll(path.Join(trashDir, it.ID))
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// purgeTrash menghapus satu item, atau semuanya bila id kosong.
func (s *Server) purgeTrash(w http.ResponseWriter, r *http.Request) {
	target := trashDir
	if id := r.PathValue("id"); id != "" {
		it, ok := s.findTrash(w, id)
		if !ok {
			return
		}
		target = path.Join(trashDir, it.ID)
	}
	if err := s.root.RemoveAll(target); err != nil {
		fileError(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (s *Server) changePassword(w http.ResponseWriter, r *http.Request) {
	var q struct{ Old, New string }
	if !readJSON(w, r, &q) {
		return
	}
	ip := clientIP(r)
	if !s.auth.attempt(ip) {
		fail(w, 429, "terlalu banyak percobaan, coba lagi 15 menit lagi")
		return
	}
	a := s.store.snapshot().Admin
	if a == nil || len(q.Old) > 128 || len(q.New) < 12 || len(q.New) > 128 {
		fail(w, 400, "sandi baru harus 12-128 karakter")
		return
	}
	old, err := s.auth.hash(q.Old, a.Salt, a.Iter)
	if err != nil {
		s.internal(w, err)
		return
	}
	if subtle.ConstantTimeCompare(old, a.Hash) != 1 {
		fail(w, 403, "sandi lama salah")
		return
	}
	salt := make([]byte, 16)
	_, _ = rand.Read(salt)
	h, err := s.auth.hash(q.New, salt, pbkdfIter)
	if err == nil {
		err = s.store.update(func(st *State) error {
			st.Admin.Salt, st.Admin.Hash, st.Admin.Iter = salt, h, pbkdfIter
			return nil
		})
	}
	if err != nil {
		s.internal(w, err)
		return
	}
	s.auth.forgive(ip)
	s.auth.endAll() // semua perangkat lain harus masuk ulang
	s.setCookie(w, s.auth.newSession(), int(maxLifetime.Seconds()))
	writeJSON(w, 200, map[string]bool{"ok": true})
}

type proc struct {
	PID  int    `json:"pid"`
	Name string `json:"name"`
	RSS  uint64 `json:"rss"`
}

// activity hanya membaca /proc: tidak ada aksi mematikan proses.
func (s *Server) activity(w http.ResponseWriter, r *http.Request) {
	var rx, tx uint64
	b, _ := os.ReadFile("/proc/net/dev")
	for _, l := range strings.Split(string(b), "\n") {
		name, rest, ok := strings.Cut(l, ":")
		name = strings.TrimSpace(name)
		if f := strings.Fields(rest); ok && name != "lo" && !strings.HasPrefix(name, "veth") && !strings.HasPrefix(name, "br-") && name != "docker0" && len(f) > 8 {
			a, _ := strconv.ParseUint(f[0], 10, 64)
			c, _ := strconv.ParseUint(f[8], 10, 64)
			rx, tx = rx+a, tx+c
		}
	}
	procs := []proc{}
	des, _ := os.ReadDir("/proc")
	for _, de := range des {
		pid, err := strconv.Atoi(de.Name())
		if err != nil {
			continue
		}
		st, err := os.ReadFile("/proc/" + de.Name() + "/statm")
		f := strings.Fields(string(st))
		if err != nil || len(f) < 2 {
			continue
		}
		pages, _ := strconv.ParseUint(f[1], 10, 64)
		if pages == 0 {
			continue
		}
		comm, _ := os.ReadFile("/proc/" + de.Name() + "/comm")
		procs = append(procs, proc{pid, strings.TrimSpace(string(comm)), pages * uint64(os.Getpagesize())})
	}
	sort.Slice(procs, func(i, j int) bool { return procs[i].RSS > procs[j].RSS })
	writeJSON(w, 200, map[string]any{"rx": rx, "tx": tx, "time": time.Now().UnixMilli(), "processes": procs[:min(len(procs), 30)]})
}
