package main

// Konversi media: format foto dan musik yang tidak dikenal peramban diubah di
// server (hasilnya disimpan sebagai tembolok), dan subtitle disajikan sebagai
// WebVTT. ffmpeg berjalan sebagai "nobody" dan hanya menerima berkas yang sudah
// dibuka oleh monolithd.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image/jpeg"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

const mediaCacheLimit = 2 << 30

type conversion struct {
	kind, ext, mime string
}

var (
	toJPEG = conversion{"image", ".jpg", "image/jpeg"}
	toHEIF = conversion{"heif", ".jpg", "image/jpeg"}
	toRAW  = conversion{"raw", ".jpg", "image/jpeg"}
	toM4A  = conversion{"aac", ".m4a", "audio/mp4"}
	toFLAC = conversion{"flac", ".flac", "audio/flac"}
)

// conversions berisi format yang harus diubah sebelum bisa ditampilkan.
var conversions = map[string]conversion{}

func init() {
	add := func(c conversion, mime string, exts ...string) {
		for _, ext := range exts {
			conversions[ext] = c
			mimeTypes[ext] = mime
		}
	}
	add(toJPEG, "image/tiff", ".tif", ".tiff")
	add(toJPEG, "image/x-portable-anymap", ".ppm", ".pgm", ".pbm", ".pnm", ".pam")
	add(toJPEG, "image/x-other", ".tga", ".psd", ".qoi", ".pcx", ".xbm", ".xpm", ".sgi", ".dpx", ".dds", ".exr", ".hdr")
	add(toJPEG, "image/jp2", ".jp2", ".j2k")
	add(toHEIF, "image/heic", ".heic", ".heif", ".hif")
	add(toRAW, "image/x-raw", ".cr2", ".cr3", ".nef", ".nrw", ".arw", ".dng", ".orf", ".rw2", ".raf", ".pef", ".srw")
	add(toM4A, "audio/x-other", ".wma", ".amr", ".ac3", ".eac3", ".dts", ".mpc", ".spx", ".ra", ".mp2")
	add(toFLAC, "audio/x-lossless", ".aif", ".aiff", ".aifc", ".ape", ".wv", ".caf", ".tta", ".au", ".dsf", ".dff")
	add(toM4A, "audio/x-matroska", ".mka")
}

var media = struct {
	mu    sync.Mutex
	locks map[string]*sync.Mutex
	slots chan struct{} // konversi berat dibatasi agar NAS tetap tanggap
}{locks: map[string]*sync.Mutex{}, slots: make(chan struct{}, 2)}

// cached menjalankan build satu kali untuk setiap versi berkas sumber.
func (s *server) cached(source, variant, ext string, build func(ctx context.Context, in, out *os.File) error) (string, error) {
	in, err := os.OpenFile(source, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", err
	}
	defer in.Close()
	info, err := in.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", fail(400, "Not a file.")
	}
	sum := sha256.Sum256([]byte(source + "\x00" + variant + "\x00" + strconv.FormatInt(info.Size(), 10) + "\x00" + strconv.FormatInt(info.ModTime().UnixNano(), 10)))
	dir := filepath.Join(s.state, "media-cache")
	target := filepath.Join(dir, hex.EncodeToString(sum[:16])+ext)

	media.mu.Lock()
	lock := media.locks[target]
	if lock == nil {
		lock = &sync.Mutex{}
		media.locks[target] = lock
	}
	media.mu.Unlock()
	lock.Lock()
	defer lock.Unlock()
	if _, err := os.Stat(target); err == nil {
		now := time.Now()
		os.Chtimes(target, now, now)
		return target, nil
	}
	if !strings.HasPrefix(variant, "thumb") {
		media.slots <- struct{}{}
		defer func() { <-media.slots }()
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	out, err := os.CreateTemp(dir, "part-*"+ext)
	if err != nil {
		return "", err
	}
	defer os.Remove(out.Name())
	defer out.Close()
	// Tidak dibatalkan bila peramban berhenti menunggu: hasilnya dipakai lagi.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	if err := build(ctx, in, out); err != nil {
		log.Printf("konversi media %s: %v", filepath.Base(source), err)
		return "", fail(415, "This file could not be converted for viewing. Download it to open it on your computer.")
	}
	if err := os.Rename(out.Name(), target); err != nil {
		return "", err
	}
	pruneCache(dir, mediaCacheLimit)
	return target, nil
}

