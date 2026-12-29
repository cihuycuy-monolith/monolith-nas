package main

// Aplikasi Docker ditampilkan di dalam jendela antarmuka. Antarmuka memakai
// HTTPS, sehingga halaman aplikasi (umumnya HTTP) tidak boleh dimuat langsung.
// Setiap aplikasi karena itu diberi port HTTPS sendiri di monolithd yang
// meneruskan ke port aplikasi, hanya untuk pengguna yang sudah masuk.

import (
	"crypto/tls"
	"errors"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const firstProxyPort, lastProxyPort = 21000, 21999

type appProxies struct {
	mu      sync.Mutex
	servers map[int]proxyServer // port proxy -> server
}

type proxyServer struct {
	app string
	srv *http.Server
}

// freeProxyPort memilih port yang belum dipakai aplikasi lain.
func (s *server) freeProxyPort(appID string) int {
	used := map[int]bool{}
	own := 0
	s.store.view(func(db *database) {
		for _, app := range db.Apps {
			if app.ID == appID {
				own = app.ProxyPort
				continue
			}
			used[app.ProxyPort] = true
			if app.WebPort != nil {
				used[*app.WebPort] = true
			}
			for _, p := range app.HostPorts {
				used[p] = true
			}
		}
	})
	if own != 0 {
		return own
	}
	httpPort, httpsPort := s.currentPorts()
	for port := firstProxyPort; port <= lastProxyPort; port++ {
		if used[port] || port == httpPort || port == httpsPort {
			continue
		}
		if l, err := net.Listen("tcp", ":"+strconv.Itoa(port)); err == nil {
			l.Close()
			return port
		}
	}
	return 0
}

// syncProxies menyamakan pendengar dengan daftar aplikasi terpasang.
func (s *server) syncProxies() {
	if s.listeners == nil || s.listeners.tls == nil {
		return
	}
	var missing []string
	s.store.view(func(db *database) {
		for _, app := range db.Apps {
			if app.AppType == "docker" && app.ProxyPort == 0 {
				missing = append(missing, app.ID)
			}
		}
	})
	for _, id := range missing { // aplikasi yang dipasang versi sebelumnya
		port := s.freeProxyPort(id)
		if err := s.store.update(func(db *database) error {
			for _, app := range db.Apps {
				if app.ID == id {
					app.ProxyPort = port
				}
			}
			return nil
		}); err != nil {
			log.Printf("port aplikasi: %v", err)
		}
	}

	want := map[int]string{}
	s.store.view(func(db *database) {
		for _, app := range db.Apps {
			if app.AppType == "docker" && app.ProxyPort != 0 && app.WebPort != nil {
				want[app.ProxyPort] = app.ID
			}
		}
	})
	s.proxies.mu.Lock()
	defer s.proxies.mu.Unlock()
	if s.proxies.servers == nil {
		s.proxies.servers = map[int]proxyServer{}
	}
	for port, p := range s.proxies.servers {
		if want[port] != p.app {
			p.srv.Close()
			delete(s.proxies.servers, port)
		}
	}
	for port, id := range want {
		if _, ok := s.proxies.servers[port]; ok {
			continue
		}
		l, err := net.Listen("tcp", ":"+strconv.Itoa(port))
		if err != nil {
			log.Printf("port aplikasi %d: %v", port, err)
			continue
		}
		srv := &http.Server{Handler: s.appProxy(id), ReadHeaderTimeout: 15 * time.Second,
			IdleTimeout: 2 * time.Minute, TLSConfig: s.listeners.tls.Clone()}
		s.proxies.servers[port] = proxyServer{id, srv}
		go func() {
			if err := srv.ServeTLS(l, "", ""); !errors.Is(err, http.ErrServerClosed) {
				log.Printf("port aplikasi: %v", err)
			}
		}()
	}
	ports := []string{}
	for port := range s.proxies.servers {
		ports = append(ports, strconv.Itoa(port))
	}
	slices.Sort(ports)
	openProxyPorts(ports)
}

var openProxyPorts = func(ports []string) {
	script := "flush set inet monolith proxy_ports\n"
	if len(ports) > 0 {
		script += "add element inet monolith proxy_ports { " + strings.Join(ports, ", ") + " }\n"
	}
	cmd := exec.Command("nft", "-f", "-")
	cmd.Stdin = strings.NewReader(script)
	if out, err := cmd.CombinedOutput(); err != nil {
		log.Printf("firewall port aplikasi: %v: %s", err, out)
	}
}

// speaksTLS memeriksa apakah aplikasi melayani HTTPS di portnya sendiri.
func speaksTLS(address string) bool {
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 2 * time.Second}, "tcp", address,
		&tls.Config{InsecureSkipVerify: true})
	if err != nil {
		return false
	}
	conn.Close()
	return true
}

