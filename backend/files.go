package main

import (
	"errors"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"
)

type fileEntry struct {
	Name        string `json:"name"`
	RelPath     string `json:"relPath"`
	Scope       string `json:"scope"`
	IsDir       bool   `json:"isDir"`
	Permanent   bool   `json:"isPermanent"`
	Size        int64  `json:"sizeBytes"`
	SizePending bool   `json:"sizePending,omitempty"` // ukuran folder masih dihitung
	Mime        string `json:"mimeType"`
	Category    string `json:"category"`
	Modified    string `json:"modifiedAt"`
	Created     string `json:"createdAt"`
	OwnerID     string `json:"ownerUserId,omitempty"`
	OwnerName   string `json:"ownerDisplayName,omitempty"`
	Extension   string `json:"extension"`
	ParentPath  string `json:"parentRelPath,omitempty"`
	DiskID      string `json:"diskId,omitempty"`
	DiskLabel   string `json:"diskLabel,omitempty"`
	Virtual     string `json:"virtualPath,omitempty"`
}

var mimeTypes = map[string]string{
	".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
	".svg": "image/svg+xml", ".bmp": "image/bmp", ".avif": "image/avif",
	".mkv": "video/x-matroska", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".m4v": "video/mp4",
	".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".flac": "audio/flac", ".m4a": "audio/mp4", ".aac": "audio/aac", ".opus": "audio/ogg", ".oga": "audio/ogg", ".weba": "audio/webm", ".jfif": "image/jpeg", ".ico": "image/x-icon",
	".pdf": "application/pdf", ".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8",
	".json": "application/json", ".csv": "text/csv; charset=utf-8", ".log": "text/plain; charset=utf-8",
	".zip": "application/zip", ".tar": "application/x-tar", ".gz": "application/gzip",
}

func mimeOf(name string) string {
	if m, ok := mimeTypes[strings.ToLower(filepath.Ext(name))]; ok {
		return m
	}
	return "application/octet-stream"
}

func category(name string, isDir bool) string {
	if isDir {
		return "folder"
	}
	ext := strings.ToLower(filepath.Ext(name))
	switch {
	case strings.HasPrefix(mimeTypes[ext], "image/"):
		return "image"
	case strings.HasPrefix(mimeTypes[ext], "video/"):
		return "video"
	case strings.HasPrefix(mimeTypes[ext], "audio/"):
		return "audio"
	case slices.Contains([]string{".pdf", ".txt", ".md", ".json", ".csv", ".log", ".doc", ".docx"}, ext):
		return "document"
	case slices.Contains([]string{".zip", ".tar", ".gz", ".7z", ".rar"}, ext):
		return "archive"
	}
	return "other"
}

func entry(info fs.FileInfo, rel string) fileEntry {
	name := path.Base(rel)
	e := fileEntry{Name: name, RelPath: rel, Scope: "personal", IsDir: info.IsDir(), Mime: "inode/directory",
		Category: category(name, info.IsDir()), Modified: stamp(info.ModTime()), Created: stamp(info.ModTime())}
	if !info.IsDir() {
		e.Size, e.Mime = info.Size(), mimeOf(name)
		e.Extension = strings.ToLower(strings.TrimPrefix(filepath.Ext(name), "."))
	}
	return e
}

// naturalLess membandingkan nama tanpa membedakan huruf besar, angka sebagai angka.
func naturalCompare(a, b string) int {
	x, y := []rune(strings.ToLower(a)), []rune(strings.ToLower(b))
	i, j := 0, 0
	for i < len(x) && j < len(y) {
		if unicode.IsDigit(x[i]) && unicode.IsDigit(y[j]) {
			m, n := i, j
			for m < len(x) && unicode.IsDigit(x[m]) {
				m++
			}
			for n < len(y) && unicode.IsDigit(y[n]) {
				n++
			}
			p, q := strings.TrimLeft(string(x[i:m]), "0"), strings.TrimLeft(string(y[j:n]), "0")
			if len(p) != len(q) {
				return len(p) - len(q)
			}
			if c := strings.Compare(p, q); c != 0 {
				return c
			}
			i, j = m, n
			continue
		}
		if x[i] != y[j] {
			return int(x[i]) - int(y[j])
		}
		i++
		j++
	}
	return (len(x) - i) - (len(y) - j)
}

var errStop = errors.New("cukup")

const mediaLimit = 5000

