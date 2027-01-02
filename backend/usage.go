package main

// Rincian pemakaian per jenis berkas untuk Settings → Storage. Menelusuri disk
// besar itu mahal, jadi dihitung di belakang layar, satu disk bergantian, dan
// disimpan beberapa menit.

import (
	"io/fs"
	"net/http"
	"path/filepath"
	"sync"
	"time"
)

const (
	usageLife  = 2 * time.Minute
	usageFiles = 2_000_000
)

type typeUsage struct {
	Image    int64 `json:"image"`
	Video    int64 `json:"video"`
	Audio    int64 `json:"audio"`
	Document int64 `json:"document"`
	Archive  int64 `json:"archive"`
	at       time.Time
	known    bool
}

type usageCache struct {
	mu      sync.Mutex
	entries map[string]typeUsage
	working bool
}

// snapshot mengembalikan angka terakhir dan memulai hitungan ulang bila usang.
func (s *server) usageSnapshot(roots map[string]string) (map[string]typeUsage, bool) {
	c := &s.usage
	c.mu.Lock()
	defer c.mu.Unlock()
	out, stale, pending := map[string]typeUsage{}, map[string]string{}, false
	for key, root := range roots {
		e := c.entries[root]
		if e.known {
			out[key] = e
		} else {
			pending = true
		}
		if !e.known || time.Since(e.at) > usageLife {
			stale[key] = root
		}
	}
	if len(stale) > 0 && !c.working {
		c.working = true
		go func() {
			for _, root := range stale {
				e := s.countTypes(root)
				c.mu.Lock()
				if c.entries == nil {
					c.entries = map[string]typeUsage{}
				}
				c.entries[root] = e
				c.mu.Unlock()
			}
			c.mu.Lock()
			c.working = false
			c.mu.Unlock()
		}()
	}
	return out, pending
}

func (s *server) countTypes(root string) typeUsage {
	var t typeUsage
	s.walk(root, usageFiles, func(info fs.FileInfo, rel string) {
		if !info.Mode().IsRegular() {
			return
		}
		switch category(filepath.Base(rel), false) {
		case "image":
			t.Image += info.Size()
		case "video":
			t.Video += info.Size()
		case "audio":
			t.Audio += info.Size()
		case "document":
			t.Document += info.Size()
		case "archive":
			t.Archive += info.Size()
		}
	})
	t.at, t.known = time.Now(), true
	return t
}

func (s *server) usageRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/storage/usage", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		roots := map[string]string{"home": s.data}
		for _, d := range mountedDisks() {
			mount := d["mountPoint"].(string)
			roots[mount] = mount
		}
		mounts, pending := s.usageSnapshot(roots)
		writeJSON(w, 200, obj{"mounts": mounts, "pending": pending})
		return nil
	}))
}
