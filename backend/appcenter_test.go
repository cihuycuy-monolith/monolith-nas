package main

import (
	"archive/zip"
	"bytes"
	"mime/multipart"
	"strings"
	"testing"
)

const sampleCompose = `name: web
services:
  web:
    image: local/monolith-test:1
    environment:
      PUID: $PUID
      GREETING: halo
    ports:
      - target: 8000
        published: "${WEBUI_PORT:-18099}"
    volumes:
      - type: bind
        source: /DATA/AppData/$AppID/config
        target: /config
      - /DATA/Media:/media:ro
x-casaos:
  main: web
  title: { en_us: Contoh Web }
  category: Uji
  port_map: "18099"
`

func catalogZip(t *testing.T) []byte {
	var buf bytes.Buffer
	z := zip.NewWriter(&buf)
	f, err := z.Create("Apps/web/docker-compose.yml")
	if err != nil {
		t.Fatal(err)
	}
	f.Write([]byte(sampleCompose))
	z.Close()
	return buf.Bytes()
}

func TestCatalogAndCompose(t *testing.T) {
	apps, err := parseCatalog(catalogZip(t), catalogSource{ID: "s", Name: "S"})
	if err != nil || len(apps) != 1 {
		t.Fatal(err, len(apps))
	}
	a := apps[0]
	if a.Name != "Contoh Web" || *a.WebPort != 18099 || a.DefaultPorts[0].HostPort != "18099" || a.DefaultVolumes[0].HostPath != "/DATA/AppData/web/config" {
		t.Fatalf("%+v", a)
	}
	text, port, host, err := buildCompose(installInput{RawComposeYaml: a.RawCompose, Envs: []envSpec{{Key: "PASS", Value: "a$b"}}}, "web", "/srv/AppData")
	if err != nil || *port != 18099 || host != nil {
		t.Fatal(err, port, host)
	}
	for _, want := range []string{"/srv/AppData/web/config:/config", "/DATA/Media:/media:ro", "18099:8000", "a$$b", "restart: unless-stopped"} {
		if !strings.Contains(text, want) {
			t.Errorf("tidak ada %q dalam:\n%s", want, text)
		}
	}
	if _, _, _, err := buildCompose(installInput{RawComposeYaml: a.RawCompose, Volumes: []volumeSpec{{HostPath: "/DATA/../etc", ContainerPath: "/x"}}}, "web", "/srv"); err == nil {
		t.Error("traversal lolos")
	}
}

func TestAppCenterAPI(t *testing.T) {
	s, newClient := start(t)
	c := newClient()
	c.call("POST", "/api/auth/setup", obj{"username": "admin", "password": "rahasia-uji-1", "confirmPassword": "rahasia-uji-1"}, 201)

	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	part, _ := w.CreateFormFile("file", "toko.zip")
	part.Write(catalogZip(t))
	w.Close()
	c.send("POST", "/api/apps/catalogs/upload", w.FormDataContentType(), &body, 201)
	catalog := c.call("GET", "/api/apps/catalog?sync=0", nil, 200)
	uploaded := false
	for _, a := range catalog["apps"].([]any) {
		uploaded = uploaded || a.(map[string]any)["slug"] == "web"
	}
	if !uploaded || len(catalog["sources"].([]any)) != 2 {
		t.Fatal(catalog)
	}
	c.call("DELETE", "/api/apps/catalogs/"+defaultCatalogID, nil, 400)

	// Aplikasi web kustom dari versi lama tetap terdaftar, bisa dibuka, dan bisa
	// dihapus, walaupun yang baru tidak bisa dibuat lagi.
	if err := s.saveApp(installedApp{ID: "webapp:router", AppType: "webapp", Slug: "router", Name: "Router",
		TargetURL: "http://192.168.1.1", WebPath: "/", Status: "running"}); err != nil {
		t.Fatal(err)
	}
	apps := c.call("GET", "/api/apps/installed", nil, 200)["apps"].([]any)
	if len(apps) != 1 || apps[0].(obj)["targetUrl"] != "http://192.168.1.1" {
		t.Fatal("webapp lama tidak tercatat", apps)
	}
	c.call("DELETE", "/api/apps/installed/webapp:router", nil, 200)
	if left := c.call("GET", "/api/apps/installed", nil, 200)["apps"].([]any); len(left) != 0 {
		t.Fatal("webapp lama tidak terhapus", left)
	}
}

func TestOfficialCatalog(t *testing.T) {
	apps, err := parseCatalog(officialCatalog, catalogSource{ID: "o", Name: "O"})
	if err != nil || len(apps) < 150 {
		t.Fatal(err, len(apps))
	}
	featured, screenshots := 0, 0
	for _, a := range apps {
		if a.Featured > 0 {
			featured++
		}
		screenshots += len(a.Screenshots)
		// Setiap aplikasi bawaan harus bisa dirakit menjadi compose.
		if _, _, _, err := buildCompose(installInput{RawComposeYaml: a.RawCompose, WebPort: a.WebPort}, a.Slug, "/DATA/AppData"); err != nil {
			t.Error(a.Slug, err)
		}
	}
	if featured < 10 || screenshots < 100 {
		t.Fatal(featured, screenshots)
	}
	slim, err := slimCatalog(bytes.NewReader(officialCatalog), int64(len(officialCatalog)))
	if err != nil {
		t.Fatal(err)
	}
	if again, _ := parseCatalog(slim, catalogSource{ID: "o"}); len(again) != len(apps) {
		t.Fatal("ringkasan arsip kehilangan aplikasi", len(again), len(apps))
	}
}

func TestMissingDevicesAreDropped(t *testing.T) {
	old := pathExists
	pathExists = func(p string) bool { return p == "/dev/dri" }
	defer func() { pathExists = old }()
	raw := "services:\n  a:\n    image: x\n    devices:\n      - /dev/dri:/dev/dri\n      - /dev/vchiq:/dev/vchiq\n    volumes:\n      - /opt/vc/lib:/opt/vc/lib\n"
	text, _, _, err := buildCompose(installInput{RawComposeYaml: raw}, "a", "/DATA/AppData")
	if err != nil || !strings.Contains(text, "/dev/dri") || strings.Contains(text, "vchiq") || strings.Contains(text, "/opt/vc") {
		t.Fatal(err, text)
	}
}
