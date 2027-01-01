package main

// Gambar kecil untuk File Manager dan Photos, mengikuti rasio aslinya.

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

var thumbSlots = make(chan struct{}, 2)

const thumbScale = "scale='min(360,iw)':'min(360,ih)':force_original_aspect_ratio=decrease"

func (s *server) sendThumb(w http.ResponseWriter, r *http.Request, full string) error {
	kind, ext := category(filepath.Base(full), false), strings.ToLower(filepath.Ext(full))
	if (kind != "image" && kind != "video") || ext == ".svg" {
		return fail(415, "No preview for this file.")
	}
	source := full
	// HEIC dan RAW diubah dulu menjadi JPEG.
	if c, ok := conversions[ext]; ok && (c.kind == "heif" || c.kind == "raw") {
		build := convertHEIF
		if c.kind == "raw" {
			build = convertRAW
		}
		converted, err := s.cached(full, c.kind, c.ext, build)
		if err != nil {
			return err
		}
		source = converted
	}
	out, mime, codec := ".jpg", "image/jpeg", []string{"-pix_fmt", "yuvj420p", "-q:v", "5", "-f", "mjpeg"}
	if ext == ".png" || ext == ".gif" || ext == ".webp" { // jaga transparansi
		out, mime, codec = ".png", "image/png", []string{"-c:v", "png", "-f", "image2pipe"}
	}
	thumbSlots <- struct{}{}
	defer func() { <-thumbSlots }()
	result, err := s.cached(source, "thumb", out, func(ctx context.Context, in, dst *os.File) error {
		options := append([]string{"-map", "0:v:0", "-frames:v", "1", "-vf", thumbScale}, codec...)
		if kind != "video" {
			return ffmpeg(ctx, in, dst, options...)
		}
		// Ambil gambar sedikit setelah awal; video sangat pendek memakai bingkai pertama.
		if err := ffmpeg(ctx, in, dst, append([]string{"-ss", "1"}, options...)...); err == nil {
			return nil
		}
		if _, err := in.Seek(0, 0); err != nil {
			return err
		}
		if err := dst.Truncate(0); err != nil {
			return err
		}
		if _, err := dst.Seek(0, 0); err != nil {
			return err
		}
		return ffmpeg(ctx, in, dst, options...)
	})
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "private, max-age=86400")
	return sendFile(w, r, result, mime, "inline")
}
