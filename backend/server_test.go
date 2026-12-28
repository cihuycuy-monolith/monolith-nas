package main

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type client struct {
	t    *testing.T
	url  string
	http *http.Client
	csrf string
}

func start(t *testing.T) (*server, func() *client) {
	t.Helper()
	web := t.TempDir()
	os.WriteFile(filepath.Join(web, "index.html"), []byte("<html>ok</html>"), 0o644)
	s, err := newServer(t.TempDir(), web, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	s.connected = func(string) bool { return true }
	h := httptest.NewServer(s.handler())
	t.Cleanup(h.Close)
	return s, func() *client {
		jar, _ := cookiejar.New(nil)
		return &client{t: t, url: h.URL, http: &http.Client{Jar: jar}}
	}
}

func (c *client) send(method, path, contentType string, body io.Reader, want int) []byte {
	c.t.Helper()
	req, _ := http.NewRequest(method, c.url+path, body)
	req.Header.Set("X-Requested-With", "MONOLITH")
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	req.Header.Set("X-CSRF-Token", c.csrf)
	res, err := c.http.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if res.StatusCode != want {
		c.t.Fatalf("%s %s: status %d, ingin %d: %s", method, path, res.StatusCode, want, raw)
	}
	return raw
}

func (c *client) call(method, path string, body any, want int) obj {
	c.t.Helper()
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	}
	var out obj
	json.Unmarshal(c.send(method, path, "application/json", reader, want), &out)
	if token, ok := out["csrfToken"].(string); ok {
		c.csrf = token
	}
	return out
}

func (c *client) upload(query, relative, content string, want int) {
	c.t.Helper()
	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	w.WriteField("relativePath", relative)
	part, _ := w.CreateFormFile("file", "x.txt")
	part.Write([]byte(content))
	w.Close()
	c.send("POST", "/api/files/upload?"+query, w.FormDataContentType(), &body, want)
}

func names(out obj) string {
	var list []string
	for _, item := range out["items"].([]any) {
		list = append(list, item.(obj)["name"].(string))
	}
	return strings.Join(list, ",")
}

