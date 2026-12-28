// monolithd: layanan web MonolithOS. Menyajikan antarmuka (hasil build React)
// dan API yang diharapkannya, hanya dengan pustaka standar Go.
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

var version = "1.2.3"

type server struct {
	data  string // akar data (/DATA)
	state string // folder keadaan layanan
	web   string
	// connected memastikan sebuah folder di diskMount benar-benar disk terpasang.
	connected  func(dir string) bool
	networkDir string
	store      *store
	limits     *limiter
	metrics    *metrics
	apps       *appCenter
	backups    *backups
}

// httpError adalah kesalahan yang aman ditampilkan kepada pengguna.
type httpError struct {
	status  int
	message string
}

func (e httpError) Error() string { return e.message }

func fail(status int, message string) error { return httpError{status, message} }

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, err error) {
	var known httpError
	switch {
	case errors.As(err, &known):
		writeJSON(w, known.status, obj{"error": known.message})
	case errors.Is(err, fs.ErrNotExist):
		writeJSON(w, 404, obj{"error": "Item not found."})
	case errors.Is(err, fs.ErrExist):
		writeJSON(w, 409, obj{"error": "An item with that name already exists."})
	case errors.Is(err, syscall.ENOSPC):
		writeJSON(w, 507, obj{"error": "Host storage disk is full. Free up space and try again."})
	case errors.Is(err, syscall.EROFS):
		writeJSON(w, 503, obj{"error": "Storage volume is mounted read-only."})
	default:
		log.Printf("kesalahan: %v", err)
		writeJSON(w, 500, obj{"error": "Operation failed."})
	}
}

type obj = map[string]any

func readBody(w http.ResponseWriter, r *http.Request, into any) error {
	r.Body = http.MaxBytesReader(w, r.Body, 2<<20)
	if err := json.NewDecoder(r.Body).Decode(into); err != nil {
		return fail(400, "Invalid request body.")
	}
	return nil
}

func newServer(data, web, networkDir string) (*server, error) {
	abs, err := filepath.Abs(data)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		return nil, err
	}
	if abs, err = filepath.EvalSymlinks(abs); err != nil {
		return nil, err
	}
	s := &server{data: abs, state: filepath.Join(abs, ".monolith"), web: web, networkDir: networkDir, limits: newLimiter(), connected: mountPoint}
	for _, dir := range []string{s.state, s.trashDir(), s.avatarDir(), s.wallpaperDir()} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, err
		}
	}
	for _, name := range adminFolders {
		if err := os.MkdirAll(filepath.Join(abs, name), 0o755); err != nil {
			return nil, err
		}
	}
	if s.store, err = openStore(filepath.Join(s.state, "state.json")); err != nil {
		return nil, err
	}
	s.metrics = newMetrics()
	s.apps = newAppCenter()
	s.backups = &backups{live: map[string]*backupProgress{}}
	s.store.view(func(db *database) {
		for _, t := range db.Backups {
			if t.Status == "running" {
				t.Status, t.Message = "failed", "Interrupted by a restart."
			}
		}
	})
	s.failInterrupted()
	return s, nil
}

func (s *server) trashDir() string     { return filepath.Join(s.state, "trash") }
func (s *server) avatarDir() string    { return filepath.Join(s.state, "avatars") }
func (s *server) wallpaperDir() string { return filepath.Join(s.state, "wallpapers") }

func (s *server) handler() http.Handler {
	mux := http.NewServeMux()
	s.authRoutes(mux)
	s.fileRoutes(mux)
	s.userRoutes(mux)
	s.settingsRoutes(mux)
	s.systemRoutes(mux)
	s.appRoutes(mux)
	s.backupRoutes(mux)
	s.diskRoutes(mux)
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, obj{"status": "ok", "service": "monolithd", "version": version, "setupRequired": s.setupRequired()})
	})
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 404, obj{"error": "API endpoint not found."})
	})
	mux.HandleFunc("/", s.serveWeb)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "SAMEORIGIN")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		mux.ServeHTTP(w, r)
	})
}

