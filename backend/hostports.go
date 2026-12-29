package main

// Aplikasi dari katalog sering meminta port yang sudah dipakai (80 milik
// antarmuka web MonolithOS, atau port aplikasi lain). Port host seperti itu
// diganti otomatis sebelum kontainer dibuat.

import (
	"net"
	"slices"
	"strconv"
	"strings"

	"monolithos/backend/internal/yaml"
)

// hostPortFree melaporkan apakah belum ada program yang mendengarkan di port itu.
var hostPortFree = func(port int, protocol string) bool {
	address := ":" + strconv.Itoa(port)
	if protocol == "udp" {
		c, err := net.ListenPacket("udp", address)
		if err != nil {
			return false
		}
		c.Close()
		return true
	}
	l, err := net.Listen("tcp", address)
	if err != nil {
		return false
	}
	l.Close()
	return true
}

// composePorts mengembalikan semua port host yang diminta sebuah compose.
func composePorts(doc map[string]any, slug string) map[string]bool {
	out := map[string]bool{}
	services, _ := doc["services"].(map[string]any)
	for _, raw := range services {
		service, _ := raw.(map[string]any)
		list, _ := service["ports"].([]any)
		for _, item := range list {
			if p, ok := parsePort(item, slug); ok {
				out[first(p.HostPort, p.ContainerPort)+udpSuffix(p.Protocol)] = true
			}
		}
	}
	return out
}

// withHostPort mengganti port host saja; alamat ikatan seperti 127.0.0.1 tetap.
func withHostPort(item any, port int, p portSpec) any {
	if m := asMap(item); m != nil {
		m["published"] = strconv.Itoa(port)
		return m
	}
	out := strconv.Itoa(port) + ":" + p.ContainerPort + udpSuffix(p.Protocol)
	if pieces := strings.Split(scalar(item), ":"); len(pieces) == 3 {
		out = pieces[0] + ":" + out
	}
	return out
}

// moveBusyPorts menulis ulang compose dan mengembalikan port lama -> port baru.
func (s *server) moveBusyPorts(text, slug string, hostPorts []int) (string, map[int]int, error) {
	var doc map[string]any
	if err := yaml.Unmarshal([]byte(text), &doc); err != nil {
		return "", nil, err
	}
	httpPort, httpsPort := s.currentPorts()
	reserved := map[string]bool{}
	for _, p := range []int{80, 443, httpPort, httpsPort} {
		reserved[strconv.Itoa(p)] = true
	}
	// Port milik pemasangan lama aplikasi ini boleh dipakai lagi.
	own := map[string]bool{}
	s.store.view(func(db *database) {
		for _, app := range db.Apps {
			var other map[string]any
			yaml.Unmarshal([]byte(app.ComposeYAML), &other)
			ports := composePorts(other, app.Slug)
			for _, p := range app.HostPorts {
				ports[strconv.Itoa(p)] = true
			}
			for p := range ports {
				if app.Slug == slug {
					own[p] = true
				} else {
					reserved[p] = true
				}
			}
		}
	})
	usable := func(port int, protocol string) bool {
		key := strconv.Itoa(port) + udpSuffix(protocol)
		if reserved[strconv.Itoa(port)] && protocol != "udp" || reserved[key] {
			return false
		}
		return own[key] || hostPortFree(port, protocol)
	}
	for _, p := range hostPorts {
		if !usable(p, "tcp") {
			return "", nil, fail(409, "This application uses the host network and needs port "+strconv.Itoa(p)+", which is already in use.")
		}
	}

	moved := map[int]int{}
	taken := map[string]bool{}
	wanted := composePorts(doc, slug)
	services, _ := doc["services"].(map[string]any)
	names := make([]string, 0, len(services))
	for name := range services {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		service, _ := services[name].(map[string]any)
		list, _ := service["ports"].([]any)
		changed := false
		for i, item := range list {
			p, ok := parsePort(item, slug)
			if !ok {
				continue
			}
			host, err := strconv.Atoi(first(p.HostPort, p.ContainerPort))
			if err != nil || usable(host, p.Protocol) {
				continue // rentang port dibiarkan
			}
			next := host + 1
			if host < 1024 {
				next = 8000
			}
			for ; next <= 65535; next++ {
				key := strconv.Itoa(next) + udpSuffix(p.Protocol)
				if (next < firstProxyPort || next > lastProxyPort) && !taken[key] && !wanted[key] && usable(next, p.Protocol) {
					taken[key] = true
					break
				}
			}
			if next > 65535 {
				return "", nil, fail(409, "No free port is available.")
			}
			list[i] = withHostPort(item, next, p)
			if p.Protocol != "udp" {
				moved[host] = next
			}
			changed = true
		}
		if changed {
			service["ports"] = list
		}
	}
	out, err := yaml.Marshal(doc)
	if err != nil {
		return "", nil, err
	}
	return string(out), moved, nil
}
