package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type fake struct {
	mu      sync.Mutex
	calls   []string
	lsblk   string
	failCmd string
}

func (f *fake) Run(_ context.Context, _, name string, args ...string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, name+" "+strings.Join(args, " "))
	if name == f.failCmd {
		return nil, errors.New("gagal")
	}
	if name == "lsblk" {
		return []byte(f.lsblk), nil
	}
	return nil, nil
}

func (f *fake) log() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return strings.Join(f.calls, "\n")
}

type env struct {
	t *testing.T
	s *Server
	f *fake
	u string
	c *http.Client
}

func setup(t *testing.T, login bool) *env {
	t.Helper()
	st, err := openStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	f := &fake{}
	s, err := newServer(st, t.TempDir(), f)
	if err != nil {
		t.Fatal(err)
	}
	s.sambaConf = filepath.Join(t.TempDir(), "monolithos.conf")
	s.secureCookie = true
	if err := s.prepareSetupToken(); err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewTLSServer(s.handler())
	t.Cleanup(ts.Close)
	c := ts.Client()
	c.Jar, _ = cookiejar.New(nil)
	c.Transport.(*http.Transport).TLSClientConfig = &tls.Config{InsecureSkipVerify: true} // hanya tes
	e := &env{t, s, f, ts.URL, c}
	if login {
		e.want(200, "POST", "/api/setup", `{"user":"admin","password":"sandi-panjang-sekali","token":"`+s.auth.setupToken+`"}`)
	}
	return e
}

