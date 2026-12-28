package main

import (
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

var languages = []string{"en-US", "id", "fr", "de", "ja", "zh", "ko", "hi", "ar", "ms", "es", "pt"}

func oneOf(value *string, fallback string, allowed ...string) string {
	if value != nil && slices.Contains(allowed, *value) {
		return *value
	}
	return fallback
}

type preferenceInput struct {
	Theme, Wallpaper, WallpaperFit, DockPosition, InterfaceMode *string
	DockAutoHide, ReducedMotion                                 *bool
	DockAppIDs                                                  *[]string
}

func merge(p preferences, in preferenceInput) preferences {
	p.Theme = oneOf(in.Theme, p.Theme, "light", "dark", "system")
	p.WallpaperFit = oneOf(in.WallpaperFit, p.WallpaperFit, "cover", "contain", "center")
	p.DockPosition = oneOf(in.DockPosition, p.DockPosition, "bottom", "left", "right")
	p.InterfaceMode = oneOf(in.InterfaceMode, p.InterfaceMode, "auto", "desktop", "tablet", "mobile")
	if in.Wallpaper != nil && *in.Wallpaper != "" && len(*in.Wallpaper) < 300 {
		p.Wallpaper = *in.Wallpaper
	}
	if in.DockAutoHide != nil {
		p.DockAutoHide = *in.DockAutoHide
	}
	if in.ReducedMotion != nil {
		p.ReducedMotion = *in.ReducedMotion
	}
	if in.DockAppIDs != nil {
		ids := []string{}
		for _, id := range *in.DockAppIDs {
			if id = strings.TrimSpace(id); id != "" && len(id) <= 96 && len(ids) < 64 && !slices.Contains(ids, id) {
				ids = append(ids, id)
			}
		}
		p.DockAppIDs = ids
	}
	return p
}

func (s *server) allSettings() (out map[string]string) {
	s.store.view(func(db *database) { out = maps.Clone(db.Settings) })
	return
}

func (s *server) setPreferences(id string, change func(preferences) preferences) (out preferences, err error) {
	err = s.store.update(func(db *database) error {
		u := db.userByID(id)
		if u == nil {
			return fail(404, "User not found.")
		}
		u.Preferences, u.UpdatedAt = change(u.Preferences), now()
		out = u.Preferences
		return nil
	})
	return
}

func (s *server) settingsRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/settings", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		writeJSON(w, 200, obj{"system": s.allSettings(), "preferences": req.user.Preferences})
		return nil
	}))

	mux.HandleFunc("PATCH /api/settings/user", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in preferenceInput
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		out, err := s.setPreferences(req.user.ID, func(p preferences) preferences { return merge(p, in) })
		if err != nil {
			return err
		}
		writeJSON(w, 200, obj{"preferences": out})
		return nil
	}))

	mux.HandleFunc("PATCH /api/settings/system", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in struct {
			SystemName, Language string
			DefaultQuotaGb       *float64
		}
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		if in.Language != "" && !slices.Contains(languages, in.Language) {
			return fail(400, "Unsupported language selection.")
		}
		if err := s.store.update(func(db *database) error {
			if name := clip(in.SystemName, 48, ""); name != "" {
				db.Settings["systemName"] = name
			}
			if in.Language != "" {
				db.Settings["language"] = in.Language
			}
			if in.DefaultQuotaGb != nil {
				db.Settings["defaultQuotaGb"] = strconv.Itoa(int(max(0, *in.DefaultQuotaGb)))
			}
			db.log(req.user.ID, req.user.Username, "settings.system", "System Settings", "Updated global NAS configuration", req.ip)
			return nil
		}); err != nil {
			return err
		}
		writeJSON(w, 200, obj{"system": s.allSettings()})
		return nil
	}))

	mux.HandleFunc("POST /api/settings/wallpaper", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		data, ext, err := readImage(w, r, 20<<20)
		if err != nil {
			return err
		}
		// Satu wallpaper unggahan per pengguna, agar tidak menumpuk.
		dir := filepath.Join(s.wallpaperDir(), req.user.ID)
		if err := os.RemoveAll(dir); err != nil {
			return err
		}
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
		name := newID() + ext
		if err := os.WriteFile(filepath.Join(dir, name), data, 0o600); err != nil {
			return err
		}
		url := "/api/settings/wallpaper/" + req.user.ID + "/" + name
		out, err := s.setPreferences(req.user.ID, func(p preferences) preferences { p.Wallpaper = url; return p })
		if err != nil {
			return err
		}
		writeJSON(w, 201, obj{"wallpaper": url, "preferences": out})
		return nil
	}))

	mux.HandleFunc("GET /api/settings/wallpaper/{user}/{file}", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		owner, name := r.PathValue("user"), r.PathValue("file")
		if owner != req.user.ID && req.user.Role != roleAdmin {
			return fail(403, "Access denied.")
		}
		if owner != filepath.Base(owner) || name != filepath.Base(name) || strings.HasPrefix(owner, ".") {
			return fail(404, "Wallpaper not found.")
		}
		return sendFile(w, r, filepath.Join(s.wallpaperDir(), owner, name), mimeOf(name), "")
	}))
}