// walk mengunjungi isi root tanpa mengikuti symlink, melewati nama tersembunyi.
func (s *server) walk(root string, limit int, visit func(info fs.FileInfo, rel string)) {
	seen := 0
	filepath.WalkDir(root, func(full string, d fs.DirEntry, err error) error {
		if err != nil || full == root {
			return nil
		}
		rel, _ := filepath.Rel(root, full)
		rel = filepath.ToSlash(rel)
		skip := strings.HasPrefix(d.Name(), ".") || d.Name() == "$RECYCLE.BIN" || d.Name() == "System Volume Information" || (root == s.data && slices.Contains(reservedFolders, rel))
		if skip || d.Type()&fs.ModeSymlink != 0 {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if seen++; seen > limit {
			return errStop
		}
		if info, err := d.Info(); err == nil {
			visit(info, rel)
		}
		return nil
	})
}

func copyTree(src, dst string) error {
	return filepath.WalkDir(src, func(full string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, full)
		target := filepath.Join(dst, rel)
		switch {
		case d.IsDir():
			return os.MkdirAll(target, 0o755)
		case !d.Type().IsRegular():
			return nil // symlink dan berkas khusus tidak disalin
		}
		in, err := os.OpenFile(full, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
		if err != nil {
			return err
		}
		defer in.Close()
		info, err := in.Stat()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, info.Mode().Perm())
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(out, in)
		if err := errors.Join(copyErr, out.Close()); err != nil {
			os.Remove(target)
			return err
		}
		return os.Chtimes(target, time.Now(), info.ModTime())
	})
}

func move(src, dst string) error {
	err := os.Rename(src, dst)
	if !errors.Is(err, syscall.EXDEV) {
		return err
	}
	if err := copyTree(src, dst); err != nil {
		return err
	}
	return os.RemoveAll(src)
}

func sendFile(w http.ResponseWriter, r *http.Request, full, contentType, disposition string) error {
	file, err := os.OpenFile(full, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fail(400, "Cannot download a directory.")
	}
	w.Header().Set("Content-Type", contentType)
	if disposition != "" {
		w.Header().Set("Content-Disposition", disposition+"; filename*=UTF-8''"+url.PathEscape(filepath.Base(full)))
		// Berkas unggahan tidak boleh menjalankan skrip di asal antarmuka.
		w.Header().Set("Content-Security-Policy", "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'")
	}
	http.ServeContent(w, r, "", info.ModTime(), file)
	return nil
}

type itemsInput struct {
	Scope, ParentPath, Name, Content, RelPath, NewName, Mode string
	DiskID, SrcDiskID, DestDiskID                            string
	SrcScope, DestScope, DestPath, ID                        string
	Items, Dirs                                              []string
	Conflict                                                 string // skip, replace, atau keep (bawaan)
}

// body membaca JSON lalu menyiapkan folder dasar milik pengguna.
func (s *server) body(w http.ResponseWriter, r *http.Request, req *request, in *itemsInput) (string, error) {
	if err := readBody(w, r, in); err != nil {
		return "", err
	}
	return s.scopeBase(req.user, in.Scope, in.DiskID)
}

