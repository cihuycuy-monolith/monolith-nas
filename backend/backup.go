// Backup inkremental: menyalin berkas baru dan berubah. Berkas yang dihapus di
// sumber tetap ada di tujuan.
package main

import (
	"context"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// diskMount adalah tempat disk tambahan dipasang (lihat disks.go).
// /run ada di memori, jadi titik pasang tidak menulis ke sistem hanya-baca.
var diskMount = "/run/media"

type backupTask struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Source    string  `json:"sourcePath"` // jalur virtual: /home/... atau /run/media/...
	Dest      string  `json:"destPath"`
	Schedule  string  `json:"schedule"`
	Enabled   bool    `json:"enabled"`
	LastRun   *string `json:"lastRunAt"`
	Status    string  `json:"lastStatus"`
	Message   string  `json:"lastMessage"`
	LastBytes int64   `json:"lastBytesTransferred"`
	LastMS    int64   `json:"lastDurationMs"`
	CreatedAt string  `json:"createdAt"`
	UpdatedAt string  `json:"updatedAt"`
}

type backupProgress struct {
	Running   bool    `json:"running"`
	Percent   int     `json:"percent"`
	Speed     string  `json:"speed"`
	Bytes     int64   `json:"bytesTransferred"`
	Files     int     `json:"filesTransferred"`
	Message   string  `json:"currentMessage"`
	StartedAt *string `json:"startedAt"`
}

type backups struct {
	mu   sync.Mutex
	live map[string]*backupProgress
}

// backupPath menerjemahkan jalur virtual menjadi akar yang diizinkan dan sisanya.
func (s *server) backupPath(virtual string) (root, rel string, err error) {
	virtual = strings.TrimSpace(virtual)
	bad := fail(400, "Choose a folder inside Home or a connected disk.")
	if virtual == "" || strings.ContainsRune(virtual, 0) || slices.Contains(strings.Split(virtual, "/"), "..") {
		return "", "", bad
	}
	virtual = path.Clean(virtual)
	switch {
	case virtual == "/home" || strings.HasPrefix(virtual, "/home/"):
		root, rel = s.data, strings.TrimPrefix(strings.TrimPrefix(virtual, "/home"), "/")
	case strings.HasPrefix(virtual, diskMount+"/"):
		name, rest, _ := strings.Cut(strings.TrimPrefix(virtual, diskMount+"/"), "/")
		root, rel = filepath.Join(diskMount, name), rest
		// Folder kosong tanpa disk berada di memori; jangan sampai backup ditulis ke sana.
		if !s.connected(root) {
			return "", "", fail(400, "That disk is not connected.")
		}
	default:
		return "", "", bad
	}
	full, err := s.resolve(root, rel)
	if err != nil {
		return "", "", err
	}
	if info, err := os.Stat(full); err != nil || !info.IsDir() {
		return "", "", fail(400, "Folder not found: "+virtual)
	}
	return root, rel, nil
}

func (s *server) checkPair(source, dest string) error {
	realDir := func(virtual string) (string, error) {
		root, rel, err := s.backupPath(virtual)
		if err != nil {
			return "", err
		}
		return filepath.EvalSymlinks(filepath.Join(root, rel))
	}
	a, err := realDir(source)
	if err != nil {
		return err
	}
	b, err := realDir(dest)
	if err != nil {
		return err
	}
	if within(a, b) || within(b, a) {
		return fail(400, "Source and destination cannot be the same folder or contain each other.")
	}
	return nil
}

// additiveCopy menyalin yang baru atau berubah. Penulisan memakai os.Root agar
// symlink di tujuan tidak bisa membawa tulisan ke luar folder tujuan.
func additiveCopy(ctx context.Context, source, dest *os.Root, skip func(string) bool, progress func(done, total int64, files int)) error {
	type job struct {
		name string
		info fs.FileInfo
	}
	var jobs []job
	var total int64
	err := fs.WalkDir(source.FS(), ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if name == "." {
			return nil
		}
		if skip(name) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return dest.MkdirAll(name, 0o755)
		}
		if !d.Type().IsRegular() {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		old, err := dest.Lstat(name)
		// FAT dan NTFS menyimpan waktu kurang teliti, jadi selisih 2 detik dianggap sama.
		if err == nil && old.Mode().IsRegular() && old.Size() == info.Size() && old.ModTime().Sub(info.ModTime()).Abs() <= 2*time.Second {
			return nil
		}
		jobs = append(jobs, job{name, info})
		total += info.Size()
		return nil
	})
	if err != nil {
		return err
	}
	var done int64
	files := 0
	progress(0, total, 0)
	buffer := make([]byte, 1<<20)
	for _, item := range jobs {
		in, err := source.Open(item.name)
		if err != nil {
			return err
		}
		temp := item.name + ".monolith-part"
		if len(path.Base(temp)) > 250 {
			temp = path.Join(path.Dir(item.name), ".monolith-part-"+newID()[:8])
		}
		dest.Remove(temp)
		out, err := dest.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, item.info.Mode().Perm())
		if err != nil {
			in.Close()
			return err
		}
		for err == nil {
			if err = ctx.Err(); err != nil {
				break
			}
			n, readErr := in.Read(buffer)
			if n > 0 {
				_, err = out.Write(buffer[:n])
				done += int64(n)
				progress(done, max(total, done), files)
			}
			if readErr == io.EOF {
				break
			}
			if err == nil {
				err = readErr
			}
		}
		in.Close()
		if err == nil {
			err = out.Sync()
		}
		if closeErr := out.Close(); err == nil {
			err = closeErr
		}
		if err == nil {
			dest.Chtimes(temp, time.Now(), item.info.ModTime())
			err = dest.Rename(temp, item.name)
		}
		if err != nil {
			dest.Remove(temp)
			return err
		}
		files++
		progress(done, max(total, done), files)
	}
	return nil
}

