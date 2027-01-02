package main

import (
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
)

// Folder tetap, mengikuti susunan data ZimaOS.
var (
	userFolders  = []string{"Documents", "Downloads", "Gallery", "Media"}
	adminFolders = []string{"AppData", "Documents", "Downloads", "Gallery", "Media", "Backup", "Users"}
	// Di akar data milik admin, nama ini tidak boleh dilihat atau disentuh.
	reservedFolders = []string{".monolith", "docker", "lost+found"}
)

// scopeBase: admin bekerja di seluruh /DATA, pengguna biasa di /DATA/Users/<nama>.
func (s *server) scopeBase(u user, scope string, disk ...string) (string, error) {
	if scope == "disk" {
		if u.Role != roleAdmin {
			return "", fail(403, "Access denied.")
		}
		for _, d := range mountedDisks() {
			if len(disk) > 0 && d["id"] == disk[0] && disk[0] != "" {
				return d["mountPoint"].(string), nil
			}
		}
		return "", fail(404, "That disk is not connected.")
	}
	if scope != "" && scope != "personal" {
		return "", fail(400, "Invalid storage scope.")
	}
	if u.Role == roleAdmin {
		return s.data, nil
	}
	if u.Folder == "" || !filepath.IsLocal(u.Folder) {
		return "", fail(403, "This account has no home folder.")
	}
	home := filepath.Join(s.data, "Users", u.Folder)
	for _, name := range userFolders {
		if err := os.MkdirAll(filepath.Join(home, name), 0o755); err != nil {
			return "", err
		}
	}
	return home, nil
}

func cleanRel(rel string) string {
	return strings.TrimPrefix(path.Clean("/"+strings.ReplaceAll(rel, "\\", "/")), "/")
}

// resolve mengubah jalur relatif menjadi jalur nyata di dalam base. Jalur yang
// keluar lewat ".." atau symlink, atau menuju folder milik sistem, ditolak.
func (s *server) resolve(base, rel string) (string, error) {
	denied := fail(403, "Access denied.")
	if parts := strings.Split(strings.ReplaceAll(rel, "\\", "/"), "/"); strings.ContainsRune(rel, 0) || slices.Contains(parts, "..") || slices.Contains(parts, trashFolder) {
		return "", denied
	}
	clean := cleanRel(rel)
	full := filepath.Join(base, filepath.FromSlash(clean))
	// Periksa leluhur terdalam yang sudah ada, setelah semua symlink diikuti.
	probe := full
	for {
		real, err := filepath.EvalSymlinks(probe)
		if err == nil {
			if !within(base, real) || s.isReserved(real) {
				return "", denied
			}
			return full, nil
		}
		if !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
			return "", err
		}
		if info, err := os.Lstat(probe); err == nil && info.Mode()&fs.ModeSymlink != 0 {
			return "", denied // symlink yang menunjuk ke tempat kosong
		}
		probe = filepath.Dir(probe)
	}
}

func within(base, target string) bool {
	rel, err := filepath.Rel(base, target)
	return err == nil && (rel == "." || filepath.IsLocal(rel))
}

func (s *server) isReserved(real string) bool {
	rel, err := filepath.Rel(s.data, real)
	if err != nil {
		return false
	}
	first, _, _ := strings.Cut(filepath.ToSlash(rel), "/")
	return slices.Contains(reservedFolders, first)
}

// permanent: folder bawaan tidak boleh diganti nama, dipindah, atau dihapus.
func permanent(u user, rel string) bool {
	rel = cleanRel(rel)
	if rel == "" {
		return true
	}
	list := userFolders
	if u.Role == roleAdmin {
		list = adminFolders
		if parts := strings.Split(rel, "/"); parts[0] == "Users" && len(parts) == 2 {
			return true // folder rumah pengguna dikelola lewat menu Users
		}
	}
	return slices.Contains(list, rel)
}

// lockedIn: folder bawaan hanya terkunci di penyimpanan sistem, tidak di disk lain.
func lockedIn(u user, scope, rel string) bool {
	return cleanRel(rel) == "" || scope != "disk" && permanent(u, rel)
}

func cleanName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" || name == "." || name == ".." || len(name) > 255 {
		return "", fail(400, "Invalid file or folder name.")
	}
	if strings.ContainsAny(name, "/\\:\x00") {
		return "", fail(400, "Name cannot contain slashes, colons, or null bytes.")
	}
	return name, nil
}

func cleanUploadPath(raw string) (string, error) {
	var parts []string
	for part := range strings.SplitSeq(strings.ReplaceAll(raw, "\\", "/"), "/") {
		if part == "" {
			continue
		}
		name, err := cleanName(part)
		if err != nil {
			return "", err
		}
		parts = append(parts, name)
	}
	if len(parts) == 0 {
		return "", fail(400, "Upload path cannot be empty.")
	}
	return strings.Join(parts, "/"), nil
}

// unique menambahkan " (n)" sampai nama belum dipakai.
func unique(target string) string {
	if _, err := os.Lstat(target); err != nil {
		return target
	}
	ext := filepath.Ext(target)
	stem := strings.TrimSuffix(target, ext)
	for i := 1; ; i++ {
		candidate := stem + " (" + strconv.Itoa(i) + ")" + ext
		if _, err := os.Lstat(candidate); err != nil {
			return candidate
		}
	}
}

func dirSize(root string) (total int64) {
	filepath.WalkDir(root, func(_ string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			if info, err := d.Info(); err == nil {
				total += info.Size()
			}
		}
		return nil
	})
	return
}

func diskUsage(dir string) (total, free int64) {
	var st syscall.Statfs_t
	if syscall.Statfs(dir, &st) != nil {
		return 0, 0
	}
	return int64(st.Blocks) * int64(st.Bsize), int64(st.Bavail) * int64(st.Bsize)
}

// room memastikan disk dan kuota pengguna masih cukup untuk incoming byte.
func (s *server) room(u user, incoming int64) error {
	if _, free := diskUsage(s.data); incoming > 0 && incoming > free {
		return fail(507, "Insufficient disk space on host volume.")
	}
	if u.Role == roleAdmin || u.QuotaBytes <= 0 {
		return nil
	}
	home, err := s.scopeBase(u, "personal")
	if err != nil {
		return err
	}
	if dirSize(home)+s.trashUsage(u.ID)+incoming > u.QuotaBytes {
		return fail(507, "Personal storage quota exceeded.")
	}
	return nil
}

// Ruang yang selalu disisakan agar sistem tetap bisa menulis.
const diskReserve = 256 << 20

// trashUsage: sampah di /DATA tetap memakai jatah pemiliknya.
func (s *server) trashUsage(userID string) (total int64) {
	s.store.view(func(db *database) {
		for _, t := range db.Trash {
			if t.UserID == userID && !t.OnDisk {
				total += t.Size
			}
		}
	})
	return
}

// uploadLimit adalah byte terbanyak yang boleh ditulis satu unggahan.
func (s *server) uploadLimit(u user, base, tempDir string) (int64, error) {
	total, free := diskUsage(tempDir)
	limit := free - min(diskReserve, total/20)
	full := fail(507, "Insufficient disk space on host volume.")
	if u.Role != roleAdmin && u.QuotaBytes > 0 {
		if left := u.QuotaBytes - dirSize(base) - s.trashUsage(u.ID); left < limit {
			limit, full = left, fail(507, "Personal storage quota exceeded.")
		}
	}
	if limit < 0 {
		return 0, full
	}
	return limit, full
}