// serveWeb menyajikan berkas antarmuka; alamat lain jatuh ke index.html.
func (s *server) serveWeb(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	name := filepath.Join(s.web, filepath.FromSlash(path.Clean("/"+r.URL.Path)))
	if info, err := os.Stat(name); err != nil || info.IsDir() {
		name = filepath.Join(s.web, "index.html")
	}
	if strings.HasPrefix(r.URL.Path, "/assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	file, err := os.Open(name)
	if err != nil {
		http.Error(w, "Antarmuka belum terpasang.", http.StatusServiceUnavailable)
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		writeError(w, err)
		return
	}
	http.ServeContent(w, r, info.Name(), info.ModTime(), file)
}

// redirect mengalihkan HTTP ke HTTPS selama HTTPS diaktifkan di pengaturan.
func (s *server) redirect(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.store.setting("httpsEnabled", "true") != "true" || r.URL.Path == "/api/health" {
			next.ServeHTTP(w, r)
			return
		}
		host := r.Host
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
			host = "[" + host + "]"
		}
		http.Redirect(w, r, "https://"+host+r.URL.RequestURI(), http.StatusTemporaryRedirect)
	})
}

// certificate memuat sertifikat buatan sendiri, atau membuatnya sekali.
func certificate(dir string) (tls.Certificate, error) {
	certFile, keyFile := filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key")
	if cert, err := tls.LoadX509KeyPair(certFile, keyFile); err == nil {
		return cert, nil
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := rand.Int(rand.Reader, big.NewInt(1<<62))
	if err != nil {
		return tls.Certificate{}, err
	}
	host, _ := os.Hostname()
	template := x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "MonolithOS"},
		// Jam mesin baru bisa salah, jadi masa berlaku dibuat longgar.
		NotBefore:   time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC),
		NotAfter:    time.Date(2045, 1, 1, 0, 0, 0, 0, time.UTC),
		DNSNames:    []string{host, host + ".local", "localhost"},
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		KeyUsage:    x509.KeyUsageDigitalSignature,
	}
	der, err := x509.CreateCertificate(rand.Reader, &template, &template, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return tls.Certificate{}, err
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	if err := errors.Join(os.WriteFile(certFile, certPEM, 0o600), os.WriteFile(keyFile, keyPEM, 0o600)); err != nil {
		return tls.Certificate{}, err
	}
	return tls.X509KeyPair(certPEM, keyPEM)
}

func main() {
	data := flag.String("data", "/DATA", "akar data")
	web := flag.String("web", "/usr/share/monolithos/web", "folder antarmuka")
	httpAddr := flag.String("http", ":80", "alamat HTTP")
	httpsAddr := flag.String("https", ":443", "alamat HTTPS (kosong: mati)")
	networkDir := flag.String("networkd", "/etc/systemd/network", "folder systemd-networkd")
	mountOnly := flag.Bool("mount", false, "pasang disk otomatis lalu keluar")
	reset := flag.String("reset-password", "", "buat sandi sementara untuk pengguna ini, lalu keluar")
	flag.Parse()

	s, err := newServer(*data, *web, *networkDir)
	if err != nil {
		log.Fatal(err)
	}
	if *mountOnly {
		s.autoMount()
		return
	}
	if *reset != "" {
		password, err := s.resetPassword(*reset)
		if err != nil {
			log.Fatal(err)
		}
		fmt.Printf("Sandi sementara untuk %s: %s\n", *reset, password)
		return
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go s.metrics.run(ctx)
	s.openAppPorts()
	go s.scheduleBackups(ctx)

	handler := s.handler()
	var servers []*http.Server
	start := func(addr string, h http.Handler, config *tls.Config) {
		srv := &http.Server{Addr: addr, Handler: h, TLSConfig: config, ReadHeaderTimeout: 15 * time.Second, IdleTimeout: 2 * time.Minute}
		servers = append(servers, srv)
		listener, err := net.Listen("tcp", addr)
		if err != nil {
			log.Fatal(err)
		}
		go func() {
			var err error
			if config != nil {
				err = srv.ServeTLS(listener, "", "")
			} else {
				err = srv.Serve(listener)
			}
			if !errors.Is(err, http.ErrServerClosed) {
				log.Fatal(err)
			}
		}()
		log.Printf("mendengarkan di %s", addr)
	}
	if *httpsAddr != "" {
		cert, err := certificate(s.state)
		if err != nil {
			log.Fatal(err)
		}
		start(*httpsAddr, handler, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12})
		start(*httpAddr, s.redirect(handler), nil)
	} else {
		start(*httpAddr, handler, nil)
	}
	<-ctx.Done()
	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, srv := range servers {
		srv.Shutdown(shutdown)
	}
}
