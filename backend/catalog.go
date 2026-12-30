package main

// Katalog bawaan: CasaOS AppStore dari IceWhaleTech (Apache-2.0), sumber
// aplikasi yang juga dipakai ZimaOS. Salinan ringkasnya (berkas compose saja)
// tertanam di program, jadi daftar aplikasi langsung tampil tanpa mengunduh.
// Tombol Sync mengambil versi terbaru dari GitHub.

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"encoding/json"
	"io"
	"os"
	"path"
	"strings"
	"sync"
	"time"
)

//go:embed catalog/official.zip
var officialCatalog []byte

const (
	defaultCatalogID   = "casaos-official"
	defaultCatalogName = "CasaOS App Store"
	defaultCatalogURL  = "https://github.com/IceWhaleTech/CasaOS-AppStore/archive/refs/heads/main.zip"
	retiredCatalogID   = "casaos-linuxserver" // bawaan sampai 1.3.0
	maxCatalogBytes    = 45 << 20             // arsip yang disimpan atau diunggah
	maxDownloadBytes   = 600 << 20            // arsip unduhan sebelum diringkas (berisi gambar)
)

var officialAppCount = sync.OnceValue(func() int {
	apps, _ := parseCatalog(officialCatalog, catalogSource{ID: defaultCatalogID})
	return len(apps)
})

// catalogData mengembalikan arsip sebuah sumber dan penanda waktunya.
func (s *server) catalogData(id string) (stamp time.Time, read func() ([]byte, error), ok bool) {
	file := s.catalogFile(id)
	if info, err := os.Stat(file); err == nil {
		return info.ModTime(), func() ([]byte, error) { return os.ReadFile(file) }, true
	}
	if id == defaultCatalogID {
		return time.Unix(1, 0), func() ([]byte, error) { return officialCatalog, nil }, true
	}
	return time.Time{}, nil, false
}

// slimCatalog membuang gambar dan berkas lain dari arsip toko aplikasi.
func slimCatalog(source io.ReaderAt, size int64) ([]byte, error) {
	archive, err := zip.NewReader(source, size)
	if err != nil {
		return nil, fail(400, "Invalid CasaOS catalog ZIP.")
	}
	var buf bytes.Buffer
	out := zip.NewWriter(&buf)
	for _, entry := range archive.File {
		switch strings.ToLower(path.Base(strings.ReplaceAll(entry.Name, `\`, "/"))) {
		case "docker-compose.yml", "docker-compose.yaml", "featured-apps.json", "recommend-list.json", "license":
		default:
			continue
		}
		file, err := entry.Open()
		if err != nil {
			continue
		}
		data, err := io.ReadAll(io.LimitReader(file, 1<<20))
		file.Close()
		if err != nil {
			return nil, fail(400, "Catalog archive is damaged.")
		}
		w, err := out.Create(entry.Name)
		if err != nil {
			return nil, err
		}
		if _, err := w.Write(data); err != nil {
			return nil, err
		}
		if buf.Len() > maxCatalogBytes {
			return nil, fail(400, "Catalog exceeds 45 MB limit.")
		}
	}
	if err := out.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func appKey(name string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, strings.ToLower(name))
}

// appList membaca featured-apps.json atau recommend-list.json: appid → urutan.
func appList(archive *zip.Reader, name string) map[string]int {
	out := map[string]int{}
	for _, entry := range archive.File {
		if path.Base(entry.Name) != name {
			continue
		}
		file, err := entry.Open()
		if err != nil {
			break
		}
		var items []struct {
			AppID string `json:"appid"`
		}
		json.NewDecoder(io.LimitReader(file, 1<<20)).Decode(&items)
		file.Close()
		for i, item := range items {
			out[appKey(item.AppID)] = i + 1
		}
		break
	}
	return out
}
