package main

import (
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

// Temuan audit keamanan sebelum rilis beta.

func TestCopyKeepsFilesNamedLikeTrash(t *testing.T) {
	s, _ := admin(t)
	src := t.TempDir()
	for _, name := range []string{".monolith-trash0", "thesis.pdf"} {
		os.WriteFile(filepath.Join(src, name), []byte("x"), 0o644)
	}
	os.Symlink("thesis.pdf", filepath.Join(src, "tautan"))
	var done atomic.Int64
	dst, err := s.jobs.copyItem(src, filepath.Join(t.TempDir(), "hasil"), &done, true)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".monolith-trash0", "thesis.pdf", "tautan"} {
		if _, err := os.Lstat(filepath.Join(dst, name)); err != nil {
			t.Fatal("hilang saat pindah:", name)
		}
	}
}

func TestLoginLimitNotResetByOtherAccount(t *testing.T) {
	s, c := admin(t)
	s.store.update(func(db *database) error {
		db.Users = append(db.Users, &user{ID: "b", Username: "bob", Role: "user", Password: hashPassword("Rahasia-123!")})
		return nil
	})
	name := ""
	s.store.view(func(db *database) { name = db.Users[0].Username })
	for i := 0; i < 12; i++ {
		c.call("POST", "/api/auth/login", obj{"username": name, "password": "salah"}, 401)
		if i == 10 {
			c.call("POST", "/api/auth/login", obj{"username": "bob", "password": "Rahasia-123!"}, 200)
		}
	}
	c.call("POST", "/api/auth/login", obj{"username": name, "password": "salah"}, 429)
}

func TestReplaceSparesSystemFolders(t *testing.T) {
	s, _ := admin(t)
	docker := filepath.Join(s.data, "docker")
	os.MkdirAll(docker, 0o755)
	req := &request{}
	s.store.view(func(db *database) { req.user = *db.Users[0] })
	if err := s.replace(req, "personal", "", s.data, "docker", docker, filepath.Join(s.data, "Documents", "docker")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(docker); err != nil {
		t.Fatal("folder Docker disingkirkan:", err)
	}
}

func TestUploadLimitAndDiskTrash(t *testing.T) {
	s, _ := admin(t)
	home := t.TempDir()
	os.WriteFile(filepath.Join(home, "a"), make([]byte, 600), 0o644)
	s.store.update(func(db *database) error {
		db.Trash = append(db.Trash, trashItem{ID: "t", UserID: "b", Size: 300})
		return nil
	})
	limit, _ := s.uploadLimit(user{ID: "b", Role: "user", QuotaBytes: 1000}, home, home)
	if limit != 100 {
		t.Fatal("sisa kuota:", limit)
	}
	disk := t.TempDir()
	if err := os.Symlink(home, filepath.Join(disk, trashFolder)); err != nil {
		t.Fatal(err)
	}
	if _, err := diskTrash(disk, "b"); err == nil {
		t.Fatal("symlink diikuti")
	}
}

func TestShareFollowsDisk(t *testing.T) {
	s, _ := admin(t)
	mount := t.TempDir()
	list := []share{{Name: "a", Path: mount, DiskID: "lama"}, {Name: "b", Path: mount}}
	disks := func() []obj { return []obj{{"id": "baru", "mountPoint": mount}} }
	if got := s.liveShares(list, disks); len(got) != 1 || got[0].Name != "b" {
		t.Fatal("share disk lain masih aktif:", got)
	}
}
