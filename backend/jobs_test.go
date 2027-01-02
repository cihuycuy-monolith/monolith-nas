package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func admin(t *testing.T) (*server, *client) {
	s, newClient := start(t)
	c := newClient()
	c.call("POST", "/api/auth/setup", obj{"username": "admin", "password": "rahasia-123", "confirmPassword": "rahasia-123"}, 201)
	return s, c
}

func TestTrashAndEmpty(t *testing.T) {
	s, c := admin(t)
	dir := filepath.Join(s.data, "Documents", "besar")
	os.MkdirAll(dir, 0o755)
	os.WriteFile(filepath.Join(dir, "isi.bin"), make([]byte, 1<<20), 0o644)

	c.call("POST", "/api/files/delete", obj{"items": []string{"Documents/besar"}}, 200)
	// Permintaan ulang tidak membuat entri ganda.
	c.call("POST", "/api/files/delete", obj{"items": []string{"Documents/besar"}}, 200)
	items := c.call("GET", "/api/files/trash", nil, 200)["items"].([]any)
	if len(items) != 1 {
		t.Fatal("sampah:", items)
	}
	c.call("POST", "/api/files/trash/empty", obj{}, 200)
	if items = c.call("GET", "/api/files/trash", nil, 200)["items"].([]any); len(items) != 0 {
		t.Fatal("sampah belum kosong:", items)
	}
	left, _ := filepath.Glob(filepath.Join(s.trashDir(), "purging-*"))
	if len(left) != 0 {
		t.Fatal("sisa buangan:", left)
	}
	if len(c.call("GET", "/api/jobs", nil, 200)["jobs"].([]any)) == 0 {
		t.Fatal("job tidak tercatat")
	}
}

func TestJobConflicts(t *testing.T) {
	runner := newJobRunner()
	release := make(chan struct{})
	wait := func() error { <-release; return nil }
	if err := runner.start(&job{UserID: "a", Kind: "move", claimed: []string{"/d/film"}, exclusive: true}, wait); err != nil {
		t.Fatal(err)
	}
	if runner.start(&job{UserID: "a", Kind: "delete", claimed: []string{"/d/film/1.mp4"}, exclusive: true}, wait) == nil {
		t.Fatal("isi folder yang sedang dipindah tidak boleh dihapus")
	}
	if runner.start(&job{UserID: "a", Kind: "copy", claimed: []string{"/d"}}, wait) == nil {
		t.Fatal("folder induk tidak boleh disalin saat isinya dipindah")
	}
	if err := runner.start(&job{UserID: "a", Kind: "empty"}, wait); err != nil {
		t.Fatal(err)
	}
	if runner.start(&job{UserID: "a", Kind: "empty"}, wait) == nil {
		t.Fatal("empty trash tidak boleh berjalan dua kali")
	}
	close(release)
}

func TestFolderSearchAndViews(t *testing.T) {
	s, c := admin(t)
	os.MkdirAll(filepath.Join(s.data, "Documents", "a", "b"), 0o755)
	os.WriteFile(filepath.Join(s.data, "Documents", "a", "b", "laporan.txt"), []byte("x"), 0o644)
	os.WriteFile(filepath.Join(s.data, "Media", "laporan.mp3"), []byte("x"), 0o644)
	found := names(c.call("GET", "/api/files/search?path=Documents&q=lapor", nil, 200))
	if found != "laporan.txt" {
		t.Fatal("pencarian dalam folder:", found)
	}
	c.call("GET", "/api/files/search?path=../..&q=a", nil, 403)
	all := names(c.call("GET", "/api/files/search?path=&q=state", nil, 200))
	if strings.Contains(all, "state.json") {
		t.Fatal("folder sistem ikut dicari:", all)
	}
	c.call("PUT", "/api/files/views", obj{"key": "personal:Documents", "view": "list"}, 200)
	c.call("PUT", "/api/files/views", obj{"key": "x", "view": "aneh"}, 400)
	if c.call("GET", "/api/files/views", nil, 200)["views"].(obj)["personal:Documents"] != "list" {
		t.Fatal("tampilan tidak diingat")
	}
}

func TestDiskFoldersNotLocked(t *testing.T) {
	u := user{Role: roleAdmin}
	if !lockedIn(u, "personal", "Documents") || lockedIn(u, "disk", "Documents") || !lockedIn(u, "disk", "") {
		t.Fatal("kunci folder bawaan keliru")
	}
}

