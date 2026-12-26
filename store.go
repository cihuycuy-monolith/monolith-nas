package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
)

type Admin struct {
	User    string `json:"user"`
	Display string `json:"display,omitempty"`
	Salt    []byte `json:"salt"`
	Hash    []byte `json:"hash"`
	Iter    int    `json:"iter"`
}

type Share struct {
	Folder   string `json:"folder"`
	ReadOnly bool   `json:"readOnly"`
}

type State struct {
	Admin      *Admin            `json:"admin,omitempty"`
	ServerName string            `json:"serverName,omitempty"`
	Mounts     map[string]string `json:"mounts"` // nama -> UUID
	Shares     map[string]Share  `json:"shares"`
}

type Store struct {
	mu    sync.Mutex
	dir   string
	state State
}

func openStore(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	s := &Store{dir: dir}
	b, err := os.ReadFile(filepath.Join(dir, "state.json"))
	switch {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		return nil, err
	default:
		// File rusak harus menghentikan server, bukan membuka setup ulang.
		if err := json.Unmarshal(b, &s.state); err != nil {
			return nil, err
		}
	}
	if s.state.Mounts == nil {
		s.state.Mounts = map[string]string{}
	}
	if s.state.Shares == nil {
		s.state.Shares = map[string]Share{}
	}
	return s, nil
}

// snapshot mengembalikan salinan yang aman dibaca tanpa kunci.
func (s *Store) snapshot() State {
	s.mu.Lock()
	defer s.mu.Unlock()
	return clone(s.state)
}

func clone(in State) State {
	b, _ := json.Marshal(in)
	var out State
	_ = json.Unmarshal(b, &out)
	if out.Mounts == nil {
		out.Mounts = map[string]string{}
	}
	if out.Shares == nil {
		out.Shares = map[string]Share{}
	}
	return out
}

// update bersifat transaksional: memori hanya berubah bila disk berhasil ditulis.
func (s *Store) update(f func(*State) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := clone(s.state)
	if err := f(&next); err != nil {
		return err
	}
	b, err := json.MarshalIndent(next, "", "  ")
	if err != nil {
		return err
	}
	if err := writeAtomic(filepath.Join(s.dir, "state.json"), b); err != nil {
		return err
	}
	s.state = next
	return nil
}

func writeAtomic(path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	if err := os.Rename(f.Name(), path); err != nil {
		return err
	}
	d, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