func (e *env) do(method, path, body string, hdr ...string) (int, string) {
	req, _ := http.NewRequest(method, e.u+path, strings.NewReader(body))
	req.Header.Set("X-MonolithOS", "1")
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	res, err := e.c.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

func (e *env) want(code int, method, path, body string, hdr ...string) string {
	e.t.Helper()
	got, b := e.do(method, path, body, hdr...)
	if got != code {
		e.t.Fatalf("%s %s: dapat %d %s, ingin %d", method, path, got, b, code)
	}
	return b
}

func TestAuth(t *testing.T) {
	e := setup(t, false)
	for _, p := range []string{"/api/system", "/api/files", "/api/apps", "/api/disks", "/api/shares"} {
		e.want(401, "GET", p, "")
	}
	e.want(403, "POST", "/api/setup", `{"user":"admin","password":"sandi-panjang-sekali","token":"salah"}`)
	tok := e.s.auth.setupToken
	e.want(400, "POST", "/api/setup", `{"user":"admin","password":"pendek","token":"`+tok+`"}`)
	e.want(200, "POST", "/api/setup", `{"user":"admin","password":"sandi-panjang-sekali","token":"`+tok+`"}`)
	e.want(403, "POST", "/api/setup", `{"user":"lain","password":"sandi-panjang-sekali","token":"`+tok+`"}`)
	e.want(200, "GET", "/api/system", "")
	e.want(200, "POST", "/api/logout", "")
	e.want(401, "GET", "/api/system", "")
	e.want(200, "POST", "/api/login", `{"user":"admin","password":"sandi-panjang-sekali"}`)
}

func TestRateLimit(t *testing.T) {
	e := setup(t, true)
	for range maxFails {
		e.want(401, "POST", "/api/login", `{"user":"admin","password":"salah-salah-salah"}`)
	}
	e.want(429, "POST", "/api/login", `{"user":"admin","password":"sandi-panjang-sekali"}`)
}

func TestCSRF(t *testing.T) {
	e := setup(t, true)
	body := `{"path":"x"}`
	e.want(403, "POST", "/api/files/mkdir", body, "X-MonolithOS", "")
	e.want(403, "POST", "/api/files/mkdir", body, "Sec-Fetch-Site", "cross-site")
	e.want(403, "POST", "/api/files/mkdir", body, "Origin", "https://jahat.example")
	e.want(201, "POST", "/api/files/mkdir", body)
}

func TestFiles(t *testing.T) {
	e := setup(t, true)
	files := filepath.Join(e.s.dataDir, "files")
	outside := t.TempDir()
	os.WriteFile(filepath.Join(outside, "rahasia"), []byte("RAHASIA"), 0o600)
	os.Symlink(outside, filepath.Join(files, "kabur"))

	e.want(201, "PUT", "/api/files/upload?path=a.html", "<script>x</script>")
	e.want(409, "PUT", "/api/files/upload?path=a.html", "lain")
	if got := e.want(200, "GET", "/api/files/download?path=a.html", ""); got != "<script>x</script>" {
		t.Fatal(got)
	}
	for _, p := range []string{"kabur/rahasia", "../../etc/passwd", "%2e%2e/%2e%2e/etc/passwd"} {
		if code, b := e.do("GET", "/api/files/download?path="+p, ""); code == 200 || strings.Contains(b, "RAHASIA") {
			t.Fatalf("lolos lewat %s: %d", p, code)
		}
	}
	e.want(400, "GET", "/api/files?path=kabur", "")
	e.want(403, "PUT", "/api/files/upload?path=kabur/baru", "x")
	for _, p := range []string{"", ".", "..", "drives", "media", "drives/usb"} {
		e.want(403, "DELETE", "/api/files?path="+p, "")
	}
	// Menghapus symlink tidak boleh menghapus isi targetnya.
	e.want(200, "DELETE", "/api/files?path=kabur", "")
	if _, err := os.Stat(filepath.Join(outside, "rahasia")); err != nil {
		t.Fatal("isi target terhapus")
	}
	e.want(200, "POST", "/api/files/rename", `{"from":"a.html","to":"../../b"}`)
	if _, err := os.Stat(filepath.Join(files, "b")); err != nil {
		t.Fatal("rename keluar dari akar")
	}
}

func TestApps(t *testing.T) {
	e := setup(t, true)
	e.want(404, "POST", "/api/apps/--privileged/install", `{"port":8080}`)
	e.want(400, "POST", "/api/apps/gitea/install", `{"port":22}`)
	e.want(400, "POST", "/api/apps/gitea/install", `{"port":8080,"image":"jahat"}`)
	args, err := e.s.runArgs(catalog[0], 8096, false)
	if err != nil {
		t.Fatal(err)
	}
	j := strings.Join(args, " ")
	if !strings.Contains(j, "-p 127.0.0.1:8096:8096") || !strings.Contains(j, "no-new-privileges") || !strings.Contains(j, "/media:ro") {
		t.Fatal(j)
	}
	cfg := filepath.Join(e.s.dataDir, "apps", "jellyfin", "config")
	os.Remove(cfg)
	os.Symlink("/etc", cfg)
	if _, err := e.s.runArgs(catalog[0], 8096, false); err == nil {
		t.Fatal("symlink volume diterima")
	}
}

func TestDisks(t *testing.T) {
	e := setup(t, true)
	e.f.lsblk = `{"blockdevices":[{"path":"/dev/sda","type":"disk","fstype":null,"uuid":null,"size":10,"mountpoint":null,"children":[
	{"path":"/dev/sda1","type":"part","fstype":"ext4","uuid":"aaaa-1111","size":5,"mountpoint":"/"},
	{"path":"/dev/sda2","type":"part","fstype":"ext4","uuid":"bbbb-2222","size":5,"mountpoint":null}]}]}`
	e.want(409, "POST", "/api/disks/mount", `{"uuid":"aaaa-1111","name":"sistem"}`)
	e.want(400, "POST", "/api/disks/mount", `{"uuid":"bbbb-2222","name":"../etc"}`)
	e.want(200, "POST", "/api/disks/mount", `{"uuid":"bbbb-2222","name":"usb"}`)
	if !strings.Contains(e.f.log(), "mount -o nosuid,nodev,noexec UUID=bbbb-2222 "+e.s.mountPoint("usb")) {
		t.Fatal(e.f.log())
	}
	e.want(404, "POST", "/api/disks/unmount", `{"name":"sistem"}`)
	e.want(200, "POST", "/api/disks/unmount", `{"name":"usb"}`)
}

func TestShares(t *testing.T) {
	e := setup(t, true)
	for _, bad := range []string{`{"name":"global","folder":"media"}`, `{"name":"x","folder":".."}`,
		`{"name":"x","folder":"a\nguest ok = yes"}`, `{"name":"x]","folder":"media"}`, `{"name":"x","folder":"tidak-ada"}`} {
		e.want(400, "POST", "/api/shares", bad)
	}
	e.want(201, "POST", "/api/shares", `{"name":"film","folder":"media","readOnly":true}`)
	conf, _ := os.ReadFile(e.s.sambaConf)
	for _, want := range []string{"[film]", "read only = yes", "guest ok = no", "follow symlinks = no"} {
		if !strings.Contains(string(conf), want) {
			t.Fatalf("hilang %q:\n%s", want, conf)
		}
	}
	e.f.failCmd = "testparm"
	e.want(500, "DELETE", "/api/shares/film", "")
	var out struct{ Shares map[string]Share }
	json.Unmarshal([]byte(e.want(200, "GET", "/api/shares", "")), &out)
	if len(out.Shares) != 1 {
		t.Fatal("state berubah padahal samba gagal")
	}
}

func TestCorruptStateRefusesStart(t *testing.T) {
	d := t.TempDir()
	os.WriteFile(filepath.Join(d, "state.json"), []byte("{rusak"), 0o600)
	if _, err := openStore(d); err == nil {
		t.Fatal("state rusak diterima")
	}
}

func FuzzClean(f *testing.F) {
	for _, s := range []string{"a/b", "../..", "//x/./..", "\x00"} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, in string) {
		if p, ok := clean(in); ok && (p == ".." || strings.HasPrefix(p, "../") || strings.HasPrefix(p, "/")) {
			t.Fatalf("%q -> %q", in, p)
		}
	})
}

