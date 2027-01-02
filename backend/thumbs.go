package main

// Gambar kecil untuk File Manager dan Photos, mengikuti rasio aslinya.

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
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
	result, err := s.cached(source, "thumb2", out, func(ctx context.Context, in, dst *os.File) error {
		options := append([]string{"-map", "0:v:0", "-frames:v", "1", "-vf", thumbScale}, codec...)
		if kind != "video" {
			return ffmpeg(ctx, in, dst, options...)
		}
		// Ambil gambar di tengah durasi: banyak video punya pembuka yang sama.
		if middle := duration(ctx, in) / 2; middle > 0 {
			if err := ffmpegAt(ctx, in, dst, middle, options...); err == nil {
				return nil
			}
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

// duration mengembalikan panjang video dalam detik, atau 0 bila tidak diketahui.
func duration(ctx context.Context, in *os.File) float64 {
	if _, err := in.Seek(0, 0); err != nil {
		return 0
	}
	defer in.Seek(0, 0)
	cmd := unprivileged(ctx, "ffprobe", "-v", "error", "-protocol_whitelist", "fd,pipe", "-fd", "3",
		"-show_entries", "format=duration", "-of", "default=nw=1:nk=1", "fd:")
	cmd.ExtraFiles = []*os.File{in}
	var buffer bytes.Buffer
	cmd.Stdout = &buffer
	err := expendable(cmd)
	output := buffer.Bytes()
	if err != nil {
		return 0
	}
	seconds, err := strconv.ParseFloat(strings.TrimSpace(string(output)), 64)
	if err != nil || seconds < 0 || seconds > 1e7 {
		return 0
	}
	return seconds
}

// ffmpegAt melompat dulu ke detik tertentu (cepat, tanpa mendekode dari awal).
func ffmpegAt(ctx context.Context, in, out *os.File, seconds float64, options ...string) error {
	if _, err := in.Seek(0, 0); err != nil {
		return err
	}
	args := []string{"-nostdin", "-v", "error", "-protocol_whitelist", "fd,pipe", "-max_pixels", maxPixels, "-ss", strconv.FormatFloat(seconds, 'f', 2, 64), "-fd", "3", "-i", "fd:"}
	args = append(append(args, options...), "-y", "-fd", "4", "fd:")
	cmd := unprivileged(ctx, "ffmpeg", args...)
	cmd.ExtraFiles = []*os.File{in, out}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := expendable(cmd); err != nil {
		return commandError(err, stderr.String())
	}
	if info, err := out.Stat(); err != nil || info.Size() == 0 {
		return commandError(io.ErrUnexpectedEOF, stderr.String())
	}
	return nil
}