func (s *server) findTask(id string) (backupTask, bool) {
	var out backupTask
	var ok bool
	s.store.view(func(db *database) {
		for _, t := range db.Backups {
			if t.ID == id {
				out, ok = *t, true
			}
		}
	})
	return out, ok
}

func (s *server) changeTask(id string, change func(t *backupTask)) error {
	return s.store.update(func(db *database) error {
		for _, t := range db.Backups {
			if t.ID == id {
				change(t)
				t.UpdatedAt = now()
			}
		}
		return nil
	})
}

func (s *server) taskView(t backupTask) obj {
	s.backups.mu.Lock()
	live := s.backups.live[t.ID]
	var progress backupProgress
	if live != nil {
		progress = *live
	}
	s.backups.mu.Unlock()
	if live == nil {
		progress = backupProgress{Bytes: t.LastBytes, Message: t.Message, StartedAt: t.LastRun}
		if t.Status == "completed" {
			progress.Percent = 100
		}
	}
	return obj{"id": t.ID, "name": t.Name, "sourcePath": t.Source, "destPath": t.Dest, "schedule": t.Schedule, "enabled": t.Enabled,
		"lastRunAt": t.LastRun, "lastStatus": t.Status, "lastMessage": t.Message, "lastBytesTransferred": t.LastBytes,
		"lastDurationMs": t.LastMS, "createdAt": t.CreatedAt, "updatedAt": t.UpdatedAt, "liveProgress": progress}
}

func (s *server) running(id string) bool {
	s.backups.mu.Lock()
	defer s.backups.mu.Unlock()
	return s.backups.live[id] != nil && s.backups.live[id].Running
}

// startBackup menjalankan tugas di latar belakang.
func (s *server) startBackup(task backupTask) error {
	if err := s.checkPair(task.Source, task.Dest); err != nil {
		return err
	}
	started := now()
	s.backups.mu.Lock()
	if live := s.backups.live[task.ID]; live != nil && live.Running {
		s.backups.mu.Unlock()
		return fail(409, "Backup task is already running.")
	}
	live := &backupProgress{Running: true, Speed: "0 B/s", Message: "Preparing backup...", StartedAt: &started}
	s.backups.live[task.ID] = live
	s.backups.mu.Unlock()
	s.changeTask(task.ID, func(t *backupTask) {
		t.LastRun, t.Status, t.Message, t.LastBytes, t.LastMS = &started, "running", "Backup in progress...", 0, 0
	})
	go func() {
		begin := time.Now()
		err := s.runBackup(task, func(done, total int64, files int) {
			s.backups.mu.Lock()
			defer s.backups.mu.Unlock()
			live.Bytes, live.Files, live.Message = done, files, "Copying files..."
			if total > 0 {
				live.Percent = int(min(99, 100*done/total))
			}
			if seconds := time.Since(begin).Seconds(); seconds > 0 {
				live.Speed = strconv.FormatFloat(float64(done)/seconds/(1<<20), 'f', 1, 64) + " MB/s"
			}
		})
		status, message := "completed", "Additive backup completed successfully."
		if err != nil {
			status, message = "failed", "Backup failed: "+err.Error()
		}
		s.backups.mu.Lock()
		live.Running, live.Message = false, message
		if err == nil {
			live.Percent = 100
		}
		bytes := live.Bytes
		s.backups.mu.Unlock()
		s.changeTask(task.ID, func(t *backupTask) {
			t.Status, t.Message, t.LastBytes, t.LastMS = status, message, bytes, max(1, time.Since(begin).Milliseconds())
		})
	}()
	return nil
}

