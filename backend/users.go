package main

import (
	"bytes"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"
)

type safeUser struct {
	ID          string      `json:"id"`
	Username    string      `json:"username"`
	DisplayName string      `json:"displayName"`
	Role        string      `json:"role"`
	Disabled    bool        `json:"disabled"`
	QuotaBytes  int64       `json:"quotaBytes"`
	UsedBytes   *int64      `json:"usedBytes,omitempty"`
	AvatarURL   *string     `json:"avatarUrl"`
	HomeScope   string      `json:"homeScope"`
	HomeDisk    string      `json:"homeDiskId"`
	HomeParent  string      `json:"homeParentPath"`
	HomeFolder  string      `json:"homeFolderName"`
	Location    string      `json:"storageLocationLabel,omitempty"`
	Preferences preferences `json:"preferences"`
	CreatedAt   string      `json:"createdAt"`
	UpdatedAt   string      `json:"updatedAt"`
}

func avatarURL(u user) *string {
	if u.Avatar == "" {
		return nil
	}
	value := "/api/users/avatar/" + u.ID + "?v=" + u.Avatar
	return &value
}

func (s *server) safeUser(u user) safeUser {
	return safeUser{ID: u.ID, Username: u.Username, DisplayName: u.DisplayName, Role: u.Role, Disabled: u.Disabled,
		QuotaBytes: u.QuotaBytes, AvatarURL: avatarURL(u), HomeScope: "personal", HomeFolder: u.Folder,
		Preferences: u.Preferences, CreatedAt: u.CreatedAt, UpdatedAt: u.UpdatedAt}
}

func (s *server) users() (out []user) {
	s.store.view(func(db *database) {
		for _, u := range db.Users {
			out = append(out, *u)
		}
	})
	return
}

// homeFolderName membuat nama folder yang aman dan belum dipakai.
func (s *server) homeFolderName(display, username string) string {
	clean := strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || strings.ContainsRune(" ._-", r) {
			return r
		}
		return -1
	}, display)
	clean = strings.Trim(clip(clean, 48, ""), " .")
	if clean == "" {
		clean = username
	}
	return filepath.Base(unique(filepath.Join(s.data, "Users", clean)))
}

func gigabytes(gb float64) int64 {
	return int64(max(0, min(gb, 1<<20)) * (1 << 30))
}

// readImage menerima satu gambar (JPG, PNG, WEBP) dan memeriksa isinya.
func readImage(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, string, error) {
	r.Body = http.MaxBytesReader(w, r.Body, limit+1<<16)
	reader, err := r.MultipartReader()
	if err != nil {
		return nil, "", fail(400, "Invalid upload.")
	}
	for {
		part, err := reader.NextPart()
		if err != nil {
			return nil, "", fail(400, "No image was uploaded.")
		}
		if part.FileName() == "" {
			continue
		}
		data, err := io.ReadAll(io.LimitReader(part, limit+1))
		if err != nil || int64(len(data)) > limit {
			return nil, "", fail(400, "Image is too large.")
		}
		switch {
		case bytes.HasPrefix(data, []byte("\x89PNG")):
			return data, ".png", nil
		case bytes.HasPrefix(data, []byte{0xff, 0xd8, 0xff}):
			return data, ".jpg", nil
		case len(data) > 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
			return data, ".webp", nil
		}
		return nil, "", fail(400, "Image must be JPG, PNG, or WEBP.")
	}
}

func (s *server) setAvatar(w http.ResponseWriter, r *http.Request, req *request, id string) error {
	name := ""
	if r.Method == http.MethodPost {
		data, ext, err := readImage(w, r, 5<<20)
		if err != nil {
			return err
		}
		name = newID() + ext
		if err := os.WriteFile(filepath.Join(s.avatarDir(), name), data, 0o600); err != nil {
			return err
		}
	}
	var updated user
	err := s.store.update(func(db *database) error {
		u := db.userByID(id)
		if u == nil {
			return fail(404, "User not found.")
		}
		if u.Avatar != "" {
			os.Remove(filepath.Join(s.avatarDir(), filepath.Base(u.Avatar)))
		}
		u.Avatar, u.UpdatedAt = name, now()
		updated = *u
		db.log(req.user.ID, req.user.Username, "user.avatar_update", u.Username, "Updated profile photo", req.ip)
		return nil
	})
	if err != nil {
		return err
	}
	status := 200
	if r.Method == http.MethodPost {
		status = 201
	}
	writeJSON(w, status, obj{"user": s.safeUser(updated)})
	return nil
}

