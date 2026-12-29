package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"
	"time"
)

func TestAppProxy(t *testing.T) {
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'")
		w.Write([]byte(r.Header.Get("Cookie") + "|" + r.Header.Get("X-Forwarded-Proto")))
	}))
	defer app.Close()
	u, _ := url.Parse(app.URL)
	port, _ := strconv.Atoi(u.Port())

	s, err := newServer(t.TempDir(), t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := s.saveApp(installedApp{ID: "docker:x", AppType: "docker", Slug: "x", WebPort: &port}); err != nil {
		t.Fatal(err)
	}
	proxy := s.appProxy("docker:x")

	get := func(cookie string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", "https://nas:21000/", nil)
		r.Header.Set("Cookie", cookie)
		proxy.ServeHTTP(w, r)
		return w
	}
	if w := get(""); w.Code != 401 {
		t.Fatal("tanpa sesi harus ditolak:", w.Code)
	}

	if err := s.store.update(func(db *database) error {
		db.Users = append(db.Users, &user{ID: "u1", Username: "a", Role: roleAdmin})
		db.Sessions[tokenHash("rahasia")] = &sessionRow{UserID: "u1", Expires: time.Now().Add(time.Hour)}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	w := get(cookieName + "=rahasia; theme=dark")
	if w.Code != 200 || w.Body.String() != "theme=dark|https" {
		t.Fatal(w.Code, w.Body.String())
	}
	if w.Header().Get("X-Frame-Options") != "" || w.Header().Get("Content-Security-Policy") != "default-src 'self'" {
		t.Fatal(w.Header())
	}
}
