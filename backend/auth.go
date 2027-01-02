package main

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	cookieName   = "monolith_session"
	sessionLife  = 7 * 24 * time.Hour
	pbkdfRounds  = 600_000
	wrongAccount = "Incorrect username or password."
)

var usernameRe = regexp.MustCompile(`^[a-zA-Z0-9._-]{2,32}$`)

// hashSlots membatasi hashing bersamaan agar tidak menghabiskan CPU.
var hashSlots = make(chan struct{}, 2)

func derive(password string, salt []byte, rounds int) []byte {
	hashSlots <- struct{}{}
	defer func() { <-hashSlots }()
	key, err := pbkdf2.Key(sha256.New, password, salt, rounds, 32)
	if err != nil {
		panic(err)
	}
	return key
}

func random(n int) []byte {
	b := make([]byte, n)
	rand.Read(b)
	return b
}

func token(n int) string { return base64.RawURLEncoding.EncodeToString(random(n)) }

func newID() string { return hex.EncodeToString(random(16)) }

func hashPassword(password string) string {
	salt := random(16)
	return "pbkdf2$" + strconv.Itoa(pbkdfRounds) + "$" + hex.EncodeToString(salt) + "$" + hex.EncodeToString(derive(password, salt, pbkdfRounds))
}

func verifyPassword(password, stored string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 4 || len(password) > 128 {
		return false
	}
	rounds, err1 := strconv.Atoi(parts[1])
	salt, err2 := hex.DecodeString(parts[2])
	want, err3 := hex.DecodeString(parts[3])
	if err1 != nil || err2 != nil || err3 != nil {
		return false
	}
	return subtle.ConstantTimeCompare(derive(password, salt, rounds), want) == 1
}

func checkStrength(password string) error {
	if len(password) < 8 {
		return fail(400, "Password must be at least 8 characters long.")
	}
	if len(password) > 128 {
		return fail(400, "Password must be 128 characters or fewer.")
	}
	return nil
}

type limiter struct {
	mu   sync.Mutex
	hits map[string][]time.Time
}

func newLimiter() *limiter { return &limiter{hits: map[string][]time.Time{}} }

func (l *limiter) allow(key string, max int, window time.Duration) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	cut := time.Now().Add(-window)
	recent := l.hits[key][:0]
	for _, t := range l.hits[key] {
		if t.After(cut) {
			recent = append(recent, t)
		}
	}
	if len(recent) >= max {
		l.hits[key] = recent
		return false
	}
	if len(l.hits) > 10000 {
		clear(l.hits)
	}
	l.hits[key] = append(recent, time.Now())
	return true
}

func (l *limiter) reset(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.hits, key)
}

// clientIP sengaja mengabaikan X-Forwarded-For: tidak ada proxy di depan layanan.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	return err == nil && strings.EqualFold(u.Host, r.Host)
}

func tokenHash(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func setCookie(w http.ResponseWriter, r *http.Request, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: value, Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode,
		Secure: r.TLS != nil, MaxAge: maxAge})
}

// request membawa pengguna yang sudah diverifikasi.
type request struct {
	user      user // salinan
	csrf      string
	tokenHash string
	ip        string
}

func (s *server) session(r *http.Request) (*request, bool) {
	cookie, err := r.Cookie(cookieName)
	if err != nil || cookie.Value == "" {
		return nil, false
	}
	hash := tokenHash(cookie.Value)
	var found *request
	s.store.view(func(db *database) {
		row := db.Sessions[hash]
		if row == nil || time.Now().After(row.Expires) {
			return
		}
		if u := db.userByID(row.UserID); u != nil && !u.Disabled {
			row.LastSeen = time.Now()
			found = &request{user: *u, csrf: row.CSRF, tokenHash: hash, ip: clientIP(r)}
		}
	})
	return found, found != nil
}

type handlerFunc func(w http.ResponseWriter, r *http.Request, req *request) error

// authed mewajibkan sesi, dan untuk perubahan juga token CSRF serta asal yang sama.
func (s *server) authed(next handlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		req, ok := s.session(r)
		if !ok {
			writeJSON(w, 401, obj{"error": "Authentication required."})
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			if !sameOrigin(r) || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-CSRF-Token")), []byte(req.csrf)) != 1 {
				writeJSON(w, 403, obj{"error": "Invalid CSRF token."})
				return
			}
		}
		if err := next(w, r, req); err != nil {
			writeError(w, err)
		}
	}
}

