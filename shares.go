package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
)

const smbUser = "monolithos-smb"

var itoa = strconv.Itoa

// Nama folder yang masuk smb.conf dibatasi ketat: tanpa baris baru, %, ;, # atau \.
func validFolder(p string) bool {
	if p == "" || p == "." || p == "drives" {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if !shareDirRe.MatchString(part) {
			return false
		}
	}
	return true
}

func (s *Server) sambaConfig(shares map[string]Share) string {
	var b strings.Builder
	b.WriteString("# Dibuat otomatis oleh MonolithOS. Jangan diedit.\n[global]\n   server min protocol = SMB2\n" +
		"   hosts allow = 127. 10. 172.16.0.0/12 192.168. 100.64.0.0/10 ::1 fe80::/10 fd00::/8\n   hosts deny = ALL\n")
	names := make([]string, 0, len(shares))
	for n := range shares {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		sh := shares[n]
		if !nameRe.MatchString(n) || !validFolder(sh.Folder) {
			continue
		}
		ro := "no"
		if sh.ReadOnly {
			ro = "yes"
		}
		fmt.Fprintf(&b, "\n[%s]\n   path = %s\n   read only = %s\n   guest ok = no\n   valid users = %s\n"+
			"   force user = monolithos-files\n   force group = monolithos-files\n   follow symlinks = no\n   wide links = no\n",
			n, filepath.Join(s.dataDir, "files", sh.Folder), ro, smbUser)
		if d, ok := driveName(sh.Folder); ok {
			fmt.Fprintf(&b, "   root preexec = /usr/bin/mountpoint -q \"%s\"\n   root preexec close = yes\n", s.mountPoint(d))
		}
	}
	return b.String()
}

// applySamba memvalidasi konfigurasi dengan testparm sebelum menggantikan yang lama.
func (s *Server) applySamba(shares map[string]Share) error {
	tmp := s.sambaConf + ".new"
	if err := os.WriteFile(tmp, []byte(s.sambaConfig(shares)), 0o644); err != nil {
		return err
	}
	defer os.Remove(tmp)
	if err := os.Chmod(tmp, 0o644); err != nil {
		return err
	}
	if _, err := s.sys("", "testparm", "-s", tmp); err != nil {
		return err
	}
	old, oldErr := os.ReadFile(s.sambaConf)
	if err := os.Rename(tmp, s.sambaConf); err != nil {
		return err
	}
	if _, err := s.sys("", "smbcontrol", "all", "reload-config"); err != nil {
		if oldErr == nil {
			if e := writeAtomic(s.sambaConf, old); e == nil {
				_ = os.Chmod(s.sambaConf, 0o644)
			}
		}
		return err
	}
	return nil
}

func (s *Server) changeShares(f func(map[string]Share)) error {
	old := s.store.snapshot().Shares
	next := s.store.snapshot().Shares
	f(next)
	if err := s.applySamba(next); err != nil {
		return err
	}
	if err := s.store.update(func(st *State) error { st.Shares = next; return nil }); err != nil {
		if e := s.applySamba(old); e != nil {
			log.Printf("rollback samba: %v", e)
		}
		return err
	}
	return nil
}

func (s *Server) listShares(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{"user": smbUser, "shares": s.store.snapshot().Shares})
}

func (s *Server) addShare(w http.ResponseWriter, r *http.Request) {
	var q struct {
		Name, Folder string
		ReadOnly     bool
	}
	if !readJSON(w, r, &q) {
		return
	}
	folder, ok := clean(q.Folder)
	if !ok || !validFolder(folder) || !nameRe.MatchString(q.Name) ||
		slices.Contains([]string{"global", "homes", "printers"}, q.Name) {
		fail(w, 400, "nama atau folder tidak valid")
		return
	}
	if err := safeExistingDir(filepath.Join(s.dataDir, "files", folder)); err != nil {
		fail(w, 400, "folder tidak ada atau berupa symlink")
		return
	}
	s.sysMu.Lock()
	defer s.sysMu.Unlock()
	if _, used := s.store.snapshot().Shares[q.Name]; used {
		fail(w, 409, "nama sudah dipakai")
		return
	}
	if err := s.changeShares(func(m map[string]Share) { m[q.Name] = Share{folder, q.ReadOnly} }); err != nil {
		s.internal(w, err)
		return
	}
	writeJSON(w, 201, map[string]bool{"ok": true})
}

func (s *Server) deleteShare(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	s.sysMu.Lock()
	defer s.sysMu.Unlock()
	if _, ok := s.store.snapshot().Shares[name]; !ok {
		fail(w, 404, "share tidak ada")
		return
	}
	if err := s.changeShares(func(m map[string]Share) { delete(m, name) }); err != nil {
		s.internal(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (s *Server) sharePassword(w http.ResponseWriter, r *http.Request) {
	var q struct{ Password string }
	if !readJSON(w, r, &q) {
		return
	}
	if len(q.Password) < 12 || len(q.Password) > 127 || strings.ContainsAny(q.Password, "\r\n\x00") {
		fail(w, 400, "sandi 12-127 karakter, tanpa baris baru")
		return
	}
	s.sysMu.Lock()
	defer s.sysMu.Unlock()
	// Sandi dikirim lewat stdin agar tidak terlihat di daftar proses.
	if _, err := s.sys(q.Password+"\n"+q.Password+"\n", "smbpasswd", "-s", "-a", smbUser); err != nil {
		s.internal(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}