func (s *server) fileRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/files/disks", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		disks := []obj{}
		if req.user.Role == roleAdmin {
			disks = mountedDisks()
		}
		writeJSON(w, 200, obj{"disks": disks})
		return nil
	}))

	mux.HandleFunc("GET /api/files/list", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		q := r.URL.Query()
		base, err := s.scopeBase(req.user, q.Get("scope"), q.Get("diskId"))
		if err != nil {
			return err
		}
		dir, err := s.resolve(base, q.Get("path"))
		if err != nil {
			return err
		}
		dirents, err := os.ReadDir(dir)
		if err != nil {
			return fail(404, "Directory does not exist.")
		}
		parent := cleanRel(q.Get("path"))
		filter, search := q.Get("filter"), strings.ToLower(q.Get("search"))
		wanted := map[string]string{"folders": "folder", "images": "image", "videos": "video", "audio": "audio", "documents": "document"}[filter]
		items := []fileEntry{}
		for _, d := range dirents {
			rel := path.Join(parent, d.Name())
			if strings.HasPrefix(d.Name(), ".") || d.Type()&fs.ModeSymlink != 0 || (base == s.data && slices.Contains(reservedFolders, rel)) {
				continue
			}
			info, err := d.Info()
			if err != nil || !(info.IsDir() || info.Mode().IsRegular()) {
				continue
			}
			e := entry(info, rel)
			// Tanpa ini berkas di disk lain dibuka dari disk sistem dan gagal.
			if q.Get("scope") == "disk" {
				e.Scope, e.DiskID = "disk", q.Get("diskId")
			}
			e.Permanent = e.IsDir && lockedIn(req.user, q.Get("scope"), rel)
			if e.IsDir {
				size, known := s.sizes.get(filepath.Join(dir, d.Name()), 0)
				e.Size, e.SizePending = size, !known
			}
			if (search != "" && !strings.Contains(strings.ToLower(e.Name), search)) || (wanted != "" && e.Category != wanted) {
				continue
			}
			items = append(items, e)
		}
		sortBy, direction := q.Get("sortBy"), 1
		if q.Get("sortDir") == "desc" {
			direction = -1
		}
		slices.SortStableFunc(items, func(a, b fileEntry) int {
			if a.IsDir != b.IsDir {
				if a.IsDir {
					return -1
				}
				return 1
			}
			c := 0
			switch sortBy {
			case "size":
				c = int(max(-1, min(1, a.Size-b.Size)))
			case "modified":
				c = strings.Compare(a.Modified, b.Modified)
			case "type":
				c = strings.Compare(a.Category, b.Category)
			}
			if c == 0 {
				c = naturalCompare(a.Name, b.Name)
			}
			return c * direction
		})
		total := len(items)
		offset, _ := strconv.Atoi(q.Get("offset"))
		limit, _ := strconv.Atoi(q.Get("limit"))
		if limit <= 0 {
			limit = 200
		}
		offset = min(max(offset, 0), total)
		items = items[offset:min(total, offset+min(limit, 500))]
		writeJSON(w, 200, obj{"items": items, "total": total, "currentPath": parent})
		return nil
	}))

	mux.HandleFunc("GET /api/files/media", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		wanted := r.URL.Query().Get("category")
		base, err := s.scopeBase(req.user, "personal")
		if err != nil {
			return err
		}
		items := []fileEntry{}
		scan := func(root, ownerID, ownerName string, skipUsers bool, disk obj) {
			s.walk(root, 100000, func(info fs.FileInfo, rel string) {
				cat := category(rel, info.IsDir())
				if info.IsDir() || (cat != "image" && cat != "video" && cat != "audio") || len(items) >= mediaLimit ||
					(wanted != "" && wanted != "all" && cat != wanted) || (skipUsers && (strings.HasPrefix(rel, "Users/") || strings.HasPrefix(rel, "AppData/"))) {
					return
				}
				e := entry(info, rel)
				e.OwnerID, e.OwnerName = ownerID, ownerName
				if disk != nil {
					e.Scope, e.DiskID, e.DiskLabel = "disk", disk["id"].(string), disk["label"].(string)
				}
				items = append(items, e)
			})
		}
		isAdmin := req.user.Role == roleAdmin
		scan(base, "", "", isAdmin, nil)
		if isAdmin {
			var others []user
			s.store.view(func(db *database) {
				for _, u := range db.Users {
					if u.Role == roleStandard && !u.Disabled {
						others = append(others, *u)
					}
				}
			})
			for _, u := range others {
				if home, err := s.scopeBase(u, "personal"); err == nil {
					scan(home, u.ID, u.DisplayName, false, nil)
				}
			}
		}
		if isAdmin {
			for _, d := range mountedDisks() {
				scan(d["mountPoint"].(string), "", "", false, d)
			}
		}
		slices.SortStableFunc(items, func(a, b fileEntry) int { return strings.Compare(b.Modified, a.Modified) })
		writeJSON(w, 200, obj{"items": items[:min(len(items), mediaLimit)]})
		return nil
	}))

	mux.HandleFunc("GET /api/files/search", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		query := strings.TrimSpace(r.URL.Query().Get("q"))
		items := []fileEntry{}
		if query != "" {
			q := r.URL.Query()
			// Dengan path, pencarian terbatas pada folder itu beserta isinya.
			inFolder := q.Has("path")
			parent := cleanRel(q.Get("path"))
			needle := strings.ToLower(query)
			// scope=all: Home dan, untuk admin, setiap disk yang terbaca.
			places := []searchPlace{{scope: q.Get("scope"), diskID: q.Get("diskId")}}
			if q.Get("scope") == "all" && !inFolder {
				places = []searchPlace{{scope: "personal"}}
				if req.user.Role == roleAdmin {
					for _, d := range mountedDisks() {
						id, _ := d["id"].(string)
						label, _ := d["label"].(string)
						places = append(places, searchPlace{scope: "disk", diskID: id, label: label})
					}
				}
			}
			for i, place := range places {
				base, err := s.scopeBase(req.user, place.scope, place.diskID)
				if err != nil && i > 0 {
					continue // disk baru saja dicabut
				}
				if err != nil {
					return err
				}
				root, err := s.resolve(base, q.Get("path"))
				if err != nil {
					return err
				}
				found := 0
				s.walk(root, 200000, func(info fs.FileInfo, rel string) {
					rel = path.Join(parent, rel)
					if base == s.data && slices.Contains(reservedFolders, strings.Split(rel, "/")[0]) {
						return
					}
					match := path.Base(rel)
					if q.Get("scope") != "all" && !inFolder {
						match = rel
					}
					if found >= 500 || !strings.Contains(strings.ToLower(match), needle) {
						return
					}
					found++
					e := entry(info, rel)
					e.Permanent = e.IsDir && lockedIn(req.user, place.scope, rel)
					e.Virtual = "/home/" + rel
					if place.scope == "disk" {
						e.Scope, e.DiskID, e.DiskLabel = "disk", place.diskID, place.label
						if place.label != "" {
							e.Virtual = "/" + place.label + "/" + rel
						}
					}
					if dir := path.Dir(rel); dir != "." {
						e.ParentPath = dir
					}
					items = append(items, e)
				})
			}
			rank := func(e fileEntry) int {
				name := strings.ToLower(e.Name)
				switch {
				case name == needle:
					return 0
				case strings.HasPrefix(name, needle):
					return 1
				case strings.Contains(name, needle):
					return 2
				}
				return 3
			}
			slices.SortStableFunc(items, func(a, b fileEntry) int {
				if c := rank(a) - rank(b); c != 0 {
					return c
				}
				return len(a.Name) - len(b.Name)
			})
			limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
			if limit <= 0 {
				limit = 40
			}
			if inFolder {
				limit = 500
			}
			items = items[:min(len(items), limit, 500)]
		}
		writeJSON(w, 200, obj{"query": query, "items": items})
		return nil
	}))

	mux.HandleFunc("GET /api/files/properties", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		q := r.URL.Query()
		base, err := s.scopeBase(req.user, q.Get("scope"), q.Get("diskId"))
		if err != nil {
			return err
		}
		full, err := s.resolve(base, q.Get("path"))
		if err != nil {
			return err
		}
		info, err := os.Stat(full)
		if err != nil {
			return err
		}
		e := entry(info, cleanRel(q.Get("path")))
		if q.Get("scope") == "disk" {
			e.Scope, e.DiskID = "disk", q.Get("diskId")
		}
		if e.IsDir {
			e.Size, e.Permanent = dirSize(full), lockedIn(req.user, q.Get("scope"), e.RelPath)
		}
		writeJSON(w, 200, e)
		return nil
	}))

	mux.HandleFunc("GET /api/files/thumb", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		full, _, err := s.requestedFile(req.user, r)
		if err != nil {
			return err
		}
		return s.sendThumb(w, r, full)
	}))

	mux.HandleFunc("GET /api/files/download", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		q := r.URL.Query()
		full, _, err := s.requestedFile(req.user, r)
		if err != nil {
			return err
		}
		if c, ok := conversions[strings.ToLower(filepath.Ext(full))]; ok && q.Get("download") != "1" {
			return s.sendMedia(w, r, full, c)
		}
		contentType, disposition := mimeOf(full), "inline"
		if q.Get("download") == "1" {
			disposition = "attachment"
			s.record(req, "file.download", filepath.Base(full), cleanRel(q.Get("path")))
		} else if contentType == "image/svg+xml" {
			contentType, disposition = "text/plain; charset=utf-8", "attachment"
		}
		return sendFile(w, r, full, contentType, disposition)
	}))

	mux.HandleFunc("POST /api/files/ensure-dirs", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in itemsInput
		base, err := s.body(w, r, req, &in)
		if err != nil {
			return err
		}
		created, failed := []string{}, []obj{}
		for _, raw := range in.Dirs {
			rel, err := cleanUploadPath(raw)
			if err == nil {
				var full string
				if full, err = s.resolve(base, path.Join(cleanRel(in.ParentPath), rel)); err == nil {
					err = os.MkdirAll(full, 0o755)
				}
			}
			if err != nil {
				failed = append(failed, obj{"path": raw, "reason": "Cannot create this folder."})
				continue
			}
			created = append(created, rel)
		}
		writeJSON(w, 200, obj{"ok": true, "created": created, "failed": failed})
		return nil
	}))

	mux.HandleFunc("POST /api/files/upload", s.authed(s.upload))

	mux.HandleFunc("POST /api/files/folder", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		return s.create(w, r, req, "folder.create", func(full string, _ itemsInput) error { return os.Mkdir(full, 0o755) })
	}))
	mux.HandleFunc("POST /api/files/create-text", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		return s.create(w, r, req, "file.create", func(full string, in itemsInput) error {
			if err := s.room(req.user, int64(len(in.Content))); err != nil {
				return err
			}
			file, err := os.OpenFile(full, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
			if err != nil {
				return err
			}
			_, writeErr := file.WriteString(in.Content)
			return errors.Join(writeErr, file.Close())
		})
	}))

	mux.HandleFunc("POST /api/files/rename", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in itemsInput
		base, err := s.body(w, r, req, &in)
		if err != nil {
			return err
		}
		if lockedIn(req.user, in.Scope, in.RelPath) {
			return fail(403, "Built-in folders cannot be renamed.")
		}
		name, err := cleanName(in.NewName)
		if err != nil {
			return err
		}
		src, err := s.resolve(base, in.RelPath)
		if err != nil {
			return err
		}
		dst, err := s.resolve(base, path.Join(path.Dir(cleanRel(in.RelPath)), name))
		if err != nil {
			return err
		}
		if _, err := os.Lstat(dst); err == nil {
			return fail(409, "An item with the new name already exists.")
		}
		if err := os.Rename(src, dst); err != nil {
			return err
		}
		s.record(req, "file.rename", filepath.Base(src)+" -> "+name, cleanRel(in.RelPath))
		writeJSON(w, 200, obj{"ok": true, "newName": name})
		return nil
	}))

	mux.HandleFunc("POST /api/files/transfer", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in itemsInput
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		if len(in.Items) == 0 {
			return fail(400, "No items selected.")
		}
		srcBase, err := s.scopeBase(req.user, in.SrcScope, in.SrcDiskID)
		if err != nil {
			return err
		}
		destBase, err := s.scopeBase(req.user, in.DestScope, in.DestDiskID)
		if err != nil {
			return err
		}
		destDir, err := s.resolve(destBase, in.DestPath)
		if err != nil {
			return err
		}
		if info, err := os.Stat(destDir); err != nil || !info.IsDir() {
			return fail(400, "Destination directory does not exist.")
		}
		moving := in.Mode == "move"
		sources := []string{}
		for _, rel := range in.Items {
			if cleanRel(rel) == "" || (moving && lockedIn(req.user, in.SrcScope, rel)) {
				return fail(403, "Built-in folders cannot be moved.")
			}
			src, err := s.resolve(srcBase, rel)
			if err != nil {
				return err
			}
			info, err := os.Lstat(src)
			if err != nil {
				continue
			}
			if info.IsDir() && within(src, destDir) {
				return fail(400, "Cannot "+in.Mode+" a folder inside itself.")
			}
			if in.Conflict == "skip" {
				if _, err := os.Lstat(filepath.Join(destDir, filepath.Base(src))); err == nil {
					continue
				}
			}
			sources = append(sources, src)
		}
		if len(sources) == 0 {
			if in.Conflict == "skip" {
				writeJSON(w, 200, obj{"ok": true})
				return nil
			}
			return fail(404, "Those items no longer exist.")
		}
		task := &job{UserID: req.user.ID, Kind: map[bool]string{true: "move", false: "copy"}[moving],
			Title: jobTitle(sources), items: len(sources), claimed: sources, exclusive: moving}
		who := *req
		err = s.jobs.start(task, func() error {
			defer s.sizes.expire()
			sizes := make([]int64, len(sources))
			for i, src := range sources {
				if info, err := os.Lstat(src); err == nil {
					if sizes[i] = info.Size(); info.IsDir() {
						sizes[i] = dirSize(src)
					}
				}
				task.total.Add(sizes[i])
			}
			if !moving {
				if err := s.room(who.user, task.total.Load()); err != nil {
					return err
				}
			}
			for i, src := range sources {
				name := filepath.Base(src)
				target := filepath.Join(destDir, name)
				var err error
				if in.Conflict == "replace" {
					if err := s.replace(&who, in.DestScope, in.DestDiskID, destBase, path.Join(cleanRel(in.DestPath), name), target, src); err != nil {
						return err
					}
				}
				if moving {
					err = s.jobs.moveItem(src, target, sizes[i], &task.done)
				} else {
					_, err = s.jobs.copyItem(src, target, &task.done, false)
				}
				if err != nil {
					return err
				}
				task.itemsDone.Add(1)
				s.record(&who, "file."+task.Kind, name, "to "+cleanRel(in.DestPath))
			}
			return nil
		})
		if err != nil {
			return err
		}
		return s.answer(w, task, obj{})
	}))

	s.trashRoutes(mux)
	s.conflictRoute(mux)
}