func (s *server) admin(next handlerFunc) http.HandlerFunc {
	return s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		if req.user.Role != roleAdmin {
			return fail(403, "Administrator privileges required.")
		}
		return next(w, r, req)
	})
}

func (s *server) record(req *request, action, target, details string) {
	s.store.update(func(db *database) error {
		db.log(req.user.ID, req.user.Username, action, target, details, req.ip)
		return nil
	})
}

func (s *server) setupRequired() (required bool) {
	s.store.view(func(db *database) { required = len(db.Users) == 0 })
	return
}

// startSession dipanggil di dalam update().
func startSession(db *database, userID, ip string) (raw, csrf string) {
	for hash, row := range db.Sessions {
		if time.Now().After(row.Expires) {
			delete(db.Sessions, hash)
		}
	}
	raw, csrf = token(32), token(24)
	t := time.Now()
	db.Sessions[tokenHash(raw)] = &sessionRow{UserID: userID, CSRF: csrf, IP: ip, CreatedAt: t, LastSeen: t, Expires: t.Add(sessionLife)}
	return
}

func dropSessions(db *database, userID, except string) {
	for hash, row := range db.Sessions {
		if row.UserID == userID && hash != except {
			delete(db.Sessions, hash)
		}
	}
}

func (s *server) signedIn(w http.ResponseWriter, r *http.Request, status int, u user, raw, csrf string) {
	setCookie(w, r, raw, int(sessionLife.Seconds()))
	writeJSON(w, status, obj{"user": s.safeUser(u), "csrfToken": csrf,
		"systemName": s.store.setting("systemName", "MonolithOS"), "language": s.store.setting("language", "en-US")})
}

