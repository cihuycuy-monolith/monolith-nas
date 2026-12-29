package main

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestSubtitleText(t *testing.T) {
	got := srtToVTT("1\r\n00:00:01,500 --> 00:00:02,000\r\n{\\an8}Halo, dunia\r\n")
	if got != "WEBVTT\n\n1\n00:00:01.500 --> 00:00:02.000\nHalo, dunia\n" {
		t.Fatalf("%q", got)
	}
	if decodeText([]byte{0x93, 'a', 0x94, 0xE9}) != "“a”é" || decodeText([]byte{0xFF, 0xFE, 'h', 0, 'i', 0}) != "hi" {
		t.Fatal("pengodean salah")
	}
	dir := t.TempDir()
	for _, name := range []string{"Film.mkv", "Film.srt", "film.id.vtt", "Film 2.srt", "Film.txt"} {
		os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o644)
	}
	tracks := sidecars(filepath.Join(dir, "Film.mkv"))
	if len(tracks) != 2 || tracks[1].Lang != "id" && tracks[0].Lang != "id" {
		t.Fatalf("%+v", tracks)
	}
}

func TestExtractPreview(t *testing.T) {
	encode := func(size int) []byte {
		var b bytes.Buffer
		jpeg.Encode(&b, image.NewGray(image.Rect(0, 0, size, size)), nil)
		return b.Bytes()
	}
	small, large := encode(16), encode(64)
	raw := bytes.Join([][]byte{[]byte("II*\x00header"), small, []byte("data"), large, []byte("tail")}, nil)
	if got := extractPreview(raw); !bytes.Equal(got, large) {
		t.Fatal(len(got), len(large))
	}
}

// Uji nyata bila ffmpeg tersedia (di mesin pengembang atau CI).
func TestConversions(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("tanpa ffmpeg")
	}
	s, err := newServer(t.TempDir(), t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	make := func(name string, args ...string) string {
		path := filepath.Join(dir, name)
		if out, err := exec.Command("ffmpeg", append(append([]string{"-v", "error"}, args...), path)...).CombinedOutput(); err != nil {
			t.Skip("ffmpeg lokal tidak bisa membuat contoh: ", string(out))
		}
		return path
	}
	sound := []string{"-f", "lavfi", "-i", "sine=duration=1"}
	picture := []string{"-f", "lavfi", "-i", "testsrc=size=64x48", "-frames:v", "1"}
	for path, build := range map[string]func(context.Context, *os.File, *os.File) error{
		make("a.tiff", picture...): convertImage,
		make("a.ac3", sound...):    convertAAC,
		make("a.aiff", sound...):   convertFLAC,
	} {
		c := conversions[filepath.Ext(path)]
		result, err := s.cached(path, c.kind, c.ext, build)
		if err != nil {
			t.Fatal(path, err)
		}
		if info, err := os.Stat(result); err != nil || info.Size() < 100 {
			t.Fatal(path, "hasil kosong")
		}
	}
	os.WriteFile(filepath.Join(dir, "s.srt"), []byte("1\n00:00:00,100 --> 00:00:00,900\nHalo subtitle\n"), 0o644)
	video := make("v.mkv", "-f", "lavfi", "-i", "testsrc=size=64x48:duration=1", "-i", filepath.Join(dir, "s.srt"), "-c:v", "mpeg4", "-c:s", "srt", "-metadata:s:s:0", "language=ind")
	tracks := embedded(context.Background(), video)
	if len(tracks) != 1 || tracks[0].Lang != "ind" {
		t.Fatalf("%+v", tracks)
	}
	text, err := s.extractSubtitle(video, 0)
	if err != nil || !strings.Contains(text, "Halo subtitle") {
		t.Fatal(err, text)
	}
}
