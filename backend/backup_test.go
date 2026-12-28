package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestBackup(t *testing.T) {
	s, newClient := start(t)
	c := newClient()
	c.call("POST", "/api/auth/setup", obj{"username": "admin", "password": "rahasia-uji-1", "confirmPassword": "rahasia-uji-1"}, 201)
	source := filepath.Join(s.data, "Documents")
	dest := filepath.Join(s.data, "Backup")
	outside := t.TempDir()
	os.MkdirAll(filepath.Join(source, "sub"), 0o755)
	os.WriteFile(filepath.Join(source, "sub", "a.txt"), []byte("satu"), 0o644)
	os.Symlink(outside, filepath.Join(source, "tautan"))

	c.call("POST", "/api/backup/tasks", obj{"name": "x", "sourcePath": "/home", "destPath": "/home/Backup"}, 400)
	c.call("POST", "/api/backup/tasks", obj{"name": "x", "sourcePath": "/etc", "destPath": "/home/Backup"}, 400)
	made := c.call("POST", "/api/backup/tasks", obj{"name": "Dok", "sourcePath": "/home/Documents", "destPath": "/home/Backup", "schedule": "daily"}, 201)
	id := made["task"].(obj)["id"].(string)
	run := func(want string) {
		t.Helper()
		c.call("POST", "/api/backup/tasks/"+id+"/run", nil, 202)
		for range 200 {
			task, _ := s.findTask(id)
			if task.Status != "running" {
				if task.Status != want {
					t.Fatal(task.Status, task.Message)
				}
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal("tidak selesai")
	}
	run("completed")
	read := func(name string) string {
		b, _ := os.ReadFile(filepath.Join(dest, name))
		return string(b)
	}
	if read("sub/a.txt") != "satu" {
		t.Fatal("tidak tersalin")
	}
	os.Remove(filepath.Join(source, "sub", "a.txt"))
	os.WriteFile(filepath.Join(source, "b.txt"), []byte("dua"), 0o644)
	run("completed")
	if read("sub/a.txt") != "satu" || read("b.txt") != "dua" {
		t.Fatal("backup harus menambah tanpa menghapus")
	}
	// Symlink di tujuan tidak boleh membawa tulisan ke luar.
	os.RemoveAll(filepath.Join(dest, "sub"))
	os.Symlink(outside, filepath.Join(dest, "sub"))
	os.WriteFile(filepath.Join(source, "sub", "c.txt"), []byte("tiga"), 0o644)
	run("failed")
	if _, err := os.Stat(filepath.Join(outside, "c.txt")); err == nil {
		t.Fatal("tulisan keluar dari folder tujuan")
	}
	if len(c.call("GET", "/api/backup/browse?path=/home", nil, 200)["directories"].([]any)) < 5 {
		t.Fatal("browse kosong")
	}
	c.call("DELETE", "/api/backup/tasks/"+id, nil, 200)

	at := time.Date(2026, 12, 27, 3, 0, 0, 0, time.UTC) // Minggu
	if !due(backupTask{Enabled: true, Schedule: "weekly"}, at) || due(backupTask{Enabled: true, Schedule: "daily"}, at) {
		t.Fatal("jadwal salah")
	}
}
