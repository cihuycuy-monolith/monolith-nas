package main

// Berbagi folder lewat SMB. monolithd menyusun smb.conf dari daftar share,
// membuka port 445, dan menyalakan smbd hanya selama ada yang dibagikan.

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
)

// smbUser adalah satu akun untuk semua share berpassword. Sandinya terpisah
// dari sandi web, karena Samba menyimpan jenis hash sendiri.
const smbUser = "monolith"

type share struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Path     string `json:"path"` // jalur nyata di dalam /DATA atau disk tambahan
	RelPath  string `json:"relPath"`
	DiskID   string `json:"diskId,omitempty"`
	ReadOnly bool   `json:"readOnly"`
	Guest    bool   `json:"guest"`
}

type shareService struct {
	mu      sync.Mutex
	applied string // konfigurasi yang sedang berlaku
	conf    string // berkas smb.conf; kosong (di uji) berarti sistem tidak disentuh
}

func shareName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	bad := func(r rune) bool { return unicode.IsControl(r) || strings.ContainsRune(`\/[]:|<>+=;,*?"%`, r) }
	if name == "" || len(name) > 60 || strings.IndexFunc(name, bad) >= 0 ||
		slices.Contains([]string{"global", "homes", "printers", "print$", "ipc$"}, strings.ToLower(name)) {
		return "", fail(400, "Invalid share name.")
	}
	return name, nil
}

func smbConfig(shares []share) string {
	guests := "Never"
	for _, sh := range shares {
		if sh.Guest {
			guests = "Bad User"
		}
	}
	var b strings.Builder
	b.WriteString(`# Disusun oleh MonolithOS. Perubahan manual akan ditimpa.
[global]
	workgroup = WORKGROUP
	server string = MonolithOS
	server role = standalone server
	server min protocol = SMB2
	disable netbios = yes
	smb ports = 445
	passdb backend = tdbsam
	guest account = nobody
	load printers = no
	printing = bsd
	printcap name = /dev/null
	disable spoolss = yes
	follow symlinks = no
	wide links = no
	log file = /var/log/samba/smbd.log
	max log size = 200
`)
	fmt.Fprintf(&b, "\tmap to guest = %s\n", guests)
	yes := map[bool]string{true: "yes", false: "no"}
	for _, sh := range shares {
		fmt.Fprintf(&b, "\n[%s]\n\tpath = %s\n\tread only = %s\n\tguest ok = %s\n\tforce user = root\n\tveto files = /.monolith-trash/\n\tcreate mask = 0644\n\tdirectory mask = 0755\n",
			sh.Name, sh.Path, yes[sh.ReadOnly], yes[sh.Guest])
		if !sh.Guest {
			fmt.Fprintf(&b, "\tvalid users = %s\n", smbUser)
		}
	}
	return b.String()
}

func (s *server) shareList() []share {
	out := []share{}
	s.store.view(func(db *database) {
		for _, sh := range db.Shares {
			out = append(out, *sh)
		}
	})
	return out
}