// pruneCache menghapus hasil yang paling lama tidak dipakai.
func pruneCache(dir string, limit int64) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	var files []fs.FileInfo
	var total int64
	for _, e := range entries {
		if info, err := e.Info(); err == nil && !strings.HasPrefix(e.Name(), "part-") {
			files = append(files, info)
			total += info.Size()
		}
	}
	slices.SortFunc(files, func(a, b fs.FileInfo) int { return a.ModTime().Compare(b.ModTime()) })
	for i := 0; total > limit && i < len(files)-1; i++ {
		if os.Remove(filepath.Join(dir, files[i].Name())) == nil {
			total -= files[i].Size()
		}
	}
}

// unprivileged membuat perintah berjalan sebagai pengguna "nobody".
func unprivileged(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = []string{"PATH=/usr/bin:/bin:/usr/local/bin", "HOME=/nonexistent"}
	cmd.Dir = "/"
	if os.Geteuid() == 0 {
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 65534, Gid: 65534}}
	}
	return cmd
}

// ffmpegInput: berkas sumber dibaca lewat fd 3; protokol lain dimatikan agar isi
// berkas (mis. daftar putar) tidak bisa membuka berkas atau alamat lain.
var ffmpegInput = []string{"-nostdin", "-v", "error", "-protocol_whitelist", "fd,pipe", "-max_pixels", maxPixels, "-fd", "3", "-i", "fd:"}