// Sertifikat tidak diperiksa: tujuannya selalu 127.0.0.1.
var appTransport = func() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.Proxy = nil
	t.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	return t
}()

func (s *server) appProxy(id string) http.Handler {
	var mu sync.Mutex
	schemes := map[string]string{}
	schemeOf := func(address string) string {
		mu.Lock()
		defer mu.Unlock()
		if schemes[address] == "" {
			if speaksTLS(address) {
				schemes[address] = "https"
			} else {
				schemes[address] = "http"
			}
		}
		return schemes[address]
	}
	forget := func() {
		mu.Lock()
		defer mu.Unlock()
		clear(schemes)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, ok := s.session(r); !ok {
			http.Error(w, "Sign in to MonolithOS first, then open this application again.", http.StatusUnauthorized)
			return
		}
		app, ok := s.findApp(id)
		if !ok || app.WebPort == nil {
			http.NotFound(w, r)
			return
		}
		address := "127.0.0.1:" + strconv.Itoa(*app.WebPort)
		target := &url.URL{Scheme: schemeOf(address), Host: address}
		proxy := &httputil.ReverseProxy{
			Transport: appTransport,
			Rewrite: func(p *httputil.ProxyRequest) {
				p.SetURL(target)
				p.Out.Host = p.In.Host
				p.Out.Header.Set("X-Forwarded-Proto", "https")
				p.Out.Header.Set("X-Forwarded-Host", p.In.Host)
				dropCookie(p.Out.Header, cookieName) // sesi MonolithOS tidak boleh sampai ke aplikasi
			},
			ModifyResponse: func(res *http.Response) error {
				allowFraming(res.Header)
				if location, err := url.Parse(res.Header.Get("Location")); err == nil && location.Port() == strconv.Itoa(*app.WebPort) {
					location.Scheme, location.Host = "https", r.Host
					res.Header.Set("Location", location.String())
				}
				return nil
			},
			ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
				forget()
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.WriteHeader(http.StatusBadGateway)
				w.Write([]byte(`<!doctype html><meta http-equiv="refresh" content="4"><body style="font:14px system-ui;color:#737373;display:grid;place-items:center;height:90vh;margin:0"><p>The application is not responding yet. Retrying&hellip;</p>`))
			},
		}
		proxy.ServeHTTP(w, r)
	})
}

func dropCookie(h http.Header, name string) {
	var kept []string
	for _, line := range h.Values("Cookie") {
		for part := range strings.SplitSeq(line, ";") {
			part = strings.TrimSpace(part)
			if key, _, _ := strings.Cut(part, "="); part != "" && key != name {
				kept = append(kept, part)
			}
		}
	}
	h.Del("Cookie")
	if len(kept) > 0 {
		h.Set("Cookie", strings.Join(kept, "; "))
	}
}

// allowFraming mencabut larangan tampil di dalam jendela antarmuka.
func allowFraming(h http.Header) {
	h.Del("X-Frame-Options")
	for _, key := range []string{"Content-Security-Policy", "Content-Security-Policy-Report-Only"} {
		policies := h.Values(key)
		h.Del(key)
		for _, policy := range policies {
			var kept []string
			for directive := range strings.SplitSeq(policy, ";") {
				fields := strings.Fields(directive)
				if len(fields) > 0 && !strings.EqualFold(fields[0], "frame-ancestors") {
					kept = append(kept, strings.TrimSpace(directive))
				}
			}
			if len(kept) > 0 {
				h.Add(key, strings.Join(kept, "; "))
			}
		}
	}
}