func TestFilesAndUsers(t *testing.T) {
	s, newClient := start(t)
	admin := newClient()
	if admin.call("GET", "/api/auth/status", nil, 200)["setupRequired"] != true {
		t.Fatal("wizard harus muncul")
	}
	setup := obj{"username": "admin", "password": "rahasia-123", "confirmPassword": "rahasia-123"}
	admin.call("POST", "/api/auth/setup", setup, 201)
	newClient().call("POST", "/api/auth/setup", setup, 403)
	newClient().call("POST", "/api/auth/login", obj{"username": "admin", "password": "salah-sekali"}, 401)
	newClient().call("POST", "/api/auth/login", obj{"username": "tidakada", "password": "salah-sekali"}, 401)
	newClient().call("GET", "/api/files/list", nil, 401)

	// Susunan data ZimaOS; folder sistem tidak terlihat.
	os.MkdirAll(filepath.Join(s.data, "docker", "x"), 0o755)
	list := names(admin.call("GET", "/api/files/list?scope=personal&path=", nil, 200))
	if list != "AppData,Backup,Documents,Downloads,Gallery,Media,Users" {
		t.Fatal("isi akar:", list)
	}

	admin.call("POST", "/api/files/folder", obj{"parentPath": "Documents", "name": "kerja"}, 201)
	admin.call("POST", "/api/files/create-text", obj{"parentPath": "Documents/kerja", "name": "a.txt", "content": "halo"}, 201)
	admin.upload("path=Documents", "sub/b.txt", "isi b", 201)
	admin.upload("path=Documents", "sub/b.txt", "isi c", 201)
	if got := names(admin.call("GET", "/api/files/list?path=Documents/sub", nil, 200)); got != "b (1).txt,b.txt" {
		t.Fatal("unggah:", got)
	}
	if got := string(admin.send("GET", "/api/files/download?path=Documents/kerja/a.txt", "", nil, 200)); got != "halo" {
		t.Fatal("unduh:", got)
	}
	admin.call("POST", "/api/files/rename", obj{"relPath": "Documents/kerja/a.txt", "newName": "z.txt"}, 200)
	admin.call("POST", "/api/files/transfer", obj{"mode": "copy", "items": []string{"Documents/kerja"}, "destPath": "Backup"}, 200)
	admin.call("POST", "/api/files/transfer", obj{"mode": "move", "items": []string{"Documents/kerja"}, "destPath": "Documents/kerja"}, 400)
	admin.call("POST", "/api/files/delete", obj{"items": []string{"Documents/kerja"}}, 200)
	trash := admin.call("GET", "/api/files/trash", nil, 200)["items"].([]any)
	if len(trash) != 1 || trash[0].(obj)["original_rel_path"] != "Documents/kerja" {
		t.Fatal("sampah:", trash)
	}
	admin.call("POST", "/api/files/trash/restore", obj{"id": trash[0].(obj)["id"]}, 200)
	admin.send("GET", "/api/files/download?path=Documents/kerja/z.txt", "", nil, 200)

	// Folder bawaan, folder sistem, dan jalan keluar ditolak.
	admin.call("POST", "/api/files/delete", obj{"items": []string{"Documents"}}, 403)
	admin.call("POST", "/api/files/delete", obj{"items": []string{""}}, 403)
	admin.call("GET", "/api/files/list?path=../..", nil, 403)
	admin.call("GET", "/api/files/list?path=docker", nil, 403)
	admin.send("GET", "/api/files/download?path=.monolith/state.json", "", nil, 403)
	os.Symlink("/etc", filepath.Join(s.data, "Documents", "keluar"))
	os.Symlink(s.state, filepath.Join(s.data, "Documents", "rahasia"))
	admin.send("GET", "/api/files/download?path=Documents/keluar/hostname", "", nil, 403)
	admin.send("GET", "/api/files/download?path=Documents/rahasia/state.json", "", nil, 403)
	admin.upload("path=Documents", "keluar/x.txt", "x", 403)
	admin.upload("path=Documents", "../../x.txt", "x", 400)

	// CSRF.
	token := admin.csrf
	admin.csrf = "palsu"
	admin.call("POST", "/api/files/folder", obj{"name": "x"}, 403)
	admin.csrf = token

	// Pengguna biasa hanya melihat rumahnya sendiri.
	created := admin.call("POST", "/api/users/create", obj{"username": "budi", "displayName": "Budi", "password": "rahasia-456", "quotaGb": 0.000001}, 201)
	id := created["user"].(obj)["id"].(string)
	budi := newClient()
	budi.call("POST", "/api/auth/login", obj{"username": "budi", "password": "rahasia-456"}, 200)
	if got := names(budi.call("GET", "/api/files/list", nil, 200)); got != "Documents,Downloads,Gallery,Media" {
		t.Fatal("rumah budi:", got)
	}
	budi.call("GET", "/api/users/list", nil, 403)
	budi.call("GET", "/api/activity/list", nil, 403)
	budi.call("GET", "/api/files/list?path=../../Documents", nil, 403)
	budi.send("GET", "/api/files/download?ownerUserId=x&path=Documents/a", "", nil, 403)
	budi.upload("path=Documents", "besar.txt", strings.Repeat("x", 5000), 507)
	if items := budi.call("GET", "/api/files/trash", nil, 200)["items"].([]any); len(items) != 0 {
		t.Fatal("budi melihat sampah orang lain")
	}

	admin.call("GET", "/api/users/list", nil, 200)
	admin.call("GET", "/api/activity/list", nil, 200)
	admin.call("GET", "/api/activity/hardware", nil, 200)
	admin.call("GET", "/api/activity/analytics?range=1h", nil, 200)
	admin.call("GET", "/api/storage/overview", nil, 200)
	admin.call("GET", "/api/system/info", nil, 200)
	admin.call("GET", "/api/files/media?category=all", nil, 200)
	admin.call("GET", "/api/files/search?q=b", nil, 200)
	admin.call("PATCH", "/api/settings/user", obj{"theme": "light", "dockPosition": "left"}, 200)
	admin.call("PATCH", "/api/settings/system", obj{"language": "id"}, 200)

	admin.call("PATCH", "/api/users/"+id, obj{"disabled": true}, 200)
	budi.call("GET", "/api/files/list", nil, 401)
	me := admin.call("GET", "/api/auth/status", nil, 200)["user"].(obj)
	admin.call("PATCH", "/api/users/"+me["id"].(string), obj{"role": "standard"}, 400)
	admin.call("DELETE", "/api/users/"+me["id"].(string), nil, 400)
	admin.call("DELETE", "/api/users/"+id, nil, 200)

	// Data bertahan setelah layanan dimulai ulang.
	again, err := newServer(s.data, s.web, s.networkDir)
	if err != nil || again.setupRequired() || again.store.setting("language", "") != "id" {
		t.Fatal("keadaan tidak bertahan", err)
	}
	password, err := again.resetPassword("ADMIN")
	if err != nil || len(password) < 8 {
		t.Fatal("reset sandi", err)
	}
}

func TestStaticNetwork(t *testing.T) {
	out, err := staticNetwork("lo", "192.168.1.10", "255.255.255.0", "192.168.1.1", "1.1.1.1, 8.8.8.8")
	if err != nil || !strings.Contains(out, "Address=192.168.1.10/24") || !strings.Contains(out, "DNS=8.8.8.8") {
		t.Fatal(out, err)
	}
	for _, bad := range [][5]string{
		{"lo", "192.168.1.10", "255.0.255.0", "192.168.1.1", "1.1.1.1"},
		{"lo", "192.168.1.10", "255.255.255.0", "10.0.0.1", "1.1.1.1"},
		{"lo", "192.168.1.10", "255.255.255.0", "192.168.1.1", "1.1.1.1\n[Route]"},
		{"tidakada", "192.168.1.10", "255.255.255.0", "192.168.1.1", "1.1.1.1"},
	} {
		if _, err := staticNetwork(bad[0], bad[1], bad[2], bad[3], bad[4]); err == nil {
			t.Fatal("seharusnya ditolak:", bad)
		}
	}
}
