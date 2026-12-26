package main

import (
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed web
var webFS embed.FS

// Runner menjalankan perintah sistem tanpa shell; bisa dipalsukan saat tes.
type Runner interface {
	Run(ctx context.Context, stdin, name string, args ...string) ([]byte, error)
}

type execRunner struct{}

func (execRunner) Run(ctx context.Context, stdin, name string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdin = strings.NewReader(stdin)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	cmd.WaitDelay = 5 * time.Second
	if err := cmd.Run(); err != nil {
		return out.Bytes(), fmt.Errorf("%s: %w: %s", name, err, strings.TrimSpace(errb.String()))
	}
	return out.Bytes(), nil
}

type Server struct {
	store        *Store
	auth         *auth
	run          Runner
	dataDir      string
	root         *os.Root // akar file manager: <data>/files
	sambaConf    string
	selfPort     int
	secureCookie bool
	uid, gid     int // pemilik file; -1 berarti tidak diubah

	mounted func(string) bool
	sysMu   sync.Mutex // serialisasi mount dan samba
	jobMu   sync.Mutex
	jobs    map[string]string // id app -> operasi yang sedang berjalan
	errs    map[string]string // id app -> kesalahan terakhir
	cpu     cpuSampler
}

func newServer(store *Store, dataDir string, run Runner) (*Server, error) {
	dataDir, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, err
	}
	for _, d := range []string{"files/media", "files/drives", "apps"} {
		if err := os.MkdirAll(filepath.Join(dataDir, d), 0o750); err != nil {
			return nil, err
		}
	}
	if dataDir, err = filepath.EvalSymlinks(dataDir); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(filepath.Join(dataDir, "files"))
	if err != nil {
		return nil, err
	}
	s := &Server{store: store, auth: newAuth(), run: run, dataDir: dataDir, root: root,
		sambaConf: "/etc/samba/monolithos.conf", uid: -1, gid: -1, jobs: map[string]string{}, errs: map[string]string{}, mounted: isMountPoint}
	if u, err := user.Lookup("monolithos-files"); err == nil && os.Geteuid() == 0 {
		s.uid, _ = strconv.Atoi(u.Uid)
		s.gid, _ = strconv.Atoi(u.Gid)
		for _, d := range []string{".", "media", "drives"} {
			if err := root.Chown(d, s.uid, s.gid); err != nil {
				return nil, err
			}
		}
		// Samba perlu melintasi folder data.
		if err := os.Chmod(dataDir, 0o751); err != nil {
			return nil, err
		}
	}
	return s, nil
}

func (s *Server) handler() http.Handler {
	mux := http.NewServeMux()
	sub, _ := fs.Sub(webFS, "web")
	mux.Handle("GET /", http.FileServerFS(sub))
	mux.HandleFunc("GET /api/status", s.status)
	mux.HandleFunc("POST /api/setup", s.setup)
	mux.HandleFunc("POST /api/login", s.login)

	private := func(pattern string, h http.HandlerFunc) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			if !s.auth.valid(s.sessionToken(r)) {
				fail(w, 401, "silakan masuk")
				return
			}
			h(w, r)
		})
	}
	private("POST /api/logout", s.logout)
	private("GET /api/system", s.system)
	private("GET /api/files", s.listFiles)
	private("GET /api/files/download", s.download)
	private("PUT /api/files/upload", s.upload)
	private("POST /api/files/mkdir", s.mkdir)
	private("POST /api/files/rename", s.rename)
	private("DELETE /api/files", s.remove)
	private("GET /api/files/view", s.view)
	private("GET /api/files/search", s.search)
	private("POST /api/files/copy", s.copyFile)
	private("POST /api/trash", s.trash)
	private("GET /api/trash", s.listTrash)
	private("POST /api/trash/{id}/restore", s.restoreTrash)
	private("DELETE /api/trash/{id}", s.purgeTrash)
	private("DELETE /api/trash", s.purgeTrash)
	private("POST /api/password", s.changePassword)
	private("GET /api/activity", s.activity)
	private("GET /api/apps", s.listApps)
	private("POST /api/apps/{id}/{action}", s.appAction)
	private("GET /api/disks", s.listDisks)
	private("POST /api/disks/mount", s.mount)
	private("POST /api/disks/unmount", s.unmount)
	private("GET /api/shares", s.listShares)
	private("POST /api/shares", s.addShare)
	private("DELETE /api/shares/{name}", s.deleteShare)
	private("POST /api/shares/password", s.sharePassword)

	cop := http.NewCrossOriginProtection()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Tanpa ini, body yang tidak pernah dikirim menahan koneksi selamanya.
		if r.ContentLength != 0 {
			_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(15 * time.Second))
		}
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cache-Control", "no-store")
		defer func() {
			if v := recover(); v != nil {
				if v == http.ErrAbortHandler {
					panic(v)
				}
				log.Printf("panic %s %s: %v", r.Method, r.URL.Path, v)
				fail(w, 500, "kesalahan internal")
			}
		}()
		if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Header.Get("X-MonolithOS") != "1" {
			fail(w, 403, "permintaan ditolak")
			return
		}
		cop.Handler(mux).ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

func (s *Server) internal(w http.ResponseWriter, err error) {
	log.Printf("error: %v", err)
	fail(w, 500, "operasi gagal, lihat log server (journalctl -u monolithos)")
}

func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(15 * time.Second))
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	d.DisallowUnknownFields()
	err := d.Decode(v)
	if err == nil && d.More() {
		err = errors.New("data berlebih")
	}
	if err != nil {
		fail(w, 400, "data tidak valid")
		return false
	}
	return true
}
