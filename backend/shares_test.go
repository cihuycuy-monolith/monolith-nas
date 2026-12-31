package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestShareConfig(t *testing.T) {
	conf := smbConfig([]share{{Name: "Media", Path: "/DATA/Media"}, {Name: "Publik", Path: "/DATA/P", Guest: true, ReadOnly: true}})
	for _, want := range []string{"[Media]", "path = /DATA/Media", "valid users = monolith", "[Publik]", "guest ok = yes", "map to guest = Bad User", "follow symlinks = no"} {
		if !strings.Contains(conf, want) {
			t.Error("hilang:", want)
		}
	}
	if !strings.Contains(smbConfig([]share{{Name: "a", Path: "/x"}}), "map to guest = Never") {
		t.Error("tamu harus ditolak")
	}
	for _, bad := range []string{"", "global", "a]\n[b", "x/y", "a%U"} {
		if _, err := shareName(bad); err == nil {
			t.Error("nama diterima:", bad)
		}
	}
}

func TestSMBUser(t *testing.T) {
	dir := t.TempDir()
	passwd, group := filepath.Join(dir, "passwd"), filepath.Join(dir, "group")
	os.WriteFile(passwd, []byte("root:x:0:0::/root:/bin/sh"), 0o644)
	os.WriteFile(group, []byte("root:x:0:\n"), 0o644)
	for range 2 {
		if err := ensureSMBUser(passwd, group); err != nil {
			t.Fatal(err)
		}
	}
	raw, _ := os.ReadFile(passwd)
	if strings.Count(string(raw), "monolith:") != 1 || !strings.Contains(string(raw), "/bin/sh\nmonolith:") {
		t.Fatal(string(raw))
	}
}

func TestSizeCache(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "a"), make([]byte, 10), 0o644)
	c := newSizeCache()
	if size, known := c.get(dir, time.Second); !known || size != 10 {
		t.Fatal(size, known)
	}
	os.WriteFile(filepath.Join(dir, "b"), make([]byte, 5), 0o644)
	if size, _ := c.get(dir, 0); size != 10 {
		t.Fatal("harus memakai simpanan", size)
	}
	c.expire()
	c.get(dir, 0) // mengantrekan hitungan baru
	for range 100 {
		if size, _ := c.get(dir, 0); size == 15 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("ukuran tidak diperbarui")
}
