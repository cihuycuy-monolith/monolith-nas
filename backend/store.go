package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"sync"
	"time"
)

type preferences struct {
	Theme         string   `json:"theme"`
	Wallpaper     string   `json:"wallpaper"`
	WallpaperFit  string   `json:"wallpaperFit"`
	DockPosition  string   `json:"dockPosition"`
	DockAutoHide  bool     `json:"dockAutoHide"`
	ReducedMotion bool     `json:"reducedMotion"`
	InterfaceMode string   `json:"interfaceMode"`
	DockAppIDs    []string `json:"dockAppIds"`
}

func defaultPreferences() preferences {
	return preferences{Theme: "dark", Wallpaper: "obsidian", WallpaperFit: "cover", DockPosition: "bottom", InterfaceMode: "auto",
		DockAppIDs: []string{"finder", "photos", "videos", "music", "backup", "activity", "app_center", "settings", "trash"}}
}

type user struct {
	ID          string      `json:"id"`
	Username    string      `json:"username"`
	DisplayName string      `json:"displayName"`
	Role        string      `json:"role"`
	Disabled    bool        `json:"disabled"`
	Password    string      `json:"password"`
	QuotaBytes  int64       `json:"quotaBytes"`
	Avatar      string      `json:"avatar"`
	Folder      string      `json:"folder"` // nama folder di /DATA/Users (pengguna biasa)
	Preferences preferences `json:"preferences"`
	CreatedAt   string      `json:"createdAt"`
	UpdatedAt   string      `json:"updatedAt"`
}

const roleAdmin, roleStandard = "master_admin", "standard"

type sessionRow struct {
	UserID    string    `json:"userId"`
	CSRF      string    `json:"csrf"`
	IP        string    `json:"ip"`
	CreatedAt time.Time `json:"createdAt"`
	LastSeen  time.Time `json:"lastSeen"`
	Expires   time.Time `json:"expires"`
}

type trashItem struct {
	ID       string `json:"id"`
	UserID   string `json:"user_id"`
	Scope    string `json:"original_scope"`
	RelPath  string `json:"original_rel_path"`
	Filename string `json:"filename"`
	IsDir    int    `json:"is_dir"`
	Size     int64  `json:"size_bytes"`
	Mime     string `json:"mime_type"`
	DiskID   string `json:"original_disk_id,omitempty"`
	Stored   string `json:"trash_rel_name"`
	Deleted  string `json:"deleted_at"`
	OnDisk   bool   `json:"on_disk,omitempty"`
}

type logEntry struct {
	ID       int64  `json:"id"`
	UserID   string `json:"user_id"`
	Username string `json:"username"`
	Action   string `json:"action"`
	Target   string `json:"target"`
	Details  string `json:"details"`
	IP       string `json:"ip_address"`
	Created  string `json:"created_at"`
}

type database struct {
	Shares        []*share                     `json:"shares,omitempty"`
	SharePassword bool                         `json:"sharePassword,omitempty"`
	Users         []*user                      `json:"users"`
	Sessions      map[string]*sessionRow       `json:"sessions"` // kunci: hash token
	Settings      map[string]string            `json:"settings"`
	Trash         []trashItem                  `json:"trash"`
	Logs          []logEntry                   `json:"logs"`
	NextLog       int64                        `json:"nextLog"`
	Apps          []*installedApp              `json:"apps"`
	Catalogs      []*catalogSource             `json:"catalogs"`
	Backups       []*backupTask                `json:"backups"`
	Disks         map[string]diskConfig        `json:"disks"`           // kunci: UUID sistem berkas
	Views         map[string]map[string]string `json:"views,omitempty"` // tampilan per folder
}

const maxLogs = 2000

type store struct {
	mu   sync.Mutex
	path string
	db   database
}

func openStore(path string) (*store, error) {
	st := &store{path: path}
	raw, err := os.ReadFile(path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		return nil, err
	default:
		// Berkas rusak tidak boleh dianggap kosong: itu akan membuka wizard lagi.
		if err := json.Unmarshal(raw, &st.db); err != nil {
			return nil, err
		}
	}
	if st.db.Sessions == nil {
		st.db.Sessions = map[string]*sessionRow{}
	}
	if st.db.Settings == nil {
		st.db.Settings = map[string]string{"systemName": "MonolithOS", "language": "en-US"}
	}
	return st, nil
}

// view membaca data di bawah kunci.
func (st *store) view(read func(db *database)) {
	st.mu.Lock()
	defer st.mu.Unlock()
	read(&st.db)
}

// update mengubah data lalu menyimpannya secara atomik.
func (st *store) update(change func(db *database) error) error {
	st.mu.Lock()
	defer st.mu.Unlock()
	if err := change(&st.db); err != nil {
		return err
	}
	raw, err := json.Marshal(&st.db)
	if err != nil {
		return err
	}
	temp := st.path + ".tmp"
	file, err := os.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, writeErr := file.Write(raw)
	if err := errors.Join(writeErr, file.Sync(), file.Close()); err != nil {
		return err
	}
	return os.Rename(temp, st.path)
}

func (st *store) setting(key, fallback string) (value string) {
	st.view(func(db *database) { value = db.Settings[key] })
	if value == "" {
		return fallback
	}
	return value
}

func (db *database) userByID(id string) *user {
	for _, u := range db.Users {
		if u.ID == id {
			return u
		}
	}
	return nil
}

func (db *database) log(userID, username, action, target, details, ip string) {
	db.NextLog++
	db.Logs = append(db.Logs, logEntry{db.NextLog, userID, username, action, target, details, ip, now()})
	if len(db.Logs) > maxLogs {
		db.Logs = db.Logs[len(db.Logs)-maxLogs:]
	}
}

func now() string { return stamp(time.Now()) }

func stamp(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }
