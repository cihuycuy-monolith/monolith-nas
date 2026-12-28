package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const defaultHTTP, defaultHTTPS = 80, 443

// Port yang ditolak browser; memakainya membuat antarmuka tidak bisa dibuka.
var unsafePorts = []int{1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
	101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
	512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719,
	1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080}

// webServers memegang pendengar HTTP dan HTTPS agar port bisa diganti tanpa
// memutus layanan: pendengar baru dibuka dulu, yang lama ditutup belakangan.
type webServers struct {
	mu       sync.Mutex
	servers  [2]*http.Server // 0 HTTP, 1 HTTPS
	ports    [2]int
	handlers [2]http.Handler
	tls      *tls.Config // nil: HTTPS tidak dipakai
}

func (w *webServers) port(i int) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.ports[i]
}

// apply membuka port yang berubah. Bila salah satu gagal, tidak ada yang berubah.
func (w *webServers) apply(httpPort, httpsPort int) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	want := [2]int{httpPort, httpsPort}
	var opened [2]net.Listener
	for i, port := range want {
		if (i == 1 && w.tls == nil) || (w.servers[i] != nil && w.ports[i] == port) {
			continue
		}
		l, err := net.Listen("tcp", ":"+strconv.Itoa(port))
		if err != nil {
			for _, o := range opened {
				if o != nil {
					o.Close()
				}
			}
			return fmt.Errorf("port %d: %w", port, err)
		}
		opened[i] = l
	}
	for i, l := range opened {
		if l == nil {
			continue
		}
		srv := &http.Server{Handler: w.handlers[i], ReadHeaderTimeout: 15 * time.Second, IdleTimeout: 2 * time.Minute}
		if i == 1 {
			srv.TLSConfig = w.tls.Clone()
		}
		if old := w.servers[i]; old != nil {
			// Port lama dilepas saat itu juga (bisa langsung dipakai lagi); jawaban
			// yang sedang dikirim lewat server lama tetap diselesaikan.
			closed, cancel := context.WithCancel(context.Background())
			cancel()
			old.Shutdown(closed)
			go stopServer(old)
		}
		w.servers[i], w.ports[i] = srv, want[i]
		secure := i == 1
		go func() {
			var err error
			if secure {
				err = srv.ServeTLS(l, "", "")
			} else {
				err = srv.Serve(l)
			}
			if !errors.Is(err, http.ErrServerClosed) {
				log.Fatal(err)
			}
		}()
		log.Printf("mendengarkan di port %d", want[i])
	}
	return nil
}

func stopServer(s *http.Server) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if s.Shutdown(ctx) != nil {
		s.Close()
	}
}

func (w *webServers) close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, s := range w.servers {
		if s != nil {
			stopServer(s)
		}
	}
}

func (s *server) savedPorts() (int, int) {
	read := func(key string, fallback int) int {
		if n, err := strconv.Atoi(s.store.setting(key, "")); err == nil && n > 0 && n < 65536 {
			return n
		}
		return fallback
	}
	return read("httpPort", defaultHTTP), read("httpsPort", defaultHTTPS)
}

// currentPorts adalah port yang sedang didengarkan.
func (s *server) currentPorts() (int, int) {
	if s.listeners == nil {
		return s.savedPorts()
	}
	httpPort, httpsPort := s.listeners.port(0), s.listeners.port(1)
	if httpsPort == 0 {
		_, httpsPort = s.savedPorts()
	}
	return httpPort, httpsPort
}

// webPort membaca isian port; kosong atau nol berarti tidak diubah.
func webPort(value any, current int) (int, error) {
	text := strings.TrimSuffix(strings.TrimSpace(anyText(value)), ".0")
	if value == nil || text == "" || text == "0" {
		return current, nil
	}
	n, err := strconv.Atoi(text)
	if err != nil || n < 1 || n > 65535 {
		return 0, fail(400, "Port must be a number between 1 and 65535.")
	}
	if n != current && slices.Contains(unsafePorts, n) {
		return 0, fail(400, fmt.Sprintf("Browsers block port %d. Choose another one.", n))
	}
	return n, nil
}

// openWebPorts menyamakan firewall dengan port antarmuka. Di luar MonolithOS
// (tidak ada tabelnya) kegagalan diabaikan.
var openWebPorts = func(ports ...int) {
	list := []string{}
	for _, p := range ports {
		list = append(list, strconv.Itoa(p))
	}
	cmd := exec.Command("nft", "-f", "-")
	cmd.Stdin = strings.NewReader("flush set inet monolith web_ports\nadd element inet monolith web_ports { " +
		strings.Join(list, ", ") + " }\n")
	if out, err := cmd.CombinedOutput(); err != nil {
		log.Printf("firewall port web: %v: %s", err, out)
	}
}

// publishPorts menulis port untuk layar konsol.
func publishPorts(httpPort, httpsPort int) {
	if err := os.MkdirAll("/run/monolithos", 0o755); err == nil {
		os.WriteFile("/run/monolithos/ports", fmt.Appendf(nil, "%d %d\n", httpPort, httpsPort), 0o644)
	}
}

func uniquePorts(ports ...int) []int {
	slices.Sort(ports)
	return slices.Compact(ports)
}

// resetPorts mengembalikan port bawaan (dipakai menu konsol).
func (s *server) resetPorts() error {
	return s.store.update(func(db *database) error {
		delete(db.Settings, "httpPort")
		delete(db.Settings, "httpsPort")
		return nil
	})
}
