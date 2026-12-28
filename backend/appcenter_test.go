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
	_, newClient := start(t)
	c := newClient()
	c.call("POST", "/api/auth/setup", obj{"username": "admin", "password": "rahasia-uji-1", "confirmPassword": "rahasia-uji-1"}, 201)

	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	part, _ := w.CreateFormFile("file", "toko.zip")
	part.Write(catalogZip(t))
	w.Close()
	c.send("POST", "/api/apps/catalogs/upload", w.FormDataContentType(), &body, 201)
	catalog := c.call("GET", "/api/apps/catalog?sync=0", nil, 200)
	if len(catalog["apps"].([]any)) != 1 || len(catalog["sources"].([]any)) != 2 {
		t.Fatal(catalog)
	}
	c.call("DELETE", "/api/apps/catalogs/"+defaultCatalogID, nil, 400)

	made := c.call("POST", "/api/apps/webapp", obj{"name": "Router", "targetUrl": "http://192.168.1.1"}, 201)
	c.call("POST", "/api/apps/webapp", obj{"name": "Jahat", "targetUrl": "javascript:alert(1)"}, 400)
	id := made["app"].(obj)["id"].(string)
	if len(c.call("GET", "/api/apps/installed", nil, 200)["apps"].([]any)) != 1 {
		t.Fatal("webapp tidak tercatat")
	}
	c.call("DELETE", "/api/apps/installed/"+id, nil, 200)
}
