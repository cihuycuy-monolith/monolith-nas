package main

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"sync/atomic"
)

type trashView struct {
	trashItem
	Share     *string `json:"original_share"`
	OwnerName *string `json:"owner_username"`
	OwnerFull *string `json:"owner_display_name"`
	OwnerRole *string `json:"owner_role"`
}

// trashFolder menampung sampah dari disk tambahan di disk itu sendiri, sehingga
// membuang berkas besar cukup mengganti nama (seketika).
const trashFolder = ".monolith-trash"

// stored adalah lokasi berkas yang dibuang. Kosong bila disknya tidak terpasang.
func (s *server) stored(t trashItem) string {
	if !t.OnDisk {
		return filepath.Join(s.trashDir(), t.UserID, t.Stored)
	}
	base, err := s.scopeBase(user{Role: roleAdmin}, "disk", t.DiskID)
	if err != nil {
		return ""
	}
	dir, err := diskTrash(base, t.UserID)
	if err != nil {
		return ""
	}
	return filepath.Join(dir, t.Stored)
}

func visible(req *request, t trashItem) bool {
	return req.user.Role == roleAdmin || t.UserID == req.user.ID
}

func (s *server) trashRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/files/delete", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in itemsInput
		base, err := s.body(w, r, req, &in)
		if err != nil {
			return err
		}
		if len(in.Items) == 0 {
			return fail(400, "No items specified.")
		}
		if slices.ContainsFunc(in.Items, func(rel string) bool {
			return lockedIn(req.user, in.Scope, rel)
		}) {
			return fail(403, "Built-in folders cannot be deleted.")
		}
		sources, rels := []string{}, []string{}
		for _, rel := range in.Items {
			src, err := s.resolve(base, rel)
			if err != nil {
				return err
			}
			if _, err := os.Lstat(src); err == nil {
				sources, rels = append(sources, src), append(rels, cleanRel(rel))
			}
		}
		if len(sources) == 0 {
			writeJSON(w, 200, obj{"ok": true, "moved": []string{}})
			return nil
		}
		task := &job{UserID: req.user.ID, Kind: "delete", Title: jobTitle(sources), items: len(sources), claimed: sources, exclusive: true}
		who := *req
		err = s.jobs.start(task, func() error {
			defer s.sizes.expire()
			for i, src := range sources {
				if err := s.discard(&who, in.Scope, in.DiskID, base, rels[i], src, &task.done); err != nil {
					return err
				}
				task.itemsDone.Add(1)
			}
			return nil
		})
		if err != nil {
			return err
		}
		names := make([]string, len(sources))
		for i, src := range sources {
			names[i] = filepath.Base(src)
		}
		return s.answer(w, task, obj{"moved": names})
	}))

	mux.HandleFunc("GET /api/files/trash", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		items := []trashView{}
		s.store.view(func(db *database) {
			for _, t := range slices.Backward(db.Trash) {
				if !visible(req, t) || s.inFlight(t.ID) {
					continue
				}
				view := trashView{trashItem: t}
				if u := db.userByID(t.UserID); u != nil {
					name, full, role := u.Username, u.DisplayName, u.Role
					view.OwnerName, view.OwnerFull, view.OwnerRole = &name, &full, &role
				}
				items = append(items, view)
			}
		})
		writeJSON(w, 200, obj{"items": items})
		return nil
	}))

	mux.HandleFunc("POST /api/files/trash/restore", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in itemsInput
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		item, owner, ok := s.findTrash(req, in.ID)
		if !ok {
			return fail(404, "Trash item not found.")
		}
		if owner.ID == "" {
			return fail(404, "Owner account no longer exists.")
		}
		base, err := s.scopeBase(owner, item.Scope, item.DiskID)
		if err != nil {
			return err
		}
		target, err := s.resolve(base, item.RelPath)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		from := s.stored(item)
		if from == "" {
			return fail(409, "The disk holding this item is not connected.")
		}
		if err := move(from, unique(target)); err != nil {
			return err
		}
		s.forget(item.ID)
		s.record(req, "file.restore", item.Filename, item.RelPath)
		writeJSON(w, 200, obj{"ok": true})
		return nil
	}))

	mux.HandleFunc("DELETE /api/files/trash/{id}", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		item, _, ok := s.findTrash(req, r.PathValue("id"))
		if !ok || s.inFlight(item.ID) {
			return fail(404, "Trash item not found.")
		}
		return s.purge(w, req, "purge", item.Filename, []trashItem{item})
	}))

	mux.HandleFunc("POST /api/files/trash/empty", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var items []trashItem
		s.store.view(func(db *database) {
			for _, t := range db.Trash {
				if visible(req, t) && !s.inFlight(t.ID) {
					items = append(items, t)
				}
			}
		})
		return s.purge(w, req, "empty", strconv.Itoa(len(items))+" item(s)", items)
	}))
}