func (s *server) create(w http.ResponseWriter, r *http.Request, req *request, action string, make func(string, itemsInput) error) error {
	var in itemsInput
	base, err := s.body(w, r, req, &in)
	if err != nil {
		return err
	}
	name, err := cleanName(in.Name)
	if err != nil {
		return err
	}
	full, err := s.resolve(base, path.Join(cleanRel(in.ParentPath), name))
	if err != nil {
		return err
	}
	if _, err := os.Lstat(full); err == nil {
		return fail(409, "A file or folder with that name already exists.")
	}
	if err := make(full, in); err != nil {
		return err
	}
	s.record(req, action, name, cleanRel(in.ParentPath))
	writeJSON(w, 201, obj{"ok": true, "name": name})
	return nil
}

// upload menulis unggahan langsung ke disk; berkas baru muncul setelah utuh.
func (s *server) upload(w http.ResponseWriter, r *http.Request, req *request) error {
	q := r.URL.Query()
	base, err := s.scopeBase(req.user, q.Get("scope"), q.Get("diskId"))
	if err != nil {
		return err
	}
	target, err := s.resolve(base, q.Get("path"))
	if err != nil {
		return err
	}
	if info, err := os.Stat(target); err != nil || !info.IsDir() {
		return fail(404, "Destination directory does not exist.")
	}
	if err := s.room(req.user, max(0, r.ContentLength-4096)); err != nil {
		return err
	}
	reader, err := r.MultipartReader()
	if err != nil {
		return fail(400, "Invalid upload.")
	}
	tempDir := filepath.Join(s.state, "uploads")
	if q.Get("scope") == "disk" {
		// Ditulis langsung di disk tujuan: tidak memenuhi disk sistem dan tidak disalin dua kali.
		if tempDir, err = diskTrash(base, "uploads"); err != nil {
			return err
		}
	}
	// Berkas lama yang ditimpa masuk ke Trash.
	var replace func(rel, full string)
	if q.Get("conflict") == "replace" {
		replace = func(rel, full string) {
			if info, err := os.Lstat(full); err == nil && info.Mode().IsRegular() {
				if err := s.replace(req, q.Get("scope"), q.Get("diskId"), base, rel, full, ""); err != nil {
					log.Printf("menimpa %q: %v", rel, err)
				}
			}
		}
	}
	if err := os.MkdirAll(tempDir, 0o700); err != nil {
		return err
	}
	uploaded, warning := []obj{}, error(nil)
	relative, modified := q.Get("relativePath"), ""
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fail(400, "Upload stream interrupted.")
		}
		if part.FileName() == "" {
			value, _ := io.ReadAll(io.LimitReader(part, 4096))
			switch part.FormName() {
			case "relativePath":
				relative = string(value)
			case "lastModified":
				modified = string(value)
			}
			continue
		}
		name := relative
		if name == "" {
			name = filepath.Base(part.FileName())
		}
		size, final, err := s.receive(req.user, base, q.Get("path"), name, tempDir, part, replace)
		relative = ""
		if err != nil {
			warning = err
			continue
		}
		if ms, err := strconv.ParseInt(modified, 10, 64); err == nil && ms > 0 && ms < time.Now().Add(24*time.Hour).UnixMilli() {
			os.Chtimes(final, time.Now(), time.UnixMilli(ms))
		}
		modified = ""
		uploaded = append(uploaded, obj{"name": filepath.Base(final), "relPath": path.Join(cleanRel(q.Get("path")), name), "sizeBytes": size})
		s.record(req, "file.upload", filepath.Base(final), strconv.FormatInt(size, 10)+" bytes")
	}
	if len(uploaded) == 0 && warning != nil {
		return warning
	}
	out := obj{"uploaded": uploaded, "warning": nil}
	if warning != nil {
		out["warning"] = "Some files could not be saved."
	}
	writeJSON(w, 201, out)
	return nil
}