func (s *server) authRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/auth/status", func(w http.ResponseWriter, r *http.Request) {
		out := obj{"setupRequired": s.setupRequired(), "authenticated": false, "user": nil, "csrfToken": nil,
			"systemName": s.store.setting("systemName", "MonolithOS"), "language": s.store.setting("language", "en-US"),
			"version": version, "installerDownloadAvailable": false}
		if req, ok := s.session(r); ok {
			out["authenticated"], out["user"], out["csrfToken"] = true, s.safeUser(req.user), req.csrf
		}
		writeJSON(w, 200, out)
	})

	// anonymous memeriksa permintaan yang belum punya sesi (wizard dan login).
	anonymous := func(name string, max int, next func(w http.ResponseWriter, r *http.Request) error) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if !sameOrigin(r) || r.Header.Get("X-Requested-With") != "MONOLITH" {
				writeJSON(w, 403, obj{"error": "Origin verification failed."})
				return
			}
			if !s.limits.allow(name+":"+clientIP(r), max, 15*time.Minute) {
				w.Header().Set("Retry-After", "900")
				writeJSON(w, 429, obj{"error": "Too many attempts. Try again later."})
				return
			}
			if err := next(w, r); err != nil {
				writeError(w, err)
			}
		}
	}

	mux.HandleFunc("POST /api/auth/setup", anonymous("setup", 10, func(w http.ResponseWriter, r *http.Request) error {
		var in struct{ Username, DisplayName, Password, ConfirmPassword, SystemName string }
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
		if in.Password != in.ConfirmPassword {
			return fail(400, "Passwords do not match.")
		}
		u := user{ID: newID(), Username: name, DisplayName: clip(in.DisplayName, 64, name), Role: roleAdmin,
			Password: hashPassword(in.Password), Preferences: defaultPreferences(), CreatedAt: now(), UpdatedAt: now()}
		var raw, csrf string
		err := s.store.update(func(db *database) error {
			if len(db.Users) > 0 {
				return fail(403, "Initial setup has already been completed.")
			}
			db.Users = append(db.Users, &u)
			db.Settings["systemName"] = clip(in.SystemName, 48, "MonolithOS")
			raw, csrf = startSession(db, u.ID, clientIP(r))
			db.log(u.ID, u.Username, "system.setup", u.Username, "Master Administrator account initialized", clientIP(r))
			return nil
		})
		if err != nil {
			return err
		}
		s.signedIn(w, r, 201, u, raw, csrf)
		return nil
	}))

	mux.HandleFunc("POST /api/auth/login", anonymous("login", 60, func(w http.ResponseWriter, r *http.Request) error {
		var in struct{ Username, Password string }
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		// Dihitung per akun: masuk dengan akun sendiri tidak membuka lagi tebakan ke akun lain.
		attempt := "login-user:" + clientIP(r) + ":" + strings.ToLower(clip(in.Username, 64, ""))
		if !s.limits.allow(attempt, 12, 15*time.Minute) {
			w.Header().Set("Retry-After", "900")
			return fail(429, "Too many attempts. Try again later.")
		}
		var u user
		s.store.view(func(db *database) {
			for _, candidate := range db.Users {
				if strings.EqualFold(candidate.Username, strings.TrimSpace(in.Username)) {
					u = *candidate
				}
			}
		})
		stored := u.Password
		if u.ID == "" { // samakan waktu untuk akun yang tidak ada
			stored = "pbkdf2$" + strconv.Itoa(pbkdfRounds) + "$00$00"
		}
		if !verifyPassword(in.Password, stored) || u.ID == "" {
			if u.ID != "" {
				s.record(&request{user: u, ip: clientIP(r)}, "auth.failed", u.Username, "Incorrect password attempt")
			}
			return fail(401, wrongAccount)
		}
		if u.Disabled {
			return fail(403, "Access denied.")
		}
		s.limits.reset(attempt)
		var raw, csrf string
		if err := s.store.update(func(db *database) error {
			raw, csrf = startSession(db, u.ID, clientIP(r))
			db.log(u.ID, u.Username, "auth.login", u.Username, "Signed in to MonolithOS", clientIP(r))
			return nil
		}); err != nil {
			return err
		}
		s.signedIn(w, r, 200, u, raw, csrf)
		return nil
	}))

	mux.HandleFunc("POST /api/auth/logout", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		if err := s.store.update(func(db *database) error {
			delete(db.Sessions, req.tokenHash)
			db.log(req.user.ID, req.user.Username, "auth.logout", req.user.Username, "Signed out", req.ip)
			return nil
		}); err != nil {
			return err
		}
		setCookie(w, r, "", -1)
		writeJSON(w, 200, obj{"ok": true})
		return nil
	}))

	mux.HandleFunc("POST /api/auth/change-password", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in struct{ CurrentPassword, NewPassword, ConfirmPassword string }
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		if in.NewPassword != in.ConfirmPassword {
			return fail(400, "New passwords do not match.")
		}
		if err := checkStrength(in.NewPassword); err != nil {
			return err
		}
		if !s.limits.allow("password:"+req.user.ID, 10, 15*time.Minute) {
			return fail(429, "Too many attempts. Try again later.")
		}
		if !verifyPassword(in.CurrentPassword, req.user.Password) {
			return fail(401, "Incorrect current password.")
		}
		hash := hashPassword(in.NewPassword)
		if err := s.store.update(func(db *database) error {
			if u := db.userByID(req.user.ID); u != nil {
				u.Password, u.UpdatedAt = hash, now()
			}
			dropSessions(db, req.user.ID, req.tokenHash)
			db.log(req.user.ID, req.user.Username, "auth.password_change", req.user.Username, "Account password updated", req.ip)
			return nil
		}); err != nil {
			return err
		}
		writeJSON(w, 200, obj{"ok": true})
		return nil
	}))
}

// resetPassword dipakai dari layar konsol bila sandi web terlupa.
func (s *server) resetPassword(username string) (string, error) {
	password := token(9)
	hash := hashPassword(password)
	err := s.store.update(func(db *database) error {
		for _, u := range db.Users {
			if strings.EqualFold(u.Username, username) {
				u.Password, u.Disabled, u.UpdatedAt = hash, false, now()
				dropSessions(db, u.ID, "")
				db.log(u.ID, u.Username, "auth.password_reset", u.Username, "Password reset from console", "console")
				return nil
			}
		}
		return fail(404, "pengguna tidak ditemukan")
	})
	return password, err
}

func clip(value string, max int, fallback string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return fallback
	}
	if r := []rune(value); len(r) > max {
		return string(r[:max])
	}
	return value
}