func ffmpeg(ctx context.Context, in, out *os.File, options ...string) error {
	args := append(slices.Clone(ffmpegInput), options...)
	args = append(args, "-y", "-fd", "4", "fd:")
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

func commandError(err error, output string) error {
	if len(output) > 400 {
		output = output[len(output)-400:]
	}
	return fail(500, err.Error()+": "+strings.TrimSpace(output))
}

func convertImage(ctx context.Context, in, out *os.File) error {
	return ffmpeg(ctx, in, out, "-frames:v", "1", "-vf", "scale='min(4096,iw)':'min(4096,ih)':force_original_aspect_ratio=decrease",
		"-pix_fmt", "yuvj420p", "-q:v", "3", "-f", "mjpeg")
}

func convertAAC(ctx context.Context, in, out *os.File) error {
	return ffmpeg(ctx, in, out, "-map", "0:a:0", "-ac", "2", "-c:a", "aac", "-b:a", "256k", "-f", "ipod")
}

func convertFLAC(ctx context.Context, in, out *os.File) error {
	// DSD disimpan pada laju cuplik yang lazim diputar peramban.
	return ffmpeg(ctx, in, out, "-map", "0:a:0", "-af", "aformat=sample_rates=44100|48000|88200|96000", "-c:a", "flac", "-f", "flac")
}

// convertHEIF memakai libheif (foto iPhone), yang hanya menerima nama berkas.
func convertHEIF(ctx context.Context, in, out *os.File) error {
	dir, err := os.MkdirTemp("", "heif-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	source, err := os.Create(filepath.Join(dir, "in.heic"))
	if err != nil {
		return err
	}
	_, err = io.Copy(source, io.LimitReader(in, 200<<20))
	source.Close()
	if err != nil {
		return err
	}
	if os.Geteuid() == 0 {
		for _, name := range []string{dir, source.Name()} {
			if err := os.Chown(name, 65534, 65534); err != nil {
				return err
			}
		}
	}
	cmd := unprivileged(ctx, "heif-dec", "-q", "90", source.Name(), filepath.Join(dir, "out.jpg"))
	var output bytes.Buffer
	cmd.Stdout, cmd.Stderr = &output, &output
	if err := expendable(cmd); err != nil {
		return commandError(err, output.String())
	}
	// Berkas berisi beberapa gambar menghasilkan out-1.jpg, out-2.jpg, ...
	results, _ := filepath.Glob(filepath.Join(dir, "out*.jpg"))
	if len(results) == 0 {
		return io.ErrUnexpectedEOF
	}
	result, err := os.OpenFile(results[0], os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer result.Close()
	_, err = io.Copy(out, result)
	return err
}

// jpegEnd mengembalikan panjang gambar JPEG yang dimulai di data[0], atau 0.
func jpegEnd(data []byte) int {
	i := 2
	for i+4 <= len(data) {
		if data[i] != 0xFF {
			return 0
		}
		marker := data[i+1]
		if marker == 0xFF {
			i++
			continue
		}
		if marker == 0xD9 {
			return i + 2
		}
		if marker >= 0xD0 && marker <= 0xD8 || marker == 0x01 {
			i += 2
			continue
		}
		i += 2 + int(data[i+2])<<8 + int(data[i+3])
		if marker == 0xDA { // lewati data gambar sampai penanda berikutnya
			for i+1 < len(data) && !(data[i] == 0xFF && data[i+1] != 0 && (data[i+1] < 0xD0 || data[i+1] > 0xD7)) {
				i++
			}
		}
	}
	return 0
}

// extractPreview mengambil JPEG terbesar yang disimpan kamera di dalam berkas RAW.
func extractPreview(data []byte) []byte {
	var best []byte
	area := 0
	for from, tries := 0, 0; tries < 2000; tries++ {
		at := bytes.Index(data[from:], []byte{0xFF, 0xD8, 0xFF})
		if at < 0 {
			break
		}
		start := from + at
		from = start + 2
		config, err := jpeg.DecodeConfig(bytes.NewReader(data[start:]))
		if err != nil || config.Width*config.Height <= area {
			continue
		}
		if n := jpegEnd(data[start:]); n > 0 {
			best, area = data[start:start+n], config.Width*config.Height
		}
	}
	return best
}

func convertRAW(ctx context.Context, in, out *os.File) error {
	data, err := io.ReadAll(io.LimitReader(in, 256<<20))
	if err != nil {
		return err
	}
	preview := extractPreview(data)
	if preview == nil {
		return io.ErrUnexpectedEOF
	}
	_, err = out.Write(preview)
	return err
}

// sendMedia menyajikan versi yang bisa dibuka peramban.
func (s *server) sendMedia(w http.ResponseWriter, r *http.Request, full string, c conversion) error {
	build := map[string]func(context.Context, *os.File, *os.File) error{
		"image": convertImage, "heif": convertHEIF, "raw": convertRAW, "aac": convertAAC, "flac": convertFLAC,
	}[c.kind]
	result, err := s.cached(full, c.kind, c.ext, build)
	if err != nil {
		return err
	}
	return sendFile(w, r, result, c.mime, "inline")
}

// --- Subtitle ---

type subtitleTrack struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Lang  string `json:"lang"`
}

var sidecarExts = []string{".srt", ".vtt", ".ass", ".ssa"}
var textSubtitles = []string{"subrip", "ass", "ssa", "mov_text", "webvtt", "text"}
var langRe = regexp.MustCompile(`^[a-zA-Z]{2,3}(-[a-zA-Z]{2,4})?$`)

// sidecars mencari subtitle di folder yang sama: film.srt, film.id.srt, ...
func sidecars(video string) []subtitleTrack {
	tracks := []subtitleTrack{}
	entries, err := os.ReadDir(filepath.Dir(video))
	if err != nil {
		return tracks
	}
	stem := strings.ToLower(strings.TrimSuffix(filepath.Base(video), filepath.Ext(video)))
	for _, e := range entries {
		name := e.Name()
		ext := strings.ToLower(filepath.Ext(name))
		base := strings.ToLower(name[:len(name)-len(ext)])
		if !e.Type().IsRegular() || !slices.Contains(sidecarExts, ext) || (base != stem && !strings.HasPrefix(base, stem+".")) {
			continue
		}
		suffix := strings.TrimPrefix(strings.TrimPrefix(base, stem), ".")
		track := subtitleTrack{ID: "file:" + name, Label: strings.ToUpper(ext[1:])}
		if suffix != "" {
			track.Label = suffix + " · " + track.Label
			if langRe.MatchString(suffix) {
				track.Lang = suffix
			}
		}
		tracks = append(tracks, track)
	}
	return tracks
}

func embedded(ctx context.Context, video string) []subtitleTrack {
	tracks := []subtitleTrack{}
	in, err := os.OpenFile(video, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return tracks
	}
	defer in.Close()
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	cmd := unprivileged(ctx, "ffprobe", "-v", "error", "-protocol_whitelist", "fd,pipe", "-select_streams", "s",
		"-show_entries", "stream=codec_name:stream_tags=language,title", "-of", "json", "-fd", "3", "-i", "fd:")
	cmd.ExtraFiles = []*os.File{in}
	var buffer bytes.Buffer
	cmd.Stdout = &buffer
	err = expendable(cmd)
	output := buffer.Bytes()
	if err != nil {
		return tracks
	}
	return parseStreams(output)
}

func parseStreams(output []byte) []subtitleTrack {
	tracks := []subtitleTrack{}
	var probe struct {
		Streams []struct {
			Codec string `json:"codec_name"`
			Tags  struct{ Language, Title string }
		}
	}
	if json.Unmarshal(output, &probe) != nil {
		return tracks
	}
	for n, stream := range probe.Streams {
		// Subtitle berupa gambar (PGS, VobSub) tidak bisa dijadikan teks.
		if !slices.Contains(textSubtitles, stream.Codec) {
			continue
		}
		lang := stream.Tags.Language
		if lang == "und" {
			lang = ""
		}
		label := stream.Tags.Title
		if label == "" {
			label = lang
		}
		if label == "" {
			label = "Track " + strconv.Itoa(n+1)
		}
		tracks = append(tracks, subtitleTrack{ID: "stream:" + strconv.Itoa(n), Label: label, Lang: lang})
	}
	return tracks
}

// decodeText mengubah subtitle lama (UTF-16 atau Windows-1252) menjadi UTF-8.
func decodeText(data []byte) string {
	if len(data) >= 2 && (data[0] == 0xFF && data[1] == 0xFE || data[0] == 0xFE && data[1] == 0xFF) {
		low, high := 0, 1
		if data[0] == 0xFE {
			low, high = 1, 0
		}
		units := []uint16{}
		for i := 2; i+1 < len(data); i += 2 {
			units = append(units, uint16(data[i+low])|uint16(data[i+high])<<8)
		}
		return string(utf16.Decode(units))
	}
	data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	if utf8.Valid(data) {
		return string(data)
	}
	special := []rune("€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ")
	out := make([]rune, len(data))
	for i, b := range data {
		if out[i] = rune(b); b >= 0x80 && b <= 0x9F {
			out[i] = special[b-0x80]
		}
	}
	return string(out)
}

var srtTime = regexp.MustCompile(`(\d{1,2}:\d{2}:\d{2}),(\d{1,3})`)
var assOverride = regexp.MustCompile(`\{\\[^}]*\}`)

func srtToVTT(text string) string {
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		if strings.Contains(line, "-->") {
			lines[i] = srtTime.ReplaceAllString(line, "$1.$2")
		} else {
			lines[i] = assOverride.ReplaceAllString(line, "")
		}
	}
	return "WEBVTT\n\n" + strings.Join(lines, "\n")
}

func (s *server) mediaRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/files/subtitles", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		video, _, err := s.requestedFile(req.user, r)
		if err != nil {
			return err
		}
		writeJSON(w, 200, obj{"tracks": append(sidecars(video), embedded(r.Context(), video)...)})
		return nil
	}))

	mux.HandleFunc("GET /api/files/subtitle", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		video, base, err := s.requestedFile(req.user, r)
		if err != nil {
			return err
		}
		id := r.URL.Query().Get("track")
		var text string
		if name, ok := strings.CutPrefix(id, "file:"); ok {
			if !slices.ContainsFunc(sidecars(video), func(t subtitleTrack) bool { return t.ID == id }) {
				return fail(404, "Subtitle not found.")
			}
			rel, err := filepath.Rel(base, filepath.Join(filepath.Dir(video), name))
			if err != nil {
				return err
			}
			full, err := s.resolve(base, filepath.ToSlash(rel))
			if err != nil {
				return err
			}
			if ext := strings.ToLower(filepath.Ext(full)); ext == ".ass" || ext == ".ssa" {
				if text, err = s.extractSubtitle(full, 0); err != nil {
					return err
				}
			} else {
				file, err := os.OpenFile(full, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
				if err != nil {
					return err
				}
				defer file.Close()
				data, err := io.ReadAll(io.LimitReader(file, 8<<20))
				if err != nil {
					return err
				}
				text = decodeText(data)
				if !strings.HasPrefix(text, "WEBVTT") {
					text = srtToVTT(text)
				}
			}
		} else {
			n, err := strconv.Atoi(strings.TrimPrefix(id, "stream:"))
			if err != nil || n < 0 || n > 200 {
				return fail(400, "Invalid subtitle track.")
			}
			if text, err = s.extractSubtitle(video, n); err != nil {
				return err
			}
		}
		w.Header().Set("Content-Type", "text/vtt; charset=utf-8")
		w.Header().Set("Cache-Control", "private, no-cache")
		io.WriteString(w, text)
		return nil
	}))
}

func (s *server) extractSubtitle(source string, n int) (string, error) {
	result, err := s.cached(source, "sub"+strconv.Itoa(n), ".vtt", func(ctx context.Context, in, out *os.File) error {
		return ffmpeg(ctx, in, out, "-map", "0:s:"+strconv.Itoa(n), "-f", "webvtt")
	})
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(result)
	return string(data), err
}

// maxPixels membatasi gambar raksasa yang kecil di disk tetapi menghabiskan memori.
const maxPixels = "80000000"

// expendable membuat proses anak lebih dulu dikorbankan saat memori habis;
// tanpa ini ia mewarisi perlindungan milik layanan web.
func expendable(cmd *exec.Cmd) error {
	if err := cmd.Start(); err != nil {
		return err
	}
	os.WriteFile("/proc/"+strconv.Itoa(cmd.Process.Pid)+"/oom_score_adj", []byte("600"), 0o644)
	return cmd.Wait()
}
