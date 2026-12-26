package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type appSpec struct {
	ID      string            `json:"id"`
	Name    string            `json:"name"`
	Desc    string            `json:"desc"`
	Image   string            `json:"image"`
	Port    int               `json:"port"` // port di dalam container
	Default int               `json:"defaultPort"`
	HTTPS   bool              `json:"https"`
	Volumes map[string]string `json:"-"` // subfolder apps/<id> -> path container
	Media   string            `json:"-"` // files/media, hanya-baca
}

// Katalog sengaja tertutup: compose bebas sama dengan akses root ke host.
var catalog = []appSpec{
	{ID: "jellyfin", Name: "Jellyfin", Desc: "Server media (membaca folder media)", Image: "jellyfin/jellyfin:10", Port: 8096, Default: 8096,
		Volumes: map[string]string{"config": "/config", "cache": "/cache"}, Media: "/media"},
	{ID: "uptime-kuma", Name: "Uptime Kuma", Desc: "Pemantau layanan", Image: "louislam/uptime-kuma:2", Port: 3001, Default: 3001,
		Volumes: map[string]string{"data": "/app/data"}},
	{ID: "syncthing", Name: "Syncthing", Desc: "Sinkronisasi file. Segera pasang sandi di GUI-nya", Image: "syncthing/syncthing:2", Port: 8384, Default: 8384,
		Volumes: map[string]string{"data": "/var/syncthing"}},
	{ID: "gitea", Name: "Gitea", Desc: "Server Git", Image: "gitea/gitea:1", Port: 3000, Default: 3000,
		Volumes: map[string]string{"data": "/data"}},
}

func findApp(id string) (appSpec, bool) {
	for _, a := range catalog {
		if a.ID == id {
			return a, true
		}
	}
	return appSpec{}, false
}

type appView struct {
	appSpec
	State    string `json:"state"`
	Error    string `json:"error"`
	Public   bool   `json:"public"`
	HostPort string `json:"hostPort"`
}

func (s *Server) docker(timeout time.Duration, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return s.run.Run(ctx, "", "docker", args...)
}

func (s *Server) listApps(w http.ResponseWriter, r *http.Request) {
	out, err := s.docker(15*time.Second, "ps", "-a", "--filter", "label=monolithos.app", "--format",
		`{{.Label "monolithos.app"}}|{{.State}}|{{.Ports}}`)
	dockerErr := ""
	if err != nil {
		log.Printf("docker ps: %v", err)
		dockerErr = "Docker tidak bisa dihubungi"
	}
	state, ports, public := map[string]string{}, map[string]string{}, map[string]bool{}
	for _, l := range strings.Split(string(out), "\n") {
		if f := strings.SplitN(l, "|", 3); len(f) == 3 {
			state[f[0]] = f[1]
			first, _, _ := strings.Cut(f[2], "->")
			if i := strings.LastIndex(first, ":"); i >= 0 {
				ports[f[0]] = first[i+1:]
				public[f[0]] = !strings.HasPrefix(first, "127.")
			}
		}
	}
	s.jobMu.Lock()
	defer s.jobMu.Unlock()
	views := []appView{}
	for _, a := range catalog {
		v := appView{appSpec: a, State: state[a.ID], HostPort: ports[a.ID], Public: public[a.ID], Error: s.errs[a.ID]}
		if j := s.jobs[a.ID]; j != "" {
			v.State = j
		}
		views = append(views, v)
	}
	writeJSON(w, 200, map[string]any{"apps": views, "error": dockerErr})
}

// claim mencegah dua operasi pada aplikasi yang sama berjalan bersamaan.
func (s *Server) claim(id, what string) bool {
	s.jobMu.Lock()
	defer s.jobMu.Unlock()
	if j := s.jobs[id]; j != "" {
		return false
	}
	s.jobs[id] = what
	delete(s.errs, id)
	return true
}

func (s *Server) finish(id string, err error) {
	s.jobMu.Lock()
	defer s.jobMu.Unlock()
	delete(s.jobs, id)
	if err == nil {
		return
	}
	log.Printf("app %s: %v", id, err)
	msg := err.Error()
	if len(msg) > 300 {
		msg = msg[len(msg)-300:]
	}
	s.errs[id] = msg
}