type userInput struct {
	Username, DisplayName, Password, Role string
	Disabled                              *bool
	QuotaGb                               any
}

func quotaValue(v any) float64 {
	number, _ := v.(float64)
	return number
}

// otherAdmin: apakah masih ada admin aktif selain id.
func otherAdmin(db *database, id string) bool {
	return slices.ContainsFunc(db.Users, func(u *user) bool { return u.ID != id && u.Role == roleAdmin && !u.Disabled })
}

func (s *server) userRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/users/avatar/{id}", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		for _, u := range s.users() {
			if u.ID == r.PathValue("id") && u.Avatar != "" {
				return sendFile(w, r, filepath.Join(s.avatarDir(), filepath.Base(u.Avatar)), mimeOf(u.Avatar), "")
			}
		}
		return fail(404, "Profile photo not found.")
	}))
	for _, method := range []string{"POST", "DELETE"} {
		mux.HandleFunc(method+" /api/users/me/avatar", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
			return s.setAvatar(w, r, req, req.user.ID)
		}))
		mux.HandleFunc(method+" /api/users/{id}/avatar", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
			return s.setAvatar(w, r, req, r.PathValue("id"))
		}))
	}

	mux.HandleFunc("PATCH /api/users/me/profile", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in userInput
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		if strings.TrimSpace(in.DisplayName) == "" {
			return fail(400, "Display name is required.")
		}
		var updated user
		if err := s.store.update(func(db *database) error {
			u := db.userByID(req.user.ID)
			if u == nil {
				return fail(404, "User not found.")
			}
			u.DisplayName, u.UpdatedAt = clip(in.DisplayName, 64, u.DisplayName), now()
			updated = *u
			db.log(u.ID, u.Username, "user.profile_update", u.Username, "Updated display name", req.ip)
			return nil
		}); err != nil {
			return err
		}
		writeJSON(w, 200, obj{"user": s.safeUser(updated)})
		return nil
	}))

	mux.HandleFunc("GET /api/users/storage-targets", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		total, free := diskUsage(s.data)
		writeJSON(w, 200, obj{"targets": []obj{{"key": "personal", "scope": "personal", "diskId": "", "label": "System Storage",
			"fsType": "DATA", "mountPoint": filepath.Join(s.data, "Users"), "totalBytes": total, "freeBytes": free}}})
		return nil
	}))
	mux.HandleFunc("GET /api/users/storage-folders", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		writeJSON(w, 200, obj{"currentPath": "", "folders": []any{}})
		return nil
	}))

	mux.HandleFunc("GET /api/users/list", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		out := []safeUser{}
		for _, u := range s.users() {
			view := s.safeUser(u)
			used := int64(0)
			if home, err := s.scopeBase(u, "personal"); err == nil {
				used = dirSize(home)
			}
			view.UsedBytes, view.Location = &used, "System"
			if u.Role == roleStandard {
				view.Location = "System / Users / " + u.Folder
			}
			out = append(out, view)
		}
		writeJSON(w, 200, obj{"users": out})
		return nil
	}))

	mux.HandleFunc("POST /api/users/create", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in userInput
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		name := strings.TrimSpace(in.Username)
		if !usernameRe.MatchString(name) {
			return fail(400, "Username must be 2–32 characters (letters, numbers, ., _, -).")
		}
		if err := checkStrength(in.Password); err != nil {
			return err
		}
		u := user{ID: newID(), Username: name, DisplayName: clip(in.DisplayName, 64, name), Role: roleStandard,
			Password: hashPassword(in.Password), QuotaBytes: gigabytes(quotaValue(in.QuotaGb)),
			Preferences: defaultPreferences(), CreatedAt: now(), UpdatedAt: now()}
		if in.Role == roleAdmin {
			u.Role = roleAdmin
		}
		if err := s.store.update(func(db *database) error {
			if slices.ContainsFunc(db.Users, func(o *user) bool { return strings.EqualFold(o.Username, name) }) {
				return fail(409, "Username already exists.")
			}
			if u.Role == roleStandard {
				u.Folder = s.homeFolderName(u.DisplayName, name)
				if err := os.MkdirAll(filepath.Join(s.data, "Users", u.Folder), 0o755); err != nil {
					return err
				}
			}
			db.Users = append(db.Users, &u)
			db.log(req.user.ID, req.user.Username, "user.create", name, "Role: "+u.Role, req.ip)
			return nil
		}); err != nil {
			return err
		}
		if _, err := s.scopeBase(u, "personal"); err != nil {
			return err
		}
		writeJSON(w, 201, obj{"user": s.safeUser(u)})
		return nil
	}))

	mux.HandleFunc("PATCH /api/users/{id}", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in userInput
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		hash := ""
		if in.Password != "" {
			if err := checkStrength(in.Password); err != nil {
				return err
			}
			hash = hashPassword(in.Password)
		}
		var updated user
		if err := s.store.update(func(db *database) error {
			u := db.userByID(r.PathValue("id"))
			if u == nil {
				return fail(404, "User not found.")
			}
			next := *u
			next.DisplayName = clip(in.DisplayName, 64, u.DisplayName)
			if in.Role == roleAdmin || in.Role == roleStandard {
				next.Role = in.Role
			}
			if in.Disabled != nil {
				next.Disabled = *in.Disabled
			}
			if in.QuotaGb != nil {
				next.QuotaBytes = gigabytes(quotaValue(in.QuotaGb))
			}
			if u.Role == roleAdmin && (next.Role != roleAdmin || next.Disabled) && !otherAdmin(db, u.ID) {
				return fail(400, "Cannot disable or demote the last active Master Administrator.")
			}
			if next.Role == roleStandard && next.Folder == "" {
				next.Folder = s.homeFolderName(next.DisplayName, next.Username)
				if err := os.MkdirAll(filepath.Join(s.data, "Users", next.Folder), 0o755); err != nil {
					return err
				}
			}
			if hash != "" {
				next.Password = hash
			}
			next.UpdatedAt = now()
			*u, updated = next, next
			if next.Disabled || hash != "" || in.Role != "" {
				dropSessions(db, u.ID, req.tokenHash)
			}
			db.log(req.user.ID, req.user.Username, "user.update", u.Username, "Updated account settings", req.ip)
			return nil
		}); err != nil {
			return err
		}
		writeJSON(w, 200, obj{"user": s.safeUser(updated)})
		return nil
	}))

	mux.HandleFunc("DELETE /api/users/{id}", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		id := r.PathValue("id")
		if id == req.user.ID {
			return fail(400, "You cannot delete your own active account.")
		}
		if err := s.store.update(func(db *database) error {
			u := db.userByID(id)
			if u == nil {
				return fail(404, "User not found.")
			}
			if u.Role == roleAdmin && !otherAdmin(db, id) {
				return fail(400, "Cannot delete the last Master Administrator.")
			}
			db.log(req.user.ID, req.user.Username, "user.delete", u.Username, "Account removed (personal files preserved on disk)", req.ip)
			if u.Avatar != "" {
				os.Remove(filepath.Join(s.avatarDir(), filepath.Base(u.Avatar)))
			}
			dropSessions(db, id, "")
			db.Users = slices.DeleteFunc(db.Users, func(o *user) bool { return o.ID == id })
			return nil
		}); err != nil {
			return err
		}
		writeJSON(w, 200, obj{"ok": true})
		return nil
	}))
}
