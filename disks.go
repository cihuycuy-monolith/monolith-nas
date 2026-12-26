package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"
)

var (
	nameRe     = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)
	uuidRe     = regexp.MustCompile(`^[A-Fa-f0-9-]{4,64}$`)
	shareDirRe = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9 _.-]{0,63}$`)
	fsOK       = []string{"ext2", "ext3", "ext4", "xfs", "btrfs", "vfat", "exfat", "ntfs"}
)

type disk struct {
	Path       string  `json:"path"`
	Type       string  `json:"type"`
	FSType     string  `json:"fstype"`
	UUID       string  `json:"uuid"`
	Label      string  `json:"label"`
	Size       uint64  `json:"size"`
	Mountpoint *string `json:"mountpoint"`
	Children   []disk  `json:"children,omitempty"`
}

type volume struct {
	Path   string `json:"path"`
	FSType string `json:"fstype"`
	UUID   string `json:"uuid"`
	Label  string `json:"label"`
	Size   uint64 `json:"size"`
	Mount  string `json:"mount"`
	Name   string `json:"name"` // terisi bila dikelola MonolithOS
}

func (s *Server) sys(stdin, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	return s.run.Run(ctx, stdin, name, args...)
}

func (s *Server) volumes() ([]volume, error) {
	out, err := s.sys("", "lsblk", "-J", "-b", "-o", "PATH,TYPE,FSTYPE,UUID,LABEL,SIZE,MOUNTPOINT")
	if err != nil {
		return nil, err
	}
	var tree struct {
		Devices []disk `json:"blockdevices"`
	}
	if err := json.Unmarshal(out, &tree); err != nil {
		return nil, err
	}
	managed := s.store.snapshot().Mounts
	res := []volume{}
	seen := map[string]bool{}
	var walk func([]disk)
	walk = func(ds []disk) {
		for _, d := range ds {
			walk(d.Children)
			if !slices.Contains(fsOK, d.FSType) || !uuidRe.MatchString(d.UUID) || d.Type == "loop" || seen[d.UUID] {
				continue
			}
			seen[d.UUID] = true
			v := volume{Path: d.Path, FSType: d.FSType, UUID: d.UUID, Label: d.Label, Size: d.Size}
			if d.Mountpoint != nil {
				v.Mount = *d.Mountpoint
			}
			for n, u := range managed {
				if u == d.UUID {
					v.Name = n
				}
			}
			res = append(res, v)
		}
	}
	walk(tree.Devices)
	return res, nil
}

func (s *Server) listDisks(w http.ResponseWriter, r *http.Request) {
	v, err := s.volumes()
	if err != nil {
		s.internal(w, err)
		return
	}
	writeJSON(w, 200, v)
}

func (s *Server) mountPoint(name string) string {
	return filepath.Join(s.dataDir, "files", "drives", name)
}

func (s *Server) doMount(v volume, name string) error {
	target := s.mountPoint(name)
	if err := safeDir(target); err != nil {
		return err
	}
	opts := "nosuid,nodev,noexec"
	if s.uid >= 0 && (v.FSType == "vfat" || v.FSType == "exfat" || v.FSType == "ntfs") {
		opts += ",umask=027,uid=" + itoa(s.uid) + ",gid=" + itoa(s.gid)
	}
	args := []string{"-o", opts, "UUID=" + v.UUID, target}
	if v.FSType == "ntfs" {
		args = append([]string{"-t", "ntfs3"}, args...) // driver kernel, tanpa proses FUSE
	}
	if _, err := s.sys("", "mount", args...); err != nil {
		return err
	}
	// Agar MonolithOS dan Samba bisa menulis ke akar disk Linux.
	if s.uid >= 0 && v.FSType != "vfat" && v.FSType != "exfat" && v.FSType != "ntfs" {
		return s.root.Chown("drives/"+name, s.uid, s.gid)
	}
	return nil
}

func (s *Server) mount(w http.ResponseWriter, r *http.Request) {
	var q struct{ UUID, Name string }
	if !readJSON(w, r, &q) {
		return
	}
	if !nameRe.MatchString(q.Name) {
		fail(w, 400, "nama: huruf kecil, angka, - atau _ (maks 32)")
		return
	}
	s.sysMu.Lock()
	defer s.sysMu.Unlock()
	vols, err := s.volumes()
	if err != nil {
		s.internal(w, err)
		return
	}
	i := slices.IndexFunc(vols, func(v volume) bool { return v.UUID == q.UUID })
	if i < 0 || vols[i].Mount != "" || vols[i].Name != "" {
		fail(w, 409, "disk tidak tersedia atau sudah dipakai")
		return
	}
	if _, used := s.store.snapshot().Mounts[q.Name]; used {
		fail(w, 409, "nama sudah dipakai")
		return
	}
	if err := s.doMount(vols[i], q.Name); err != nil {
		s.internal(w, err)
		return
	}
	if err := s.store.update(func(st *State) error { st.Mounts[q.Name] = q.UUID; return nil }); err != nil {
		_, _ = s.sys("", "umount", s.mountPoint(q.Name))
		s.internal(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (s *Server) unmount(w http.ResponseWriter, r *http.Request) {
	var q struct{ Name string }
	if !readJSON(w, r, &q) {
		return
	}
	s.sysMu.Lock()
	defer s.sysMu.Unlock()
	st := s.store.snapshot()
	_, ok := st.Mounts[q.Name]
	if !ok {
		fail(w, 404, "tidak dikelola MonolithOS")
		return
	}
	for _, sh := range st.Shares {
		if sh.Folder == "drives/"+q.Name || strings.HasPrefix(sh.Folder, "drives/"+q.Name+"/") {
			fail(w, 409, "hapus dulu share yang memakai disk ini")
			return
		}
	}
	if target := s.mountPoint(q.Name); s.mounted(target) {
		if _, err := s.sys("", "umount", target); err != nil {
			fail(w, 409, "disk sedang dipakai")
			return
		}
	}
	if err := s.store.update(func(st *State) error { delete(st.Mounts, q.Name); return nil }); err != nil {
		s.internal(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// remount memasang ulang disk setelah reboot. Disk yang hilang hanya dicatat di log.
func (s *Server) remount() {
	s.sysMu.Lock()
	defer s.sysMu.Unlock()
	want := s.store.snapshot().Mounts
	if len(want) == 0 {
		return
	}
	vols, err := s.volumes()
	if err != nil {
		log.Printf("remount: %v", err)
		return
	}
	for name, uuid := range want {
		i := slices.IndexFunc(vols, func(v volume) bool { return v.UUID == uuid })
		switch {
		case i < 0 || !nameRe.MatchString(name):
			log.Printf("remount %s: disk tidak ditemukan", name)
		case vols[i].Mount == "":
			if err := s.doMount(vols[i], name); err != nil {
				log.Printf("remount %s: %v", name, err)
			}
		}
	}
}

// watchMounts mencoba lagi disk yang lambat muncul atau dicolok ulang.
func (s *Server) watchMounts(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.remount()
		}
	}
}

func isMountPoint(p string) bool {
	var a, b syscall.Stat_t
	if syscall.Lstat(p, &a) != nil || syscall.Lstat(filepath.Dir(p), &b) != nil {
		return false
	}
	_, err := os.Lstat(p)
	return err == nil && a.Dev != b.Dev
}

func driveName(p string) (string, bool) {
	rest, ok := strings.CutPrefix(p, "drives/")
	if !ok {
		return "", false
	}
	name, _, _ := strings.Cut(rest, "/")
	return name, true
}