func (s *server) receive(u user, base, parent, name, tempDir string, src io.Reader, replace func(rel, full string)) (int64, string, error) {
	rel, err := cleanUploadPath(name)
	if err != nil {
		return 0, "", err
	}
	limit, tooBig := s.uploadLimit(u, base, tempDir)
	temp, err := os.CreateTemp(tempDir, "*.part")
	if err != nil {
		return 0, "", err
	}
	defer os.Remove(temp.Name())
	// Dibatasi sambil menulis, bukan sesudah seluruh berkas sampai.
	size, copyErr := io.Copy(temp, io.LimitReader(src, limit+1))
	if err := errors.Join(copyErr, temp.Chmod(0o644), temp.Close()); err != nil {
		return 0, "", err
	}
	if size > limit {
		return 0, "", tooBig
	}
	full, err := s.resolve(base, path.Join(cleanRel(parent), rel))
	if err != nil {
		return 0, "", err
	}
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return 0, "", err
	}
	if replace != nil {
		replace(path.Join(cleanRel(parent), rel), full)
	}
	full = unique(full)
	return size, full, move(temp.Name(), full)
}

// requestedFile mencari berkas yang diminta lewat scope, diskId, path, dan
// ownerUserId; juga mengembalikan folder dasarnya.
func (s *server) requestedFile(account user, r *http.Request) (string, string, error) {
	q := r.URL.Query()
	owner := account
	if id := q.Get("ownerUserId"); id != "" && id != account.ID {
		if account.Role != roleAdmin {
			return "", "", fail(403, "Access denied.")
		}
		found := false
		s.store.view(func(db *database) {
			if u := db.userByID(id); u != nil {
				owner, found = *u, true
			}
		})
		if !found {
			return "", "", fail(404, "Owner account not found.")
		}
	}
	base, err := s.scopeBase(owner, q.Get("scope"), q.Get("diskId"))
	if err != nil {
		return "", "", err
	}
	if cleanRel(q.Get("path")) == "" {
		return "", "", fail(400, "File path is required.")
	}
	full, err := s.resolve(base, q.Get("path"))
	if err != nil {
		return "", "", err
	}
	return full, base, nil
}

