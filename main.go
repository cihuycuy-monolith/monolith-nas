// MonolithOS: dashboard server rumahan (app Docker, file, disk, dan share Samba).
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"log"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

var version = "0.2.0"

func main() {
	listen := flag.String("listen", ":8443", "alamat HTTPS")
	stateDir := flag.String("state", "/var/lib/monolithos", "folder konfigurasi")
	dataDir := flag.String("data", "/srv/monolithos", "folder data")
	certFile := flag.String("cert", "", "sertifikat TLS (opsional)")
	keyFile := flag.String("key", "", "kunci TLS (opsional)")
	insecure := flag.Bool("insecure-http", false, "HTTP polos, hanya boleh di 127.0.0.1")
	reset := flag.Bool("reset-admin", false, "hapus akun admin lalu keluar")
	flag.Parse()
	syscall.Umask(0o027)

	store, err := openStore(*stateDir)
	if err != nil {
		log.Fatalf("konfigurasi: %v", err)
	}
	if *reset {
		if err := store.update(func(s *State) error { s.Admin = nil; return nil }); err != nil {
			log.Fatal(err)
		}
		fmt.Println("Akun admin dihapus. Restart layanan untuk mendapat token setup baru.")
		return
	}
	app, err := newServer(store, *dataDir, execRunner{})
	if err != nil {
		log.Fatal(err)
	}
	if _, port, err := net.SplitHostPort(*listen); err == nil {
		app.selfPort, _ = strconv.Atoi(port)
	}
	app.secureCookie = !*insecure
	if err := app.prepareSetupToken(); err != nil {
		log.Fatalf("token setup: %v", err)
	}
	app.remount()
	if err := app.applySamba(store.snapshot().Shares); err != nil {
		log.Printf("samba: %v", err)
	}

	srv := &http.Server{
		Addr:              *listen,
		Handler:           app.handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
		TLSConfig:         &tls.Config{MinVersion: tls.VersionTLS12},
	}
	if *insecure {
		host, _, err := net.SplitHostPort(*listen)
		if ip := net.ParseIP(host); err != nil || ip == nil || !ip.IsLoopback() {
			log.Fatal("-insecure-http hanya boleh dengan -listen 127.0.0.1:PORT")
		}
	} else {
		if *certFile == "" && *keyFile == "" {
			*certFile, *keyFile, err = selfSigned(*stateDir)
			if err != nil {
				log.Fatalf("sertifikat: %v", err)
			}
		}
		pair, err := tls.LoadX509KeyPair(*certFile, *keyFile)
		if err != nil {
			log.Fatalf("sertifikat: %v", err)
		}
		log.Printf("sidik jari SHA-256 sertifikat: %X", sha256.Sum256(pair.Certificate[0]))
		srv.TLSConfig.Certificates = []tls.Certificate{pair}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-ctx.Done()
		c, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_ = srv.Shutdown(c)
	}()

	log.Printf("MonolithOS %s mendengarkan di %s", version, *listen)
	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatal(err)
	}
	ln = limitListener(ln, 512)
	go app.watchMounts(ctx, 30*time.Second)
	if *insecure {
		err = srv.Serve(ln)
	} else {
		err = srv.ServeTLS(ln, "", "")
	}
	if !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
	<-done
}

// selfSigned membuat sertifikat sekali, lalu memakainya ulang.
func selfSigned(dir string) (string, string, error) {
	crt, key := filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key")
	if _, err := tls.LoadX509KeyPair(crt, key); err == nil {
		return crt, key, nil
	}
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return "", "", err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return "", "", err
	}
	host, _ := os.Hostname()
	t := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "MonolithOS"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().AddDate(2, 0, 0),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{"localhost", host, host + ".local"},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1"), net.IPv6loopback},
	}
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && !n.IP.IsLoopback() {
			t.IPAddresses = append(t.IPAddresses, n.IP)
		}
	}
	der, err := x509.CreateCertificate(rand.Reader, t, t, &priv.PublicKey, priv)
	if err != nil {
		return "", "", err
	}
	kb, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return "", "", err
	}
	if err := writeAtomic(crt, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})); err != nil {
		return "", "", err
	}
	return crt, key, writeAtomic(key, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kb}))
}
