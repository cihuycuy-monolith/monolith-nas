package main

// Operasi berkas yang bisa lama (salin, pindah, buang, hapus permanen) berjalan
// di belakang layar. Antarmuka hanya membaca kemajuannya, sehingga tidak macet
// dan tetap bisa dipakai. Satu berkas tidak bisa diproses dua kali sekaligus.

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	jobKeep     = 10 * time.Minute // job selesai tetap terlihat selama ini
	jobParallel = 2                // dibatasi agar perangkat kecil tidak kewalahan
	jobQuick    = 700 * time.Millisecond
)

type job struct {
	ID         string
	UserID     string
	Kind       string // copy, move, delete, empty, purge
	Title      string
	total      atomic.Int64
	done       atomic.Int64
	items      int
	itemsDone  atomic.Int64
	status     string // queued, running, done, failed (dijaga jobRunner.mu)
	err        error
	finished   time.Time
	claimed    []string // jalur yang sedang dipakai job ini
	exclusive  bool     // jalur yang diklaim akan hilang (pindah atau buang)
	completion chan struct{}
}

type jobView struct {
	ID         string `json:"id"`
	Kind       string `json:"kind"`
	Title      string `json:"title"`
	Status     string `json:"status"`
	TotalBytes int64  `json:"totalBytes"`
	DoneBytes  int64  `json:"doneBytes"`
	Items      int    `json:"items"`
	ItemsDone  int    `json:"itemsDone"`
	Error      string `json:"error,omitempty"`
}

type jobRunner struct {
	mu    sync.Mutex
	list  []*job
	slots chan struct{}
	names sync.Mutex // memilih nama tujuan dan membuatnya harus satu per satu
}

func newJobRunner() *jobRunner { return &jobRunner{slots: make(chan struct{}, jobParallel)} }

// overlaps: sama, atau salah satu berada di dalam yang lain.
func overlaps(a, b string) bool { return within(a, b) || within(b, a) }

// start mendaftarkan job. Ditolak bila ada berkasnya yang sedang diproses job lain.
func (j *jobRunner) start(task *job, work func() error) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.prune()
	for _, other := range j.list {
		if other.status == "done" || other.status == "failed" {
			continue
		}
		if task.Kind == "empty" && other.Kind == "empty" && task.UserID == other.UserID {
			return fail(409, "The Trash is already being emptied.")
		}
		if !task.exclusive && !other.exclusive {
			continue
		}
		for _, a := range task.claimed {
			if slices.ContainsFunc(other.claimed, func(b string) bool { return overlaps(a, b) }) {
				return fail(409, "Some of these items are already being processed.")
			}
		}
	}
	task.ID, task.status, task.completion = newID(), "queued", make(chan struct{})
	j.list = append(j.list, task)
	go func() {
		j.slots <- struct{}{}
		defer func() { <-j.slots }()
		j.set(task, "running", nil)
		err := work()
		if err != nil {
			log.Printf("job %s %q gagal: %v", task.Kind, task.Title, err)
			j.set(task, "failed", err)
		} else {
			j.set(task, "done", nil)
		}
		close(task.completion)
	}()
	return nil
}

func (j *jobRunner) set(task *job, status string, err error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	task.status, task.err = status, err
	if status == "done" || status == "failed" {
		task.finished = time.Now()
	}
}

func (j *jobRunner) prune() {
	j.list = slices.DeleteFunc(j.list, func(t *job) bool {
		return !t.finished.IsZero() && time.Since(t.finished) > jobKeep
	})
}

func jobMessage(err error) string {
	var known httpError
	switch {
	case err == nil:
		return ""
	case errors.As(err, &known):
		return known.message
	case errors.Is(err, syscall.ENOSPC):
		return "Not enough space on the destination disk."
	case errors.Is(err, fs.ErrNotExist):
		return "An item disappeared while it was being processed."
	case errors.Is(err, syscall.EROFS):
		return "The destination is read-only."
	}
	return "The operation failed."
}

func (j *jobRunner) view(task *job) jobView {
	j.mu.Lock()
	defer j.mu.Unlock()
	return jobView{ID: task.ID, Kind: task.Kind, Title: task.Title, Status: task.status, TotalBytes: task.total.Load(),
		DoneBytes: task.done.Load(), Items: task.items, ItemsDone: int(task.itemsDone.Load()), Error: jobMessage(task.err)}
}

func (j *jobRunner) of(userID string) []jobView {
	j.mu.Lock()
	j.prune()
	mine := []*job{}
	for _, t := range j.list {
		if t.UserID == userID {
			mine = append(mine, t)
		}
	}
	j.mu.Unlock()
	out := []jobView{}
	for _, t := range mine {
		out = append(out, j.view(t))
	}
	return out
}