// discard memindahkan satu berkas atau folder ke sampah.
func (s *server) discard(req *request, scope, diskID, base, rel, src string, done *atomic.Int64) error {
	info, err := os.Lstat(src)
	if err != nil {
		return nil // sudah tidak ada
	}
	name := filepath.Base(src)
	item := trashItem{ID: newID(), UserID: req.user.ID, Scope: first(scope, "personal"), DiskID: diskID, RelPath: rel,
		Filename: name, Size: info.Size(), Mime: mimeOf(name), Deleted: now(), OnDisk: scope == "disk"}
	if info.IsDir() {
		item.IsDir, item.Size, item.Mime = 1, 0, "inode/directory"
	}
	// Nama simpanan dipendekkan agar tidak melewati batas panjang nama.
	item.Stored = item.ID + path.Ext(name)
	if len(item.Stored) > 200 {
		item.Stored = item.ID
	}
	to := filepath.Join(s.trashDir(), item.UserID, item.Stored)
	if item.OnDisk {
		dir, err := diskTrash(base, item.UserID)
		if err != nil {
			return err
		}
		to = filepath.Join(dir, item.Stored)
	}
	if err := os.MkdirAll(filepath.Dir(to), 0o700); err != nil {
		return err
	}
	// Disembunyikan sampai benar-benar pindah, agar tidak tampak ganda.
	s.pending.Store(item.ID, true)
	defer s.pending.Delete(item.ID)
	// Catat lebih dulu: bila listrik padam di tengah jalan, berkas tidak jadi yatim.
	if err := s.store.update(func(db *database) error {
		db.Trash = append(db.Trash, item)
		db.log(req.user.ID, req.user.Username, "file.delete", name, item.RelPath, req.ip)
		return nil
	}); err != nil {
		return err
	}
	size := item.Size
	if err := s.jobs.moveItem(src, to, size, done); err != nil {
		s.forget(item.ID)
		return err
	}
	if item.IsDir == 1 {
		size = dirSize(to)
		s.store.update(func(db *database) error {
			for i := range db.Trash {
				if db.Trash[i].ID == item.ID {
					db.Trash[i].Size = size
				}
			}
			return nil
		})
	}
	return nil
}

// purge menghapus permanen. Berkas lebih dulu disingkirkan ke folder buangan
// (seketika), sehingga daftar Trash langsung kosong, baru dihapus pelan-pelan.
func (s *server) purge(w http.ResponseWriter, req *request, kind, title string, items []trashItem) error {
	if len(items) == 0 {
		writeJSON(w, 200, obj{"ok": true, "count": 0})
		return nil
	}
	task := &job{UserID: req.user.ID, Kind: kind, Title: title, items: len(items)}
	for _, item := range items {
		task.total.Add(item.Size)
		task.claimed = append(task.claimed, "trash:/"+item.ID)
	}
	task.exclusive = true
	who := *req
	if err := s.jobs.start(task, func() error {
		doomed := []string{}
		ids := map[string]bool{}
		for _, item := range items {
			from := s.stored(item)
			if from == "" {
				continue // disknya tidak terpasang; biarkan tetap di daftar
			}
			to := filepath.Join(filepath.Dir(filepath.Dir(from)), "purging-"+item.ID)
			if err := os.Rename(from, to); err == nil {
				doomed = append(doomed, to)
			} else if !errors.Is(err, fs.ErrNotExist) {
				return err
			}
			ids[item.ID] = true
		}
		if err := s.store.update(func(db *database) error {
			db.Trash = slices.DeleteFunc(db.Trash, func(t trashItem) bool { return ids[t.ID] })
			return nil
		}); err != nil {
			return err
		}
		for _, target := range doomed {
			if err := removeCounting(target, &task.done); err != nil {
				return err
			}
			task.itemsDone.Add(1)
		}
		s.record(&who, map[string]string{"empty": "trash.empty", "purge": "file.purge"}[kind], task.Title, "Permanently deleted from Trash")
		return nil
	}); err != nil {
		return err
	}
	return s.answer(w, task, obj{"count": len(items)})
}

// finishPurges meneruskan penghapusan yang terputus karena perangkat mati.
func (s *server) finishPurges() {
	roots := []string{s.trashDir()}
	for _, d := range mountedDisks() {
		if point, ok := d["mountPoint"].(string); ok {
			roots = append(roots, filepath.Join(point, trashFolder))
		}
	}
	for _, root := range roots {
		left, _ := filepath.Glob(filepath.Join(root, "purging-*"))
		for _, target := range left {
			os.RemoveAll(target)
		}
	}
}

func (s *server) inFlight(id string) bool {
	_, busy := s.pending.Load(id)
	return busy
}

func (s *server) findTrash(req *request, id string) (item trashItem, owner user, ok bool) {
	s.store.view(func(db *database) {
		for _, t := range db.Trash {
			if t.ID == id && visible(req, t) {
				item, ok = t, true
				if u := db.userByID(t.UserID); u != nil {
					owner = *u
				}
			}
		}
	})
	return
}

func (s *server) forget(id string) {
	s.store.update(func(db *database) error {
		db.Trash = slices.DeleteFunc(db.Trash, func(t trashItem) bool { return t.ID == id })
		return nil
	})
}

// diskTrash mengembalikan folder di dalam .monolith-trash sebuah disk. Disk yang
// disiapkan orang lain bisa berisi symlink di sana, jadi setiap tingkat diperiksa.
func diskTrash(base string, parts ...string) (string, error) {
	dir := base
	for _, name := range append([]string{trashFolder}, parts...) {
		dir = filepath.Join(dir, name)
		info, err := os.Lstat(dir)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return "", err
		}
		if !info.IsDir() {
			return "", fail(403, "The trash folder on this disk is not a real folder.")
		}
	}
	return dir, nil
}
