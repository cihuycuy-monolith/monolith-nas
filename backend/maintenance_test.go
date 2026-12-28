package main

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

func monas(t *testing.T, m updateManifest, image []byte) []byte {
	t.Helper()
	var out bytes.Buffer
	w := tar.NewWriter(&out)
	manifest, _ := json.Marshal(m)
	for _, f := range []struct {
		name string
		data []byte
	}{{"manifest.json", manifest}, {"rootfs.squashfs", image}} {
		w.WriteHeader(&tar.Header{Name: f.name, Mode: 0o644, Size: int64(len(f.data))})
		w.Write(f.data)
	}
	w.Close()
	return out.Bytes()
}

func TestUnpackUpdate(t *testing.T) {
	image := []byte("hsqs-isi-sistem")
	sum := sha256.Sum256(image)
	good := updateManifest{Product: "monolithos", Arch: "x86_64", Version: version, Size: int64(len(image)), SHA256: hex.EncodeToString(sum[:])}
	file := filepath.Join(t.TempDir(), "rootfs")
	if _, err := unpackUpdate(bytes.NewReader(monas(t, good, image)), file); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(file); !bytes.Equal(got, image) {
		t.Fatal("isi berbeda")
	}
	older, wrongSum, wrongProduct := good, good, good
	older.Version, wrongSum.SHA256, wrongProduct.Product = "1.0.0", "00", "other"
	for name, data := range map[string][]byte{"lama": monas(t, older, image), "hash": monas(t, wrongSum, image),
		"produk": monas(t, wrongProduct, image), "terpotong": monas(t, good, image)[:1030], "sampah": []byte("bukan paket")} {
		if _, err := unpackUpdate(bytes.NewReader(data), file); err == nil {
			t.Errorf("%s: seharusnya ditolak", name)
		}
	}
}

func TestWebPort(t *testing.T) {
	for _, value := range []any{"22", "70000", "abc", float64(6000)} {
		if _, err := webPort(value, 80); err == nil {
			t.Errorf("%v: seharusnya ditolak", value)
		}
	}
	if n, err := webPort(float64(8080), 80); err != nil || n != 8080 {
		t.Fatal(n, err)
	}
	if n, err := webPort(nil, 443); err != nil || n != 443 {
		t.Fatal(n, err)
	}
}

// Port yang baru saja ditinggalkan harus bisa langsung dipakai lagi.
func TestPortsReusableImmediately(t *testing.T) {
	free := func() int {
		l, err := net.Listen("tcp", ":0")
		if err != nil {
			t.Fatal(err)
		}
		defer l.Close()
		return l.Addr().(*net.TCPAddr).Port
	}
	handler := http.NotFoundHandler()
	w := &webServers{handlers: [2]http.Handler{handler, handler}}
	defer w.close()
	first, second := free(), free()
	for range 20 {
		for _, port := range []int{first, second, first} {
			if err := w.apply(port, 0); err != nil {
				t.Fatal(err)
			}
			res, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/", port))
			if err != nil {
				t.Fatal(err)
			}
			res.Body.Close()
		}
	}
}
