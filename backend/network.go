package main

import (
	"encoding/binary"
	"encoding/hex"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const staticFile = "10-monolith-static.network"

type networkConfig struct {
	Mode          string `json:"mode"`
	InterfaceName string `json:"interfaceName"`
	IPv4          string `json:"ipv4"`
	Subnet        string `json:"subnet"`
	Gateway       string `json:"gateway"`
	DNS           string `json:"dns"`
	Port          int    `json:"port"`
	HTTPS         bool   `json:"httpsEnabled"`
	HTTPSPort     int    `json:"httpsPort"`
	Fallback      any    `json:"dhcpFallback"`
}

func gateway(iface string) string {
	for line := range strings.Lines(readText("/proc/net/route")) {
		f := strings.Fields(line)
		if len(f) > 2 && f[0] == iface && f[1] == "00000000" {
			if raw, err := hex.DecodeString(f[2]); err == nil && len(raw) == 4 {
				var ip [4]byte
				binary.LittleEndian.PutUint32(ip[:], binary.BigEndian.Uint32(raw))
				return netip.AddrFrom4(ip).String()
			}
		}
	}
	return ""
}

func subnetOf(iface string) string {
	i, err := net.InterfaceByName(iface)
	if err != nil {
		return ""
	}
	addresses, _ := i.Addrs()
	for _, a := range addresses {
		if ip, ok := a.(*net.IPNet); ok && ip.IP.To4() != nil {
			return net.IP(ip.Mask).String()
		}
	}
	return ""
}

func dnsServers() string {
	var out []string
	for line := range strings.Lines(readText("/run/systemd/resolve/resolv.conf")) {
		if f := strings.Fields(line); len(f) == 2 && f[0] == "nameserver" {
			out = append(out, f[1])
		}
	}
	return strings.Join(out, ", ")
}

func (s *server) networkConfig() networkConfig {
	iface, ipv4, _ := primaryInterface()
	httpPort, httpsPort := s.currentPorts()
	c := networkConfig{Mode: "dhcp", InterfaceName: iface, IPv4: ipv4, Subnet: subnetOf(iface), Gateway: gateway(iface),
		DNS: dnsServers(), Port: httpPort, HTTPSPort: httpsPort, HTTPS: s.store.setting("httpsEnabled", "true") == "true"}
	if _, err := os.Stat(filepath.Join(s.networkDir, staticFile)); err == nil {
		c.Mode = "static"
		c.InterfaceName = s.store.setting("networkInterface", iface)
		c.IPv4 = s.store.setting("staticIpv4", c.IPv4)
		c.Subnet = s.store.setting("staticSubnet", c.Subnet)
		c.Gateway = s.store.setting("staticGateway", c.Gateway)
		c.DNS = s.store.setting("staticDns", c.DNS)
	} else if at := s.store.setting("dhcpFallbackAt", ""); at != "" {
		c.Fallback = obj{"triggeredAt": at, "reason": "Gateway tidak dapat dijangkau; koneksi dikembalikan ke DHCP."}
	}
	return c
}

// staticNetwork memvalidasi isian lalu menyusun berkas systemd-networkd.
func staticNetwork(iface, ipv4, subnet, gatewayText, dns string) (string, error) {
	if _, err := net.InterfaceByName(iface); err != nil || strings.ContainsAny(iface, "\n\r *?[=") {
		return "", fail(400, "Unknown network interface.")
	}
	address, err := netip.ParseAddr(ipv4)
	if err != nil || !address.Is4() || !address.IsGlobalUnicast() {
		return "", fail(400, "Invalid IPv4 address.")
	}
	mask, err := netip.ParseAddr(subnet)
	if err != nil || !mask.Is4() {
		return "", fail(400, "Invalid subnet mask.")
	}
	ones, bits := net.IPMask(mask.AsSlice()).Size()
	if bits != 32 || ones < 8 || ones > 30 {
		return "", fail(400, "Invalid subnet mask.")
	}
	router, err := netip.ParseAddr(gatewayText)
	if err != nil || !netip.PrefixFrom(address, ones).Masked().Contains(router) || router == address {
		return "", fail(400, "Gateway must be inside the same subnet.")
	}
	out := "[Match]\nName=" + iface + "\n\n[Network]\nAddress=" + ipv4 + "/" + strconv.Itoa(ones) + "\nGateway=" + router.String() + "\n"
	count := 0
	for _, server := range strings.FieldsFunc(dns, func(r rune) bool { return r == ',' || r == ' ' }) {
		ip, err := netip.ParseAddr(server)
		if err != nil {
			return "", fail(400, "Invalid DNS server address.")
		}
		out += "DNS=" + ip.String() + "\n"
		count++
	}
	if count == 0 || count > 3 {
		return "", fail(400, "Provide one to three DNS servers.")
	}
	return out, nil
}

func restartNetwork() error { return exec.Command("systemctl", "restart", "systemd-networkd").Run() }

// guardNetwork kembali ke DHCP bila gateway statis tidak menjawab dalam 60 detik,
// agar perangkat tidak hilang dari jaringan.
func (s *server) guardNetwork(file, content, router string) {
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		time.Sleep(5 * time.Second)
		if exec.Command("ping", "-c", "1", "-W", "2", router).Run() == nil {
			return
		}
	}
	if readText(file) != strings.TrimSpace(content) {
		return // sudah diubah lagi oleh pengguna
	}
	if os.Remove(file) == nil {
		restartNetwork()
		s.store.update(func(db *database) error {
			db.Settings["dhcpFallbackAt"] = now()
			db.log("", "system", "settings.network_fallback", "network", "Static gateway unreachable; reverted to DHCP", "127.0.0.1")
			return nil
		})
	}
}