// applyShares menyamakan smbd dan firewall dengan daftar share.
func (s *server) applyShares() error {
	s.shares.mu.Lock()
	defer s.shares.mu.Unlock()
	if s.shares.conf == "" {
		return nil
	}
	// Folder yang sudah hilang dilewati agar share lain tetap jalan.
	list := s.liveShares(s.shareList(), mountedDisks)
	s.shares.applied = smbConfig(list)
	exec.Command("nft", "flush", "set", "inet", "monolith", "smb_ports").Run()
	if len(list) == 0 {
		exec.Command("systemctl", "stop", "monolith-smb").Run()
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(s.shares.conf), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(s.shares.conf, []byte(smbConfig(list)), 0o644); err != nil {
		return err
	}
	exec.Command("nft", "add", "element", "inet", "monolith", "smb_ports", "{ 445 }").Run()
	if err := run("systemctl", "restart", "monolith-smb"); err != nil {
		return fail(500, "The SMB service could not be started.")
	}
	return nil
}

// ensureSMBUser menambahkan akun sistem tanpa login bila belum ada.
func ensureSMBUser(passwd, group string) error {
	for file, line := range map[string]string{
		passwd: smbUser + ":x:890:890:SMB sharing:/:/bin/false\n",
		group:  smbUser + ":x:890:\n",
	} {
		raw, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		if strings.HasPrefix(string(raw), smbUser+":") || strings.Contains(string(raw), "\n"+smbUser+":") {
			continue
		}
		if len(raw) > 0 && raw[len(raw)-1] != '\n' {
			raw = append(raw, '\n')
		}
		if err := os.WriteFile(file, append(raw, line...), 0o644); err != nil {
			return err
		}
	}
	return nil
}

func (s *server) setSharePassword(password string) error {
	if err := checkStrength(password); err != nil {
		return err
	}
	if strings.ContainsAny(password, "\r\n\x00") {
		return fail(400, "Password contains characters that are not allowed.")
	}
	if s.shares.conf != "" {
		if err := ensureSMBUser("/etc/passwd", "/etc/group"); err != nil {
			return err
		}
		for _, dir := range []string{"/var/lib/samba/private", "/var/cache/samba", "/var/lock/samba", "/var/log/samba", "/run/samba", filepath.Dir(s.shares.conf)} {
			os.MkdirAll(dir, 0o755)
		}
		if _, err := os.Stat(s.shares.conf); err != nil {
			os.WriteFile(s.shares.conf, []byte(smbConfig(nil)), 0o644)
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		cmd := exec.CommandContext(ctx, "smbpasswd", "-c", s.shares.conf, "-a", "-s", smbUser)
		cmd.Stdin = strings.NewReader(password + "\n" + password + "\n")
		if out, err := cmd.CombinedOutput(); err != nil {
			return fail(500, "The SMB password could not be saved: "+clip(strings.TrimSpace(string(out)), 200, err.Error()))
		}
	}
	return s.store.update(func(db *database) error {
		db.SharePassword = true
		return nil
	})
}

func (s *server) shareStatus() obj {
	passwordSet := false
	s.store.view(func(db *database) { passwordSet = db.SharePassword })
	_, address, _ := primaryInterface()
	running := s.shares.conf != "" && exec.Command("systemctl", "is-active", "-q", "monolith-smb").Run() == nil
	return obj{"shares": s.shareList(), "username": smbUser, "passwordSet": passwordSet, "running": running, "address": address}
}

func (s *server) shareRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/shares", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		writeJSON(w, 200, s.shareStatus())
		return nil
	}))

	mux.HandleFunc("POST /api/shares", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in struct {
			Scope, DiskID, Path, Name, Password string
			ReadOnly, Guest                     bool
		}
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		base, err := s.scopeBase(req.user, in.Scope, in.DiskID)
		if err != nil {
			return err
		}
		rel := cleanRel(in.Path)
		full, err := s.resolve(base, rel)
		if err != nil {
			return err
		}
		if base == s.data && rel == "" {
			return fail(400, "Share a folder, not the whole data volume.")
		}
		if info, err := os.Stat(full); err != nil || !info.IsDir() {
			return fail(400, "Only folders can be shared.")
		}
		if strings.IndexFunc(full, func(r rune) bool { return unicode.IsControl(r) || r == '%' }) >= 0 {
			return fail(400, "This folder name cannot be shared. Rename it first.")
		}
		name, err := shareName(first(in.Name, filepath.Base(full)))
		if err != nil {
			return err
		}
		if in.Password != "" {
			if err := s.setSharePassword(in.Password); err != nil {
				return err
			}
		}
		added := share{ID: newID(), Name: name, Path: full, RelPath: rel, ReadOnly: in.ReadOnly, Guest: in.Guest}
		if in.Scope == "disk" {
			added.DiskID = in.DiskID
		}
		if err := s.store.update(func(db *database) error {
			if !added.Guest && !db.SharePassword {
				return fail(400, "Set an SMB password first.")
			}
			for _, sh := range db.Shares {
				if sh.Path != added.Path && strings.EqualFold(sh.Name, added.Name) {
					return fail(409, "A share with that name already exists.")
				}
			}
			// Membagikan folder yang sama lagi mengganti pengaturannya.
			db.Shares = slices.DeleteFunc(db.Shares, func(sh *share) bool { return sh.Path == added.Path })
			db.Shares = append(db.Shares, &added)
			return nil
		}); err != nil {
			return err
		}
		if err := s.applyShares(); err != nil {
			return err
		}
		s.record(req, "share.create", name, rel)
		writeJSON(w, 201, s.shareStatus())
		return nil
	}))

	mux.HandleFunc("PUT /api/shares/password", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in struct{ Password string }
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		if err := s.setSharePassword(in.Password); err != nil {
			return err
		}
		s.record(req, "share.password", smbUser, "")
		writeJSON(w, 200, s.shareStatus())
		return nil
	}))

	mux.HandleFunc("DELETE /api/shares/{id}", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		if err := s.store.update(func(db *database) error {
			n := len(db.Shares)
			db.Shares = slices.DeleteFunc(db.Shares, func(sh *share) bool { return sh.ID == r.PathValue("id") })
			if len(db.Shares) == n {
				return fail(404, "Share not found.")
			}
			return nil
		}); err != nil {
			return err
		}
		if err := s.applyShares(); err != nil {
			return err
		}
		s.record(req, "share.delete", r.PathValue("id"), "")
		writeJSON(w, 200, s.shareStatus())
		return nil
	}))
}

// liveShares membuang folder yang hilang, dan folder disk yang disknya sudah
// bukan disk yang dulu dibagikan (flashdisk lain bisa memakai alamat yang sama).
func (s *server) liveShares(all []share, disks func() []obj) []share {
	list, mounted := []share{}, []obj(nil)
	for _, sh := range all {
		if sh.DiskID != "" {
			if mounted == nil {
				mounted = disks()
			}
			if !slices.ContainsFunc(mounted, func(d obj) bool {
				point, _ := d["mountPoint"].(string)
				return d["id"] == sh.DiskID && point != "" && within(point, sh.Path)
			}) {
				continue
			}
		}
		if info, err := os.Stat(sh.Path); err == nil && info.IsDir() {
			list = append(list, sh)
		}
	}
	return list
}

// syncShares menerapkan ulang bila ada disk yang dicabut atau dipasang.
func (s *server) syncShares() {
	all := s.shareList()
	if s.shares.conf == "" || !slices.ContainsFunc(all, func(sh share) bool { return sh.DiskID != "" }) {
		return
	}
	now := smbConfig(s.liveShares(all, mountedDisks))
	s.shares.mu.Lock()
	changed := now != s.shares.applied
	s.shares.mu.Unlock()
	if changed {
		if err := s.applyShares(); err != nil {
			log.Printf("berbagi berkas: %v", err)
		}
	}
}
