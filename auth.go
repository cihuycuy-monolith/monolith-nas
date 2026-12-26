package main

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"time"
)

const (
	pbkdfIter   = 600_000
	idleTimeout = time.Hour
	maxLifetime = 12 * time.Hour
	maxSessions = 20
	maxFails    = 5
	failWindow  = 15 * time.Minute
)

var userRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{3,32}$`)

var errBusy = errors.New("server sibuk")

type session struct{ created, seen time.Time }

type attempts struct {
	n     int
	since time.Time
}

type auth struct {
	mu         sync.Mutex
	sessions   map[[32]byte]*session
	fails      map[string]*attempts
	hashSlots  chan struct{} // membatasi CPU untuk hashing
	setupToken string
}

func newAuth() *auth {
	return &auth{sessions: map[[32]byte]*session{}, fails: map[string]*attempts{}, hashSlots: make(chan struct{}, 2)}
}

func (a *auth) hash(pw string, salt []byte, iter int) ([]byte, error) {
	select {
	case a.hashSlots <- struct{}{}:
	case <-time.After(5 * time.Second):
		return nil, errBusy
	}
	defer func() { <-a.hashSlots }()
	return pbkdf2.Key(sha256.New, pw, salt, iter, 32)
}

// attempt mencatat percobaan SEBELUM diproses, agar permintaan paralel tidak lolos.
func (a *auth) attempt(ip string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	for k, v := range a.fails {
		if now.Sub(v.since) > failWindow {
			delete(a.fails, k)
		}
	}
	v := a.fails[ip]
	if v == nil {
		if len(a.fails) >= 10_000 {
			// Buang entri tertua; menolak di sini akan mengunci admin asli.
			var old string
			var t time.Time
			for k, f := range a.fails {
				if t.IsZero() || f.since.Before(t) {
					old, t = k, f.since
				}
			}
			delete(a.fails, old)
		}
		v = &attempts{since: now}
		a.fails[ip] = v
	}
	if v.n >= maxFails {
		return false
	}
	v.n++
	return true
}

func (a *auth) forgive(ip string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.fails, ip)
}

func (a *auth) newSession() string {
	tok := rand.Text()
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.sessions) >= maxSessions {
		var oldest [32]byte
		var t time.Time
		for k, s := range a.sessions {
			if t.IsZero() || s.seen.Before(t) {
				oldest, t = k, s.seen
			}
		}
		delete(a.sessions, oldest)
	}
	now := time.Now()
	a.sessions[sha256.Sum256([]byte(tok))] = &session{now, now}
	return tok
}

func (a *auth) valid(tok string) bool {
	k := sha256.Sum256([]byte(tok))
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.sessions[k]
	if s == nil {
		return false
	}
	if time.Since(s.seen) > idleTimeout || time.Since(s.created) > maxLifetime {
		delete(a.sessions, k)
		return false
	}
	s.seen = time.Now()
	return true
}

func (a *auth) end(tok string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.sessions, sha256.Sum256([]byte(tok)))
}

func (a *auth) endAll() {
	a.mu.Lock()
	defer a.mu.Unlock()
	clear(a.sessions)
}

func (s *Server) prepareSetupToken() error {
	p := filepath.Join(s.store.dir, "setup-token")
	if s.store.snapshot().Admin != nil {
		_ = os.Remove(p)
		return nil
	}
	s.auth.setupToken = rand.Text()
	return writeAtomic(p, []byte(s.auth.setupToken+"\n"))
}

func clientIP(r *http.Request) string {
	h, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	// IPv6 dibatasi per /64 supaya tidak mudah berganti alamat.
	if ip := net.ParseIP(h); ip != nil && ip.To4() == nil {
		return ip.Mask(net.CIDRMask(64, 128)).String()
	}
	return h
}

func (s *Server) cookieName() string {
	if s.secureCookie {
		return "__Host-monolithos"
	}
	return "monolithos"
}

func (s *Server) setCookie(w http.ResponseWriter, val string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: s.cookieName(), Value: val, Path: "/", MaxAge: maxAge,
		HttpOnly: true, Secure: s.secureCookie, SameSite: http.SameSiteStrictMode})
}

func (s *Server) sessionToken(r *http.Request) string {
	c, err := r.Cookie(s.cookieName())
	if err != nil {
		return ""
	}
	return c.Value
}

type credentials struct {
	User     string `json:"user"`
	Password string `json:"password"`
	Token    string `json:"token"`
	Display  string `json:"display"`
	Server   string `json:"server"`
}

func (s *Server) status(w http.ResponseWriter, r *http.Request) {
	st, in := s.store.snapshot(), s.auth.valid(s.sessionToken(r))
	res := map[string]any{"setup": st.Admin == nil, "loggedIn": in, "version": version, "server": st.ServerName}
	if in && st.Admin != nil {
		res["user"], res["display"] = st.Admin.User, st.Admin.Display
	}
	writeJSON(w, 200, res)
}

func (s *Server) setup(w http.ResponseWriter, r *http.Request) {
	var c credentials
	if !readJSON(w, r, &c) {
		return
	}
	ip := clientIP(r)
	if !s.auth.attempt(ip) {
		fail(w, 429, "terlalu banyak percobaan, coba lagi 15 menit lagi")
		return
	}
	if s.store.snapshot().Admin != nil || s.auth.setupToken == "" ||
		subtle.ConstantTimeCompare([]byte(c.Token), []byte(s.auth.setupToken)) != 1 {
		fail(w, 403, "token setup salah atau setup sudah selesai")
		return
	}
	if !userRe.MatchString(c.User) || len(c.Password) < 12 || len(c.Password) > 128 {
		fail(w, 400, "nama 3-32 karakter (huruf/angka/_/-), sandi 12-128 karakter")
		return
	}
	if len(c.Display) > 64 || len(c.Server) > 64 {
		fail(w, 400, "nama tampilan dan nama server maksimal 64 karakter")
		return
	}
	salt := make([]byte, 16)
	_, _ = rand.Read(salt)
	h, err := s.auth.hash(c.Password, salt, pbkdfIter)
	if err != nil {
		s.internal(w, err)
		return
	}
	err = s.store.update(func(st *State) error {
		if st.Admin != nil {
			return errors.New("setup sudah selesai")
		}
		st.Admin = &Admin{User: c.User, Display: c.Display, Salt: salt, Hash: h, Iter: pbkdfIter}
		st.ServerName = c.Server
		return nil
	})
	if err != nil {
		s.internal(w, err)
		return
	}
	_ = os.Remove(filepath.Join(s.store.dir, "setup-token"))
	s.auth.forgive(ip)
	s.setCookie(w, s.auth.newSession(), int(maxLifetime.Seconds()))
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	var c credentials
	if !readJSON(w, r, &c) {
		return
	}
	ip := clientIP(r)
	if !s.auth.attempt(ip) {
		fail(w, 429, "terlalu banyak percobaan, coba lagi 15 menit lagi")
		return
	}
	a := s.store.snapshot().Admin
	if a == nil || len(c.Password) > 128 {
		fail(w, 401, "nama atau sandi salah")
		return
	}
	h, err := s.auth.hash(c.Password, a.Salt, a.Iter)
	if errors.Is(err, errBusy) {
		fail(w, 429, "server sibuk, coba lagi")
		return
	}
	if err != nil {
		s.internal(w, err)
		return
	}
	if subtle.ConstantTimeCompare(h, a.Hash)&subtle.ConstantTimeCompare([]byte(c.User), []byte(a.User)) != 1 {
		fail(w, 401, "nama atau sandi salah")
		return
	}
	s.auth.forgive(ip)
	s.setCookie(w, s.auth.newSession(), int(maxLifetime.Seconds()))
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	s.auth.end(s.sessionToken(r))
	s.setCookie(w, "", -1)
	writeJSON(w, 200, map[string]bool{"ok": true})
}