// safeDir membuat folder lalu memastikan tidak ada symlink di sepanjang path,
// karena Docker (root) akan mengikuti symlink pada sumber volume.
func safeDir(p string) error {
	if err := os.MkdirAll(p, 0o750); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	real, err := filepath.EvalSymlinks(p)
	if err != nil {
		return err
	}
	if real != p {
		return fmt.Errorf("%s mengandung symlink, ditolak", p)
	}
	return nil
}

// safeExistingDir sama seperti safeDir tetapi tidak pernah membuat folder.
func safeExistingDir(p string) error {
	i, err := os.Lstat(p)
	if err != nil {
		return err
	}
	if !i.IsDir() {
		return errors.New("bukan folder")
	}
	return safeDir(p)
}

func (s *Server) runArgs(a appSpec, port int, lan bool) ([]string, error) {
	bind := "127.0.0.1"
	if lan {
		bind = "0.0.0.0"
	}
	args := []string{"run", "-d", "--name", "monolithos-" + a.ID, "--label", "monolithos.app=" + a.ID,
		"--restart", "unless-stopped", "--security-opt", "no-new-privileges",
		"--pids-limit", "2048", "--log-opt", "max-size=10m", "--log-opt", "max-file=3",
		"-p", fmt.Sprintf("%s:%d:%d", bind, port, a.Port)}
	if a.ID == "syncthing" && lan {
		args = append(args, "-p", "22000:22000/tcp", "-p", "22000:22000/udp")
	}
	for sub, dst := range a.Volumes {
		src := filepath.Join(s.dataDir, "apps", a.ID, sub)
		if err := safeDir(src); err != nil {
			return nil, err
		}
		args = append(args, "-v", src+":"+dst)
	}
	if a.Media != "" {
		src := filepath.Join(s.dataDir, "files", "media")
		if err := safeDir(src); err != nil {
			return nil, err
		}
		args = append(args, "-v", src+":"+a.Media+":ro")
	}
	// Syncthing berjalan sebagai UID 1000 di dalam image-nya.
	if a.ID == "syncthing" && os.Geteuid() == 0 {
		if err := os.Lchown(filepath.Join(s.dataDir, "apps", a.ID, "data"), 1000, 1000); err != nil {
			return nil, err
		}
	}
	return append(args, a.Image), nil
}

func (s *Server) appAction(w http.ResponseWriter, r *http.Request) {
	a, ok := findApp(r.PathValue("id"))
	if !ok {
		fail(w, 404, "aplikasi tidak dikenal")
		return
	}
	action, name := r.PathValue("action"), "monolithos-"+a.ID
	switch action {
	case "install":
		var q struct {
			Port int  `json:"port"`
			LAN  bool `json:"lan"`
		}
		if !readJSON(w, r, &q) {
			return
		}
		if q.Port < 1024 || q.Port > 65535 || q.Port == s.selfPort {
			fail(w, 400, "port harus 1024-65535 dan bukan port MonolithOS")
			return
		}
		args, err := s.runArgs(a, q.Port, q.LAN)
		if err != nil {
			s.internal(w, err)
			return
		}
		if !s.claim(a.ID, "installing") {
			fail(w, 409, "sedang diproses")
			return
		}
		go func() {
			// Jangan sentuh container yang sudah ada.
			_, err := s.docker(15*time.Second, "container", "inspect", name)
			if err == nil {
				s.finish(a.ID, errors.New("sudah terpasang"))
				return
			}
			// Lanjut hanya bila Docker memastikan container belum ada.
			if !strings.Contains(strings.ToLower(err.Error()), "no such") {
				s.finish(a.ID, err)
				return
			}
			_, err = s.docker(20*time.Minute, args...)
			if err != nil {
				_, _ = s.docker(time.Minute, "rm", "-f", name)
			}
			s.finish(a.ID, err)
		}()
	case "start", "stop", "restart", "remove":
		if !s.claim(a.ID, action) {
			fail(w, 409, "sedang diproses")
			return
		}
		args := []string{action, name}
		if action == "remove" {
			args = []string{"rm", "-f", name} // data di apps/<id> tetap disimpan
		}
		_, err := s.docker(2*time.Minute, args...)
		s.finish(a.ID, err)
		if err != nil {
			s.internal(w, err)
			return
		}
	default:
		fail(w, 404, "aksi tidak dikenal")
		return
	}
	writeJSON(w, 202, map[string]bool{"ok": true})
}
