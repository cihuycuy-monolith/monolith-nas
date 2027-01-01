package main

// Aktivitas salin lewat SMB. Setiap sambungan komputer dilayani satu proses
// smbd, jadi byte yang ditulis atau dikirim proses itu menunjukkan kemajuannya.

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	smbInterval = 2 * time.Second
	smbQuiet    = 6 * time.Second // diam selama ini berarti selesai
)

type smbActivity struct {
	ID         string `json:"id"`
	Direction  string `json:"direction"` // receive: dari komputer ke NAS; send: sebaliknya
	File       string `json:"file"`
	DoneBytes  int64  `json:"doneBytes"`
	TotalBytes int64  `json:"totalBytes"` // ukuran berkas bila sudah diketahui, selain itu 0
	FileBytes  int64  `json:"fileBytes"`  // bagian berkas itu yang sudah ada di NAS
	Rate       int64  `json:"bytesPerSecond"`
	Status     string `json:"status"` // running, done
}

type processIO struct{ read, wrote, disk int64 }

type openFile struct {
	path            string
	size, allocated int64
	writable        bool
	modified        time.Time
}

type smbSession struct {
	activity smbActivity
	last     time.Time
}

type smbMonitor struct {
	mu       sync.Mutex
	previous map[int]processIO
	active   map[int]*smbSession
	finished []smbSession
}

func newSMBMonitor() *smbMonitor {
	return &smbMonitor{previous: map[int]processIO{}, active: map[int]*smbSession{}}
}

func (m *smbMonitor) list() []smbActivity {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []smbActivity{}
	for _, f := range m.finished {
		out = append(out, f.activity)
	}
	for _, a := range m.active {
		out = append(out, a.activity)
	}
	slices.SortFunc(out, func(a, b smbActivity) int { return strings.Compare(a.ID, b.ID) })
	return out
}

// record memasukkan satu pengamatan untuk proses pid.
func (m *smbMonitor) record(pid int, now processIO, files []openFile, at time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	before, seen := m.previous[pid]
	m.previous[pid] = now
	if !seen {
		return
	}
	received, sent := now.disk-before.disk, now.wrote-before.wrote
	direction, moved := "", int64(0)
	switch {
	case received > 256<<10:
		direction, moved = "receive", received
	case sent > 1<<20:
		direction, moved = "send", sent
	default:
		return
	}
	var current openFile
	for _, f := range files {
		if direction == "receive" && (!f.writable || at.Sub(f.modified) > smbQuiet) {
			continue
		}
		if current.path == "" || f.size > current.size {
			current = f
		}
	}
	session := m.active[pid]
	if session != nil && session.activity.Direction != direction {
		m.finish(pid)
		session = nil
	}
	if session == nil {
		if current.path == "" {
			return // menulis tanpa berkas bersama yang terbuka: bukan salinan
		}
		session = &smbSession{activity: smbActivity{ID: "smb-" + strconv.FormatInt(at.UnixMilli(), 36) + "-" + strconv.Itoa(pid),
			Direction: direction, Status: "running"}}
		m.active[pid] = session
	}
	a := &session.activity
	a.DoneBytes += moved
	a.Rate = int64(float64(moved) / smbInterval.Seconds())
	if current.path != "" {
		a.File = filepath.Base(current.path)
		a.TotalBytes, a.FileBytes = 0, 0
		if direction == "receive" && current.size > current.allocated {
			a.TotalBytes, a.FileBytes = current.size, current.allocated
		}
		if direction == "send" {
			a.TotalBytes, a.FileBytes = current.size, min(current.size, a.DoneBytes)
		}
	}
	session.last = at
}

func (m *smbMonitor) finish(pid int) {
	s := m.active[pid]
	if s == nil {
		return
	}
	delete(m.active, pid)
	s.activity.Status, s.activity.Rate = "done", 0
	m.finished = append(m.finished, *s)
}

// settle menutup sesi yang sudah diam dan membuang catatan lama.
func (m *smbMonitor) settle(alive map[int]bool, at time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for pid, s := range m.active {
		if !alive[pid] || at.Sub(s.last) > smbQuiet {
			m.finish(pid)
		}
	}
	for pid := range m.previous {
		if !alive[pid] {
			delete(m.previous, pid)
		}
	}
	m.finished = slices.DeleteFunc(m.finished, func(s smbSession) bool { return at.Sub(s.last) > jobKeep })
}

func procIO(dir string) (out processIO, ok bool) {
	raw, err := os.ReadFile(dir + "/io")
	if err != nil {
		return out, false
	}
	for line := range strings.SplitSeq(string(raw), "\n") {
		key, value, _ := strings.Cut(line, ": ")
		n, _ := strconv.ParseInt(value, 10, 64)
		switch key {
		case "rchar":
			out.read = n
		case "wchar":
			out.wrote = n
		case "write_bytes":
			out.disk = n
		}
	}
	return out, true
}

// openFiles adalah berkas data yang sedang dibuka proses itu.
func openFiles(dir string, roots []string) (files []openFile) {
	entries, err := os.ReadDir(dir + "/fd")
	if err != nil {
		return nil
	}
	for _, e := range entries {
		full := dir + "/fd/" + e.Name()
		target, err := os.Readlink(full)
		if err != nil || !slices.ContainsFunc(roots, func(root string) bool { return within(root, target) }) {
			continue
		}
		info, err := os.Stat(full)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		f := openFile{path: target, size: info.Size(), modified: info.ModTime()}
		if st, ok := info.Sys().(*syscall.Stat_t); ok {
			f.allocated = int64(st.Blocks) * 512
		}
		if raw, err := os.ReadFile(dir + "/fdinfo/" + e.Name()); err == nil {
			for line := range strings.SplitSeq(string(raw), "\n") {
				if value, found := strings.CutPrefix(line, "flags:"); found {
					flags, _ := strconv.ParseInt(strings.TrimSpace(value), 8, 64)
					f.writable = flags&3 != 0
				}
			}
		}
		files = append(files, f)
	}
	return files
}

// run mengamati proses smbd secara berkala.
func (m *smbMonitor) run(ctx context.Context, data string) {
	tick := time.NewTicker(smbInterval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case at := <-tick.C:
			roots := []string{data}
			for _, d := range mountedDisks() {
				if point, ok := d["mountPoint"].(string); ok {
					roots = append(roots, point)
				}
			}
			alive := map[int]bool{}
			procs, _ := filepath.Glob("/proc/[0-9]*")
			for _, dir := range procs {
				comm, err := os.ReadFile(dir + "/comm")
				if err != nil || !strings.HasPrefix(string(comm), "smbd") {
					continue
				}
				pid, _ := strconv.Atoi(filepath.Base(dir))
				if io, ok := procIO(dir); ok {
					alive[pid] = true
					m.record(pid, io, openFiles(dir, roots), at)
				}
			}
			m.settle(alive, at)
		}
	}
}