func (s *server) runBackup(task backupTask, progress func(done, total int64, files int)) error {
	open := func(virtual string) (*os.Root, string, error) {
		root, rel, err := s.backupPath(virtual)
		if err != nil {
			return nil, "", err
		}
		full := filepath.Join(root, rel)
		handle, err := os.OpenRoot(full)
		return handle, full, err
	}
	source, sourcePath, err := open(task.Source)
	if err != nil {
		return err
	}
	defer source.Close()
	dest, destPath, err := open(task.Dest)
	if err != nil {
		return err
	}
	defer dest.Close()
	skip := func(name string) bool {
		return s.isReserved(filepath.Join(sourcePath, name)) || s.isReserved(filepath.Join(destPath, name)) ||
			strings.HasSuffix(name, ".monolith-part")
	}
	return additiveCopy(context.Background(), source, dest, skip, progress)
}

// due: jadwal harian pukul 02.00, mingguan hari Minggu pukul 03.00 (jam perangkat).
func due(t backupTask, at time.Time) bool {
	if !t.Enabled || at.Minute() != 0 {
		return false
	}
	return t.Schedule == "daily" && at.Hour() == 2 || t.Schedule == "weekly" && at.Weekday() == time.Sunday && at.Hour() == 3
}

func (s *server) scheduleBackups(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	ran := map[string]string{}
	for {
		select {
		case <-ctx.Done():
			return
		case at := <-ticker.C:
			var tasks []backupTask
			s.store.view(func(db *database) {
				for _, t := range db.Backups {
					tasks = append(tasks, *t)
				}
			})
			for _, t := range tasks {
				if key := at.Format("2006-01-02 15"); due(t, at) && ran[t.ID] != key {
					ran[t.ID] = key
					if err := s.startBackup(t); err != nil {
						s.changeTask(t.ID, func(t *backupTask) { t.Status, t.Message = "failed", err.Error() })
					}
				}
			}
		}
	}
}

func (s *server) backupRoots() []obj {
	entry := func(id, label, kind, virtual, fsType, real string) obj {
		total, free := diskUsage(real)
		return obj{"id": id, "label": label, "kind": kind, "path": virtual, "fsType": fsType, "totalBytes": total, "freeBytes": free}
	}
	roots := []obj{entry("nas-home", "Home", "nas_storage", "/home", "HOME", s.data)}
	list, _ := os.ReadDir(diskMount)
	for _, item := range list {
		if dir := filepath.Join(diskMount, item.Name()); item.IsDir() && s.connected(dir) {
			roots = append(roots, entry("disk-"+item.Name(), item.Name(), "disk", dir, "disk", dir))
		}
	}
	return roots
}

func (s *server) browseBackup(virtual string) (obj, error) {
	if virtual == "" {
		virtual = "/home"
	}
	root, rel, err := s.backupPath(virtual)
	if err != nil {
		return nil, err
	}
	rootVirtual, label := "/home", "Home"
	if root != s.data {
		rootVirtual, label = root, filepath.Base(root)
	}
	full := filepath.Join(root, rel)
	entries, err := os.ReadDir(full)
	if err != nil {
		return nil, fail(400, "Unable to list subdirectories in selected location.")
	}
	current := path.Join(rootVirtual, rel)
	directories := []obj{}
	for _, item := range entries {
		if item.IsDir() && !strings.HasPrefix(item.Name(), ".") && !s.isReserved(filepath.Join(full, item.Name())) {
			directories = append(directories, obj{"name": item.Name(), "path": path.Join(current, item.Name())})
		}
	}
	crumbs := []obj{{"label": label, "path": rootVirtual}}
	running := rootVirtual
	for _, part := range strings.Split(cleanRel(rel), "/") {
		if part != "" {
			running = path.Join(running, part)
			crumbs = append(crumbs, obj{"label": part, "path": running})
		}
	}
	var parent any
	if current != rootVirtual {
		parent = path.Dir(current)
	}
	total, free := diskUsage(full)
	return obj{"currentPath": current, "rootPath": rootVirtual, "parentPath": parent, "breadcrumbs": crumbs,
		"directories": directories, "totalBytes": total, "freeBytes": free}, nil
}

type taskInput struct {
	Name, SourcePath, DestPath, Schedule *string
	Enabled                              *bool
}

func (s *server) applyTask(t *backupTask, in taskInput) error {
	set := func(target *string, value *string) {
		if value != nil {
			*target = strings.TrimSpace(*value)
		}
	}
	set(&t.Name, in.Name)
	set(&t.Source, in.SourcePath)
	set(&t.Dest, in.DestPath)
	set(&t.Schedule, in.Schedule)
	if in.Enabled != nil {
		t.Enabled = *in.Enabled
	}
	if t.Name == "" || len([]rune(t.Name)) > 80 {
		return fail(400, "Backup task name must be between 1 and 80 characters.")
	}
	if !slices.Contains([]string{"manual", "daily", "weekly"}, t.Schedule) {
		return fail(400, "Backup schedule must be manual, daily, or weekly.")
	}
	return s.checkPair(t.Source, t.Dest)
}