// replace menyingkirkan isi lama ke Trash sebelum ditimpa, sehingga masih bisa
// dipulihkan. Sumber yang sama dengan tujuan dibiarkan (hasilnya diduplikat).
func (s *server) replace(req *request, scope, diskID, base, rel, target, src string) error {
	if _, err := os.Lstat(target); err != nil || target == src || within(target, src) {
		return nil
	}
	if real, err := filepath.EvalSymlinks(target); lockedIn(req.user, scope, rel) || (err == nil && s.isReserved(real)) {
		return nil
	}
	var size atomic.Int64
	return s.discard(req, scope, diskID, base, rel, target, &size)
}

// conflictRoute memberi tahu nama mana yang sudah ada di folder tujuan.
func (s *server) conflictRoute(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/files/conflicts", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in itemsInput
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		base, err := s.scopeBase(req.user, in.DestScope, in.DestDiskID)
		if err != nil {
			return err
		}
		existing := []string{}
		for _, name := range in.Items {
			full, err := s.resolve(base, path.Join(cleanRel(in.DestPath), cleanRel(name)))
			if err != nil {
				continue
			}
			if _, err := os.Lstat(full); err == nil {
				existing = append(existing, name)
			}
		}
		writeJSON(w, 200, obj{"existing": existing})
		return nil
	}))
}

func jobTitle(paths []string) string {
	if len(paths) == 1 {
		return filepath.Base(paths[0])
	}
	return filepath.Base(paths[0]) + " + " + strconv.Itoa(len(paths)-1)
}

type searchPlace struct{ scope, diskID, label string }