// answer menunggu sebentar. Operasi singkat dijawab langsung (termasuk galatnya);
// yang lama dijawab 202 dan diteruskan di belakang layar.
func (s *server) answer(w http.ResponseWriter, task *job, extra obj) error {
	select {
	case <-task.completion:
		s.jobs.mu.Lock()
		err := task.err
		s.jobs.mu.Unlock()
		if err != nil {
			return err
		}
	case <-time.After(jobQuick):
	}
	view := s.jobs.view(task)
	status := 200
	if view.Status != "done" {
		status = 202
	}
	extra["ok"], extra["job"] = true, view
	writeJSON(w, status, extra)
	return nil
}

func (s *server) jobRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/jobs", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		transfers := []smbActivity{}
		if req.user.Role == roleAdmin {
			transfers = s.smb.list()
		}
		writeJSON(w, 200, obj{"jobs": s.jobs.of(req.user.ID), "smb": transfers})
		return nil
	}))
}

// ---- menyalin dan menghapus sambil menghitung kemajuan ----

type counter struct{ n *atomic.Int64 }

func (c counter) Write(p []byte) (int, error) {
	c.n.Add(int64(len(p)))
	return len(p), nil
}

// claimName memilih nama yang belum dipakai lalu langsung membuatnya.
func (j *jobRunner) claimName(target string, isDir bool) (string, error) {
	j.names.Lock()
	defer j.names.Unlock()
	target = unique(target)
	if isDir {
		return target, os.Mkdir(target, 0o755)
	}
	f, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return "", err
	}
	return target, f.Close()
}

func copyFile(ctx context.Context, src, dst string, done *atomic.Int64) error {
	in, err := os.OpenFile(src, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer in.Close()
	info, err := in.Stat()
	if err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC|syscall.O_NOFOLLOW, info.Mode().Perm())
	if err != nil {
		return err
	}
	var copied error
	for copied == nil && ctx.Err() == nil {
		// Per potongan agar kemajuan berjalan halus.
		var n int64
		n, copied = io.CopyN(out, in, 4<<20)
		if done != nil {
			done.Add(n)
		}
	}
	if errors.Is(copied, io.EOF) {
		copied = ctx.Err()
	}
	if err := errors.Join(copied, out.Chmod(info.Mode().Perm()), out.Close()); err != nil {
		return err
	}
	return os.Chtimes(dst, time.Now(), info.ModTime())
}

// copyItem menyalin src ke nama baru di dstDir. Salinan setengah jadi dibuang.
// Saat moving, apa pun yang tidak bisa disalin membatalkan semuanya, karena
// sumbernya akan dihapus.
func (j *jobRunner) copyItem(src, target string, done *atomic.Int64, moving bool) (dst string, err error) {
	info, err := os.Lstat(src)
	if err != nil {
		return "", err
	}
	if !info.IsDir() && !info.Mode().IsRegular() {
		return "", fail(400, "Links and special files cannot be copied.")
	}
	if dst, err = j.claimName(target, info.IsDir()); err != nil {
		return "", err
	}
	ctx := context.Background()
	if info.IsDir() {
		err = filepath.WalkDir(src, func(full string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			rel, _ := filepath.Rel(src, full)
			switch {
			case d.IsDir():
				return os.MkdirAll(filepath.Join(dst, rel), 0o755)
			case d.Type()&fs.ModeSymlink != 0 && moving:
				link, err := os.Readlink(full)
				if err != nil {
					return err
				}
				return os.Symlink(link, filepath.Join(dst, rel))
			case !d.Type().IsRegular():
				if moving {
					return fail(400, d.Name()+" is a special file and cannot be moved to another disk.")
				}
				return nil // symlink dan berkas khusus tidak disalin
			}
			return copyFile(ctx, full, filepath.Join(dst, rel), done)
		})
	} else {
		err = copyFile(ctx, src, dst, done)
	}
	if err != nil {
		os.RemoveAll(dst)
		return "", err
	}
	return dst, nil
}

// moveItem: ganti nama bila satu disk (seketika), kalau tidak salin lalu hapus.
func (j *jobRunner) moveItem(src, target string, size int64, done *atomic.Int64) error {
	j.names.Lock()
	err := os.Rename(src, unique(target))
	j.names.Unlock()
	if err == nil {
		done.Add(size)
		return nil
	}
	if !errors.Is(err, syscall.EXDEV) {
		return err
	}
	if _, err := j.copyItem(src, target, done, true); err != nil {
		return err
	}
	return os.RemoveAll(src)
}

// removeCounting menghapus pohon folder sambil menambah byte yang sudah hilang.
func removeCounting(root string, done *atomic.Int64) error {
	filepath.WalkDir(root, func(full string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			if info, err := d.Info(); err == nil && os.Remove(full) == nil {
				done.Add(info.Size())
			}
		}
		return nil
	})
	return os.RemoveAll(root)
}