func TestSymlinkCannotBypassProtection(t *testing.T) {
	e := setup(t, true)
	files := filepath.Join(e.s.dataDir, "files")
	os.MkdirAll(filepath.Join(files, "drives", "usb"), 0o750)
	os.Symlink("drives", filepath.Join(files, "l"))
	e.want(403, "DELETE", "/api/files?path=l/usb", "")
	if _, err := os.Stat(filepath.Join(files, "drives", "usb")); err != nil {
		t.Fatal("titik mount terhapus")
	}
}

func TestUnmountedDriveRejectsWrites(t *testing.T) {
	e := setup(t, true)
	os.MkdirAll(e.s.mountPoint("usb"), 0o750)
	e.s.mounted = func(string) bool { return false }
	e.want(409, "PUT", "/api/files/upload?path=drives/usb/a", "x")
	e.want(409, "PUT", "/api/files/upload?path=drives/a", "x")
	e.s.mounted = func(string) bool { return true }
	e.want(201, "PUT", "/api/files/upload?path=drives/usb/a", "x")
}

func TestManySourcesDoNotLockOutAdmin(t *testing.T) {
	a := newAuth()
	for i := range 10_050 {
		a.attempt(fmt.Sprint(i))
	}
	if !a.attempt("admin-ip") {
		t.Fatal("admin terkunci")
	}
}

func TestStalledBodyIsDropped(t *testing.T) {
	e := setup(t, false)
	c, err := tls.Dial("tcp", strings.TrimPrefix(e.u, "https://"), &tls.Config{InsecureSkipVerify: true})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(30 * time.Second))
	fmt.Fprint(c, "POST /api/login HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n")
	if _, err := io.ReadAll(c); err != nil {
		t.Fatal("koneksi tidak diputus:", err)
	}
}

func TestFailedAppActionKeepsRealState(t *testing.T) {
	e := setup(t, true)
	e.f.failCmd = "docker"
	e.want(500, "POST", "/api/apps/gitea/start", "")
	if !e.s.claim("gitea", "start") {
		t.Fatal("aplikasi macet")
	}
}

func TestTrashCopySearchView(t *testing.T) {
	e := setup(t, true)
	e.want(201, "PUT", "/api/files/upload?path=a.png", "img")
	e.want(201, "PUT", "/api/files/upload?path=x.html", "<script>")
	e.want(200, "GET", "/api/files/view?path=a.png", "")
	e.want(415, "GET", "/api/files/view?path=x.html", "")
	e.want(201, "POST", "/api/files/copy", `{"from":"a.png","to":"media/b.png"}`)
	e.want(400, "POST", "/api/files/copy", `{"from":"media","to":"media/dalam"}`)
	if got := e.want(200, "GET", "/api/files/search?kind=image", ""); !strings.Contains(got, "media/b.png") {
		t.Fatal(got)
	}
	e.want(200, "POST", "/api/trash?path=a.png", "")
	items := e.s.trashItems()
	if len(items) != 1 {
		t.Fatal(items)
	}
	// Isi Recycle Bin tidak boleh dijangkau lewat API file biasa.
	e.want(400, "GET", "/api/files?path="+trashDir, "")
	e.want(400, "DELETE", "/api/files?path=media/../"+trashDir, "")
	e.want(200, "POST", "/api/trash/"+items[0].ID+"/restore", "")
	e.want(200, "GET", "/api/files/download?path=a.png", "")
	e.want(200, "POST", "/api/trash?path=a.png", "")
	e.want(404, "DELETE", "/api/trash/tidak-ada", "")
	e.want(200, "DELETE", "/api/trash", "")
	if len(e.s.trashItems()) != 0 {
		t.Fatal("tidak kosong")
	}
	e.want(403, "POST", "/api/trash?path=media", "")
}

func TestChangePasswordEndsOtherSessions(t *testing.T) {
	e := setup(t, true)
	other := e.s.auth.newSession()
	e.want(403, "POST", "/api/password", `{"old":"salah","new":"sandi-baru-yang-panjang"}`)
	e.want(200, "POST", "/api/password", `{"old":"sandi-panjang-sekali","new":"sandi-baru-yang-panjang"}`)
	if e.s.auth.valid(other) {
		t.Fatal("sesi lain masih aktif")
	}
	e.want(200, "GET", "/api/system", "")
}
