package main

// Pilihan tampilan (grid atau list) diingat per folder dan per pengguna.

import "net/http"

const viewLimit = 3000

func (s *server) viewRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/files/views", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		views := map[string]string{}
		s.store.view(func(db *database) {
			for key, value := range db.Views[req.user.ID] {
				views[key] = value
			}
		})
		writeJSON(w, 200, obj{"views": views})
		return nil
	}))
	mux.HandleFunc("PUT /api/files/views", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in struct{ Key, View string }
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		if in.Key == "" || len(in.Key) > 1024 || (in.View != "grid" && in.View != "list") {
			return fail(400, "Invalid view setting.")
		}
		if err := s.store.update(func(db *database) error {
			if db.Views == nil {
				db.Views = map[string]map[string]string{}
			}
			mine := db.Views[req.user.ID]
			if mine == nil {
				mine = map[string]string{}
				db.Views[req.user.ID] = mine
			}
			if len(mine) >= viewLimit {
				clear(mine)
			}
			mine[in.Key] = in.View
			return nil
		}); err != nil {
			return err
		}
		writeJSON(w, 200, obj{"ok": true})
		return nil
	}))
}
