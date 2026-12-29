package main

import (
	"strings"
	"testing"
)

func TestMoveBusyPorts(t *testing.T) {
	old := hostPortFree
	defer func() { hostPortFree = old }()
	hostPortFree = func(port int, _ string) bool { return port != 8000 }
	s, err := newServer(t.TempDir(), t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	text := "services:\n  a:\n    image: x\n    ports:\n      - \"80:80\"\n      - \"443:443\"\n      - \"9000:9000\"\n  b:\n    image: y\n    ports:\n      - \"127.0.0.1:80:8080\"\n"
	out, moved, err := s.moveBusyPorts(text, "uji", nil)
	if err != nil {
		t.Fatal(err)
	}
	// 8000 sedang dipakai program lain, jadi 80 pindah ke 8001.
	for _, want := range []string{"8001:80", "8002:443", "9000:9000", "127.0.0.1:8003:8080"} {
		if !strings.Contains(out, want) {
			t.Fatalf("tidak ada %s:\n%s", want, out)
		}
	}
	if len(moved) == 0 {
		t.Fatal("tidak ada port yang tercatat pindah")
	}
	if _, _, err := s.moveBusyPorts(text, "uji", []int{80}); err == nil {
		t.Fatal("network_mode host di port 80 harus ditolak")
	}
}
