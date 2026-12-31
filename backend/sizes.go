package main

// Ukuran folder dihitung di belakang layar oleh satu pekerja, lalu disimpan
// sementara. Permintaan web tidak pernah menelusuri disk sendiri-sendiri, jadi
// halaman yang dibiarkan terbuka tidak menumpuk pekerjaan dan memori.

import (
	"sync"
	"time"
)

const (
	sizeLife    = time.Minute
	sizeEntries = 5000
)

type sizeEntry struct {
	size           int64
	at             time.Time
	known, pending bool
	done           chan struct{}
}

type sizeCache struct {
	mu      sync.Mutex
	entries map[string]*sizeEntry
	queue   []string
	working bool
}

func newSizeCache() *sizeCache { return &sizeCache{entries: map[string]*sizeEntry{}} }

// get mengembalikan ukuran terakhir yang diketahui. Bila sudah usang, hitungan
// baru diantrekan; wait adalah lama menunggu saat belum pernah dihitung.
func (c *sizeCache) get(path string, wait time.Duration) (int64, bool) {
	c.mu.Lock()
	e := c.entries[path]
	if e == nil {
		if len(c.entries) >= sizeEntries && !c.working {
			clear(c.entries)
		}
		e = &sizeEntry{}
		c.entries[path] = e
	}
	if !e.pending && (!e.known || time.Since(e.at) > sizeLife) {
		e.pending, e.done = true, make(chan struct{})
		c.queue = append(c.queue, path)
		if !c.working {
			c.working = true
			go c.work()
		}
	}
	size, known, done := e.size, e.known, e.done
	c.mu.Unlock()
	if known || wait <= 0 {
		return size, known
	}
	select {
	case <-done:
	case <-time.After(wait):
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return e.size, e.known
}

func (c *sizeCache) work() {
	for {
		c.mu.Lock()
		if len(c.queue) == 0 {
			c.working = false
			c.mu.Unlock()
			return
		}
		path := c.queue[0]
		c.queue = c.queue[1:]
		c.mu.Unlock()
		size := dirSize(path)
		c.mu.Lock()
		if e := c.entries[path]; e != nil && e.pending {
			e.size, e.known, e.pending, e.at = size, true, false, time.Now()
			close(e.done)
		}
		c.mu.Unlock()
	}
}

// expire menandai semua ukuran perlu dihitung ulang (berkas baru saja berubah).
func (c *sizeCache) expire() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, e := range c.entries {
		e.at = time.Time{}
	}
}
