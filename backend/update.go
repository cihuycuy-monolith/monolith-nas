package main

import (
	"archive/tar"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Paket pembaruan .monas: arsip tar berisi manifest.json lalu rootfs.squashfs.
type updateManifest struct {
	Product string `json:"product"`
	Arch    string `json:"arch"`
	Version string `json:"version"`
	Size    int64  `json:"size"`
	SHA256  string `json:"sha256"`
}

const maxSystemSize = 2 << 30 // ukuran partisi sistem

const invalidPackage = "Invalid or damaged MonolithOS update package (.monas)."

type updateState struct {
	Status        string `json:"status"`
	Phase         string `json:"phase"`
	Progress      int    `json:"progress"`
	TargetVersion string `json:"targetVersion,omitempty"`
	Message       string `json:"message"`
	Rebooting     bool   `json:"rebooting,omitempty"`
	Error         any    `json:"error"`
	UpdatedAt     string `json:"updatedAt"`
}

type updater struct {
	mu    sync.Mutex
	state updateState
}

func (u *updater) status() updateState {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.state.Status == "" {
		return updateState{Status: "idle", Phase: "idle", UpdatedAt: now()}
	}
	return u.state
}

func (u *updater) set(status, phase string, progress int, version, message string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.state = updateState{Status: status, Phase: phase, Progress: progress, TargetVersion: version, Message: message, UpdatedAt: now()}
	if status == "failed" {
		u.state.Error = message
	}
}

// systemTool menjalankan monolith-update (diganti di dalam uji).
var systemTool = func(args ...string) error {
	out, err := exec.Command("monolith-update", args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s: %w", strings.TrimSpace(string(out)), err)
	}
	return nil
}

var installedSystem = func() bool {
	return strings.Contains(readText("/proc/cmdline"), "root=PARTUUID=")
}

func (s *server) verifyUpdatePassword(w http.ResponseWriter, r *http.Request, req *request) error {
	var in struct{ Password string }
	if err := readBody(w, r, &in); err != nil {
		return err
	}
	if err := s.checkAdminPassword(req, in.Password); err != nil {
		return err
	}
	writeJSON(w, 200, obj{"ok": true})
	return nil
}

// olderVersion melaporkan apakah a lebih lama dari b (angka dipisah titik).
func olderVersion(a, b string) bool {
	x, y := strings.Split(a, "."), strings.Split(b, ".")
	for i := range max(len(x), len(y)) {
		n, m := 0, 0
		if i < len(x) {
			n, _ = strconv.Atoi(x[i])
		}
		if i < len(y) {
			m, _ = strconv.Atoi(y[i])
		}
		if n != m {
			return n < m
		}
	}
	return false
}

// unpackUpdate memeriksa paket dan menulis sistemnya ke file.
func unpackUpdate(source io.Reader, file string) (updateManifest, error) {
	var manifest updateManifest
	bad := fail(400, invalidPackage)
	archive := tar.NewReader(source)
	header, err := archive.Next()
	if err != nil || header.Name != "manifest.json" || header.Size > 4096 {
		return manifest, bad
	}
	if json.NewDecoder(archive).Decode(&manifest) != nil || manifest.Product != "monolithos" || manifest.Arch != "x86_64" ||
		manifest.Version == "" || len(manifest.Version) > 20 || manifest.Size < 4 || manifest.Size > maxSystemSize {
		return manifest, bad
	}
	if olderVersion(manifest.Version, version) {
		return manifest, fail(400, "This package is older than the installed version.")
	}
	header, err = archive.Next()
	if err != nil || header.Name != "rootfs.squashfs" || header.Size != manifest.Size {
		return manifest, bad
	}
	out, err := os.OpenFile(file, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return manifest, err
	}
	defer out.Close()
	sum := sha256.New()
	magic := make([]byte, 4)
	if _, err := io.ReadFull(archive, magic); err != nil || string(magic) != "hsqs" {
		return manifest, bad
	}
	sum.Write(magic)
	if _, err := out.Write(magic); err != nil {
		return manifest, err
	}
	if _, err := io.Copy(io.MultiWriter(out, sum), archive); err != nil {
		if errors.Is(err, io.ErrUnexpectedEOF) {
			return manifest, bad
		}
		return manifest, err
	}
	if hex.EncodeToString(sum.Sum(nil)) != manifest.SHA256 {
		return manifest, bad
	}
	return manifest, out.Close()
}

func (s *server) applyUpdate(w http.ResponseWriter, r *http.Request, req *request) (result error) {
	if !installedSystem() {
		return fail(409, "Updates are only available on an installed system.")
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxSystemSize+1<<20)
	form, err := r.MultipartReader()
	if err != nil {
		return fail(400, "Invalid request body.")
	}
	// Sandi harus datang lebih dulu, sebelum berkas diterima.
	part, err := form.NextPart()
	if err != nil || part.FormName() != "password" {
		return fail(400, "Administrator password is required.")
	}
	password, err := io.ReadAll(io.LimitReader(part, 512))
	if err != nil {
		return err
	}
	if err := s.checkAdminPassword(req, string(password)); err != nil {
		return err
	}
	part, err = form.NextPart()
	if err != nil || part.FormName() != "installer" {
		return fail(400, invalidPackage)
	}
	if !s.busy.TryLock() {
		return fail(409, "Another system operation is in progress.")
	}
	dir := filepath.Join(s.state, "update")
	applied := false
	defer func() {
		os.RemoveAll(dir)
		if !applied {
			s.busy.Unlock() // bila berhasil, kunci dipegang sampai restart
		}
		if result != nil {
			message := "Update failed."
			var known httpError
			if errors.As(result, &known) {
				message = known.message
			}
			s.update.set("failed", "failed", 0, "", message)
		}
	}()
	s.update.set("running", "verifying", 20, "", "Receiving and verifying the update package")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	file := filepath.Join(dir, "rootfs.squashfs")
	manifest, err := unpackUpdate(part, file)
	if err != nil {
		return err
	}
	s.update.set("running", "installing", 60, manifest.Version, "Writing the new system to the spare partition")
	if err := systemTool("apply", file); err != nil {
		log.Printf("pembaruan gagal: %v", err)
		return fail(500, "Could not install the update. The current system was not changed.")
	}
	applied = true
	s.rebooting.Store(true)
	message := "Update installed. The device is restarting."
	s.update.set("completed", "rebooting", 100, manifest.Version, message)
	s.record(req, "system.update", "Host Server", "Installed update "+manifest.Version)
	writeJSON(w, 200, obj{"ok": true, "applied": true, "restarting": true, "rebooting": true, "progress": 100,
		"version": manifest.Version, "message": message})
	power("reboot")
	return nil
}

// confirmBoot menjadikan sistem hasil pembaruan pilihan tetap setelah layanan
// web berjalan cukup lama. Sebelum itu, restart akan kembali ke sistem lama.
func (s *server) confirmBoot(ctx context.Context) {
	if !strings.Contains(readText("/proc/cmdline"), "monolith.trial") {
		return
	}
	select {
	case <-ctx.Done():
		return
	case <-time.After(30 * time.Second):
	}
	if err := systemTool("confirm"); err != nil {
		log.Printf("konfirmasi boot gagal: %v", err)
		return
	}
	s.store.update(func(db *database) error {
		db.log("", "system", "system.update_confirmed", "Host Server", "Updated system started successfully", "127.0.0.1")
		return nil
	})
}