func (s *server) backupRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/backup/roots", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		writeJSON(w, 200, obj{"roots": s.backupRoots(), "helper": obj{"ready": true, "detail": ""}})
		return nil
	}))
	mux.HandleFunc("GET /api/backup/browse", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		out, err := s.browseBackup(r.URL.Query().Get("path"))
		if err != nil {
			return err
		}
		writeJSON(w, 200, out)
		return nil
	}))
	mux.HandleFunc("POST /api/backup/mkdir", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in struct{ ParentPath, Name string }
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		root, rel, err := s.backupPath(in.ParentPath)
		if err != nil {
			return err
		}
		name, err := cleanName(in.Name)
		if err != nil {
			return err
		}
		target, err := s.resolve(root, path.Join(rel, name))
		if err != nil {
			return err
		}
		if err := os.Mkdir(target, 0o755); err != nil {
			return err
		}
		virtual := path.Join(in.ParentPath, name)
		s.record(req, "backup.mkdir", virtual, "Created destination folder")
		writeJSON(w, 201, obj{"directory": obj{"name": name, "path": virtual}})
		return nil
	}))
	mux.HandleFunc("GET /api/backup/tasks", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var tasks []backupTask
		s.store.view(func(db *database) {
			for _, t := range db.Backups {
				tasks = append(tasks, *t)
			}
		})
		views := []obj{}
		for _, t := range tasks {
			views = append(views, s.taskView(t))
		}
		writeJSON(w, 200, obj{"tasks": views})
		return nil
	}))
	mux.HandleFunc("POST /api/backup/tasks", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in taskInput
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		t := backupTask{ID: "bkp-" + newID(), Schedule: "manual", Enabled: true, Status: "idle", CreatedAt: now(), UpdatedAt: now()}
		if err := s.applyTask(&t, in); err != nil {
			return err
		}
		if err := s.store.update(func(db *database) error { db.Backups = append(db.Backups, &t); return nil }); err != nil {
			return err
		}
		s.record(req, "backup.create", t.Name, t.Source+" -> "+t.Dest)
		writeJSON(w, 201, obj{"task": s.taskView(t)})
		return nil
	}))

	existing := func(r *http.Request) (backupTask, error) {
		t, ok := s.findTask(r.PathValue("id"))
		if !ok {
			return t, fail(404, "Backup task not found.")
		}
		return t, nil
	}
	mux.HandleFunc("PATCH /api/backup/tasks/{id}", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		t, err := existing(r)
		if err != nil {
			return err
		}
		if s.running(t.ID) {
			return fail(409, "Cannot modify a backup task while it is running.")
		}
		var in taskInput
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		// Menonaktifkan tugas harus bisa walau disknya sedang dicabut.
		if in.Name == nil && in.SourcePath == nil && in.DestPath == nil && in.Schedule == nil && in.Enabled != nil {
			t.Enabled = *in.Enabled
		} else if err := s.applyTask(&t, in); err != nil {
			return err
		}
		if err := s.changeTask(t.ID, func(old *backupTask) { *old = t }); err != nil {
			return err
		}
		s.record(req, "backup.update", t.Name, t.Source+" -> "+t.Dest)
		writeJSON(w, 200, obj{"task": s.taskView(t)})
		return nil
	}))
	mux.HandleFunc("DELETE /api/backup/tasks/{id}", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		t, err := existing(r)
		if err != nil {
			return err
		}
		if s.running(t.ID) {
			return fail(409, "Cannot delete a backup task while it is running.")
		}
		if err := s.store.update(func(db *database) error {
			db.Backups = slices.DeleteFunc(db.Backups, func(x *backupTask) bool { return x.ID == t.ID })
			return nil
		}); err != nil {
			return err
		}
		s.record(req, "backup.delete", t.Name, "Deleted backup task")
		writeJSON(w, 200, obj{"ok": true})
		return nil
	}))
	mux.HandleFunc("POST /api/backup/tasks/{id}/run", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		t, err := existing(r)
		if err != nil {
			return err
		}
		if err := s.startBackup(t); err != nil {
			return err
		}
		s.record(req, "backup.run", t.Name, t.Source+" -> "+t.Dest)
		t, _ = s.findTask(t.ID)
		writeJSON(w, 202, obj{"ok": true, "task": s.taskView(t)})
		return nil
	}))
}
