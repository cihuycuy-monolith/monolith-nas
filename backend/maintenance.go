package main

import (
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"
)

type maintenanceState struct {
	Action    any      `json:"action"`
	Status    string   `json:"status"`
	Progress  int      `json:"progress"`
	Message   string   `json:"message"`
	Logs      []string `json:"logs"`
	Rebooting bool     `json:"rebooting"`
	Error     any      `json:"error"`
	UpdatedAt string   `json:"updatedAt"`
}

type maintenance struct {
	mu    sync.Mutex
	state maintenanceState
}

// resetDelay memberi antarmuka waktu membaca status sebelum akun dihapus.
var resetDelay = 3 * time.Second

func (s *server) maintenanceStatus() maintenanceState {
	s.maintenance.mu.Lock()
	defer s.maintenance.mu.Unlock()
	state := s.maintenance.state
	if state.Status == "" {
		state = maintenanceState{Status: "idle", Logs: []string{}, UpdatedAt: now()}
	}
	return state
}

// checkAdminPassword meminta ulang sandi pengguna yang sedang masuk.
func (s *server) checkAdminPassword(req *request, password string) error {
	if !s.limits.allow("confirm:"+req.user.ID, 10, 15*time.Minute) {
		return fail(429, "Too many attempts. Try again later.")
	}
	if !verifyPassword(password, req.user.Password) {
		return fail(403, "Incorrect administrator password.")
	}
	return nil
}

func (s *server) startReset(w http.ResponseWriter, r *http.Request, req *request) error {
	var in struct{ Password string }
	if err := readBody(w, r, &in); err != nil {
		return err
	}
	if err := s.checkAdminPassword(req, in.Password); err != nil {
		return err
	}
	if !s.busy.TryLock() {
		return fail(409, "Another system operation is in progress.")
	}
	// Kunci tidak dilepas: mesin akan restart.
	state := maintenanceState{Action: "reset", Status: "completed", Progress: 100, Rebooting: true, UpdatedAt: now(),
		Message: "Reset complete. The device is restarting.",
		Logs:    []string{"Signing out all users", "Removing accounts, settings, and activity log", "Restoring network and web ports", "Restarting"}}
	s.maintenance.mu.Lock()
	s.maintenance.state = state
	s.maintenance.mu.Unlock()
	writeJSON(w, 200, obj{"ok": true, "started": true, "action": "reset", "status": state})
	time.AfterFunc(resetDelay, func() {
		s.factoryReset()
		power("reboot")
	})
	return nil
}

// factoryReset menghapus akun dan pengaturan. Berkas di /DATA, aplikasi,
// jadwal backup, dan konfigurasi disk tetap ada.
func (s *server) factoryReset() {
	s.store.update(func(db *database) error {
		db.Users = nil
		db.Sessions = map[string]*sessionRow{}
		db.Settings = map[string]string{}
		db.Logs = nil
		return nil
	})
	os.Remove(filepath.Join(s.networkDir, staticFile))
	for _, dir := range []string{s.avatarDir(), s.wallpaperDir()} {
		os.RemoveAll(dir)
		os.MkdirAll(dir, 0o700)
	}
}
