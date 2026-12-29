package main

import (
	"strings"
	"testing"
)

func TestEditCompose(t *testing.T) {
	old := `services:
  web:
    image: nginx:alpine
    ports:
      - "8088:80"
    volumes:
      - /DATA/AppData/web/conf:/etc/conf:ro
      - /DATA/Media:/media
    environment:
      TOKEN: "a$$b"
      ID: $PUID
`
	ports, volumes, envs := readConfig(old, "web")
	if len(ports) != 1 || ports[0].HostPort != "8088" || len(volumes) != 2 || envs[1].Value != "a$b" || envs[0].Value != "0" {
		t.Fatalf("%+v %+v %+v", ports, volumes, envs)
	}
	ports[0].HostPort = "9090"
	app := installedApp{Slug: "web"}
	text, webPort, _, err := editCompose(old, appConfig{Ports: ports, Volumes: volumes, Envs: envs}, app, "/DATA/AppData")
	if err != nil || *webPort != 9090 {
		t.Fatal(err, webPort)
	}
	for _, want := range []string{"9090:80", "/DATA/AppData/web/conf:/etc/conf:ro", "/DATA/Media:/media", "a$$b"} {
		if !strings.Contains(text, want) {
			t.Fatal(want, "tidak ada di\n", text)
		}
	}
	text, _, _, err = editCompose(old, appConfig{}, app, "/DATA/AppData")
	if err != nil || strings.Contains(text, "ports") || strings.Contains(text, "volumes") || strings.Contains(text, "environment") {
		t.Fatal(err, text)
	}
}
