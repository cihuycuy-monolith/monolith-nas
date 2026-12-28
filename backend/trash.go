package main

import (
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
)

type trashView struct {
	trashItem
	Share     *string `json:"original_share"`
	OwnerName *string `json:"owner_username"`
	OwnerFull *string `json:"owner_display_name"`
	OwnerRole *string `json:"owner_role"`
}

// stored adalah lokasi berkas yang dibuang di folder sampah milik pemiliknya.
func (s *server) stored(t trashItem) string { return filepath.Join(s.trashDir(), t.UserID, t.Stored) }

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
			return cleanRel(rel) == "" || in.Scope != "disk" && permanent(req.user, rel)
		}) {
			return fail(403, "Built-in folders cannot be deleted.")
		}
		if err := os.MkdirAll(filepath.Join(s.trashDir(), req.user.ID), 0o700); err != nil {
			return err
		}
		moved := []string{}
		for _, rel := range in.Items {
			src, err := s.resolve(base, rel)
			if err != nil {
				return err
			}
			info, err := os.Lstat(src)
			if err != nil {
				continue
			}
			name := filepath.Base(src)
			item := trashItem{ID: newID(), UserID: req.user.ID, Scope: first(in.Scope, "personal"), DiskID: in.DiskID, RelPath: cleanRel(rel), Filename: name,
				Size: info.Size(), Mime: mimeOf(name), Deleted: now()}
			if info.IsDir() {
				item.IsDir, item.Size, item.Mime = 1, dirSize(src), "inode/directory"
			}
			// Nama simpanan dipendekkan agar tidak melewati batas panjang nama.
			item.Stored = item.ID + path.Ext(name)
			if len(item.Stored) > 200 {
				item.Stored = item.ID
			}
			// Catat lebih dulu: bila listrik padam di tengah jalan, berkas tidak jadi yatim.
			if err := s.store.update(func(db *database) error {
				db.Trash = append(db.Trash, item)
				db.log(req.user.ID, req.user.Username, "file.delete", name, item.RelPath, req.ip)
				return nil
			}); err != nil {
				return err
			}
			if err := move(src, s.stored(item)); err != nil {
				s.forget(item.ID)
				return err
			}
			moved = append(moved, name)
		}
		writeJSON(w, 200, obj{"ok": true, "moved": moved})
		return nil
	}))

	mux.HandleFunc("GET /api/files/trash", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		items := []trashView{}
		s.store.view(func(db *database) {
			for _, t := range slices.Backward(db.Trash) {
				if !visible(req, t) {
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
		if err := move(s.stored(item), unique(target)); err != nil {
			return err
		}
		s.forget(item.ID)
		s.record(req, "file.restore", item.Filename, item.RelPath)
		writeJSON(w, 200, obj{"ok": true})
		return nil
	}))

	mux.HandleFunc("DELETE /api/files/trash/{id}", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		item, _, ok := s.findTrash(req, r.PathValue("id"))
		if !ok {
			return fail(404, "Trash item not found.")
		}
		if err := os.RemoveAll(s.stored(item)); err != nil {
			return err
		}
		s.forget(item.ID)
		s.record(req, "file.purge", item.Filename, "Permanently deleted from Trash")
		writeJSON(w, 200, obj{"ok": true})
		return nil
	}))

	mux.HandleFunc("POST /api/files/trash/empty", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var items []trashItem
		s.store.view(func(db *database) {
			for _, t := range db.Trash {
				if visible(req, t) {
					items = append(items, t)
				}
			}
		})
		for _, item := range items {
			if err := os.RemoveAll(s.stored(item)); err != nil {
				return err
			}
			s.forget(item.ID)
		}
		s.record(req, "trash.empty", strconv.Itoa(len(items))+" item(s)", "Emptied Trash")
		writeJSON(w, 200, obj{"ok": true, "count": len(items)})
		return nil
	}))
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