func TestSMBActivity(t *testing.T) {
	m := newSMBMonitor()
	at := time.Now()
	file := openFile{path: "/DATA/Media/film.mkv", size: 100 << 20, allocated: 10 << 20, writable: true, modified: at}
	m.record(7, processIO{}, []openFile{file}, at)
	m.record(7, processIO{disk: 10 << 20, wrote: 10 << 20}, []openFile{file}, at.Add(smbInterval))
	list := m.list()
	if len(list) != 1 || list[0].Direction != "receive" || list[0].File != "film.mkv" || list[0].TotalBytes != 100<<20 || list[0].DoneBytes != 10<<20 {
		t.Fatalf("aktivitas: %+v", list)
	}
	m.settle(map[int]bool{}, at.Add(time.Minute))
	if list = m.list(); len(list) != 1 || list[0].Status != "done" {
		t.Fatalf("selesai: %+v", list)
	}
}

func TestNameConflicts(t *testing.T) {
	s, c := admin(t)
	write := func(rel, content string) {
		os.WriteFile(filepath.Join(s.data, rel), []byte(content), 0o644)
	}
	read := func(rel string) string {
		raw, _ := os.ReadFile(filepath.Join(s.data, rel))
		return string(raw)
	}
	write("Documents/a.txt", "baru")
	write("Media/a.txt", "lama")
	found := c.call("POST", "/api/files/conflicts", obj{"destPath": "Media", "items": []string{"a.txt", "b.txt"}}, 200)["existing"].([]any)
	if len(found) != 1 || found[0] != "a.txt" {
		t.Fatal("konflik:", found)
	}
	copyTo := func(mode string) {
		c.call("POST", "/api/files/transfer", obj{"mode": "copy", "items": []string{"Documents/a.txt"}, "destPath": "Media", "conflict": mode}, 200)
	}
	copyTo("skip")
	if read("Media/a.txt") != "lama" {
		t.Fatal("skip menimpa")
	}
	copyTo("keep")
	if read("Media/a (1).txt") != "baru" {
		t.Fatal("duplikat tidak dibuat")
	}
	copyTo("replace")
	if read("Media/a.txt") != "baru" {
		t.Fatal("tidak ditimpa")
	}
	c.upload("path=Media&conflict=replace", "a.txt", "unggahan", 201)
	if read("Media/a.txt") != "unggahan" {
		t.Fatal("unggahan tidak menimpa:", read("Media/a.txt"))
	}
	if items := c.call("GET", "/api/files/trash", nil, 200)["items"].([]any); len(items) != 2 {
		t.Fatal("yang ditimpa harus ada di Trash:", len(items))
	}
	// Menyalin ke folder asal dengan "timpa" tidak boleh membuang sumbernya.
	c.call("POST", "/api/files/transfer", obj{"mode": "copy", "items": []string{"Documents/a.txt"}, "destPath": "Documents", "conflict": "replace"}, 200)
	if read("Documents/a.txt") != "baru" {
		t.Fatal("sumber hilang")
	}
}

func TestUsageByType(t *testing.T) {
	s, c := admin(t)
	os.WriteFile(filepath.Join(s.data, "Documents", "a.pdf"), make([]byte, 1000), 0o644)
	os.WriteFile(filepath.Join(s.data, "Media", "b.mp4"), make([]byte, 2000), 0o644)
	deadline := time.Now().Add(5 * time.Second)
	for {
		res := c.call("GET", "/api/storage/usage", nil, 200)
		if home, ok := res["mounts"].(obj)["home"].(obj); ok {
			if home["document"].(float64) != 1000 || home["video"].(float64) != 2000 {
				t.Fatal("rincian jenis berkas:", home)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("hitungan tidak selesai")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// Berkas di disk lain harus membawa scope dan diskId agar bisa dibuka.
func TestEntryKeepsScope(t *testing.T) {
	_, c := admin(t)
	c.call("POST", "/api/files/create-text", obj{"parentPath": "Documents", "name": "x.txt", "content": "x"}, 201)
	item := c.call("GET", "/api/files/list?path=Documents", nil, 200)["items"].([]any)[0].(obj)
	if item["scope"] != "personal" || item["diskId"] != nil {
		t.Fatal("scope:", item)
	}
}
