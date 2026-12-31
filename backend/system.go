package main

import (
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

func osRelease() string {
	for line := range strings.Lines(readText("/etc/os-release")) {
		if value, ok := strings.CutPrefix(strings.TrimSpace(line), "PRETTY_NAME="); ok {
			return strings.Trim(value, `"`)
		}
	}
	return "MonolithOS"
}

// power menjadwalkan restart atau mati sesudah jawaban terkirim.
var power = func(action string) {
	time.AfterFunc(time.Second, func() { exec.Command("systemctl", action).Run() })
}

const later = "This feature is not available in this version yet."

func (s *server) systemRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/system/info", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		hostname, _ := os.Hostname()
		total, available := memory()
		httpPort, httpsPort := s.currentPorts()
		lan := []string{}
		if _, ip, _ := primaryInterface(); ip != "" {
			lan = append(lan, ip)
		}
		writeJSON(w, 200, obj{"version": version, "systemName": s.store.setting("systemName", "MonolithOS"), "osRelease": osRelease(),
			"hostname": hostname, "architecture": map[string]string{"amd64": "x64"}[runtime.GOARCH], "nodeVersion": runtime.Version(),
			"uptimeSeconds": uptime(), "processUptimeSeconds": int(time.Since(s.metrics.started).Seconds()),
			"cpuModel": cpuModel(), "cpuCores": runtime.NumCPU(), "memoryTotalBytes": total, "memoryUsedBytes": total - min(available, total),
			"lanIps": lan, "httpPort": httpPort, "httpsPort": httpsPort, "httpsEnabled": s.store.setting("httpsEnabled", "true") == "true",
			"databaseStatus": "Ready", "backendStatus": "Operational", "storageRoot": s.data, "installedOnHost": true,
			"powerHelperReady": true, "powerHelperIssue": nil, "updateFormats": []any{}})
		return nil
	}))

	mux.HandleFunc("GET /api/system/network", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		writeJSON(w, 200, s.metrics.network())
		return nil
	}))
	mux.HandleFunc("GET /api/system/network-config", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		writeJSON(w, 200, obj{"config": s.networkConfig()})
		return nil
	}))
	mux.HandleFunc("PATCH /api/system/network-config", s.admin(s.patchNetwork))

	mux.HandleFunc("GET /api/system/update-status", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		writeJSON(w, 200, s.update.status())
		return nil
	}))
	mux.HandleFunc("POST /api/system/update", s.admin(s.applyUpdate))
	mux.HandleFunc("POST /api/system/update/verify-password", s.admin(s.verifyUpdatePassword))

	mux.HandleFunc("POST /api/system/reboot", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		s.record(req, "system.reboot", "Host Server", "Administrator initiated reboot")
		writeJSON(w, 200, obj{"ok": true, "action": "reboot"})
		power("reboot")
		return nil
	}))
	mux.HandleFunc("POST /api/system/shutdown", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		s.record(req, "system.shutdown", "Host Server", "Administrator initiated shutdown")
		writeJSON(w, 200, obj{"ok": true, "action": "shutdown"})
		power("poweroff")
		return nil
	}))

	mux.HandleFunc("POST /api/system/uninstall", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		return fail(501, later)
	}))

	mux.HandleFunc("GET /api/activity/hardware", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		writeJSON(w, 200, s.metrics.hardware())
		return nil
	}))
	mux.HandleFunc("GET /api/activity/analytics", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		writeJSON(w, 200, s.metrics.analytics(r.URL.Query().Get("range")))
		return nil
	}))
	mux.HandleFunc("GET /api/activity/list", s.admin(s.activity))

	mux.HandleFunc("GET /api/storage/overview", s.authed(s.overview))
	// Ringan (tanpa menghitung isi folder), jadi bisa ditanyakan berulang selagi panel terbuka.
	mux.HandleFunc("GET /api/storage/drives", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		disks, system, err := scan()
		if err != nil {
			return err
		}
		writeJSON(w, 200, drivesPayload(disks, system, diskUsage))
		return nil
	}))
}

func (s *server) patchNetwork(w http.ResponseWriter, r *http.Request, req *request) error {
	var in struct {
		Mode, InterfaceName, IPv4, Subnet, Gateway, DNS string
		Port, HTTPSPort                                 any
		HTTPSEnabled                                    *bool
	}
	if err := readBody(w, r, &in); err != nil {
		return err
	}
	oldHTTP, oldHTTPS := s.currentPorts()
	httpPort, err := webPort(in.Port, oldHTTP)
	if err != nil {
		return err
	}
	httpsPort, err := webPort(in.HTTPSPort, oldHTTPS)
	if err != nil {
		return err
	}
	// Saat HTTPS dimatikan, antarmuka mengirim 443; port HTTPS tersimpan tetap.
	if in.HTTPSEnabled != nil && !*in.HTTPSEnabled {
		httpsPort = oldHTTPS
	}
	if httpPort == httpsPort {
		return fail(400, "HTTP and HTTPS ports must be different.")
	}
	file := filepath.Join(s.networkDir, staticFile)
	iface := in.InterfaceName
	if iface == "" {
		iface, _, _ = primaryInterface()
	}
	content := ""
	switch in.Mode {
	case "static":
		var err error
		if content, err = staticNetwork(iface, in.IPv4, in.Subnet, in.Gateway, in.DNS); err != nil {
			return err
		}
	case "dhcp":
	default:
		return fail(400, "Mode must be dhcp or static.")
	}
	previous := readText(file)
	portsChanged := httpPort != oldHTTP || httpsPort != oldHTTPS
	if portsChanged && s.listeners != nil {
		// Port lama dan baru dibuka dulu di firewall agar jawaban ini tetap sampai.
		openWebPorts(uniquePorts(oldHTTP, oldHTTPS, httpPort, httpsPort)...)
		if err := s.listeners.apply(httpPort, httpsPort); err != nil {
			openWebPorts(oldHTTP, oldHTTPS)
			return fail(409, "That port is already used by another program or app.")
		}
		publishPorts(httpPort, httpsPort)
		time.AfterFunc(4*time.Second, func() {
			a, b := s.currentPorts()
			openWebPorts(a, b)
		})
	}
	if err := s.store.update(func(db *database) error {
		db.Settings["networkInterface"] = iface
		db.Settings["staticIpv4"], db.Settings["staticSubnet"], db.Settings["staticGateway"], db.Settings["staticDns"] = in.IPv4, in.Subnet, in.Gateway, in.DNS
		if in.HTTPSEnabled != nil {
			db.Settings["httpsEnabled"] = strconv.FormatBool(*in.HTTPSEnabled)
		}
		db.Settings["httpPort"], db.Settings["httpsPort"] = strconv.Itoa(httpPort), strconv.Itoa(httpsPort)
		db.Settings["dhcpFallbackAt"] = ""
		db.log(req.user.ID, req.user.Username, "settings.network", strings.ToUpper(in.Mode), iface, req.ip)
		return nil
	}); err != nil {
		return err
	}
	var redirect any
	changed := strings.TrimSpace(content) != previous
	if changed {
		if content == "" {
			if err := os.Remove(file); err != nil {
				return err
			}
		} else if err := os.WriteFile(file, []byte(content), 0o644); err != nil {
			return err
		}
	}
	if portsChanged || (changed && content != "") {
		host := r.Host
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		if changed && content != "" && in.IPv4 != "" {
			host = in.IPv4
		}
		scheme, port, usual := "http", httpPort, defaultHTTP
		if r.TLS != nil && (in.HTTPSEnabled == nil || *in.HTTPSEnabled) {
			scheme, port, usual = "https", httpsPort, defaultHTTPS
		}
		if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
			host = "[" + host + "]"
		}
		if port != usual {
			host += ":" + strconv.Itoa(port)
		}
		redirect = scheme + "://" + host
	}
	config := s.networkConfig()
	writeJSON(w, 200, obj{"config": config, "appliedToHost": changed || portsChanged, "redirectUrl": redirect})
	if changed {
		// Diterapkan sesudah jawaban terkirim, karena alamat bisa berubah.
		go func() {
			time.Sleep(time.Second)
			restartNetwork()
			if content != "" {
				s.guardNetwork(file, content, in.Gateway)
			}
		}()
	}
	return nil
}

func anyText(v any) string {
	switch n := v.(type) {
	case float64:
		return strconv.FormatFloat(n, 'f', -1, 64)
	case string:
		return n
	}
	return ""
}

func (s *server) overview(w http.ResponseWriter, r *http.Request, req *request) error {
	total, free := diskUsage(s.data)
	used := max(0, total-free)
	percent := 0.0
	if total > 0 {
		percent = math.Round(1000*float64(used)/float64(total)) / 10
	}
	measure := func(dir string) int64 {
		size, _ := s.sizes.get(dir, 2*time.Second)
		return size
	}
	mine := int64(0)
	if home, err := s.scopeBase(req.user, "personal"); err == nil {
		mine = measure(home)
	}
	users := []obj{}
	if req.user.Role == roleAdmin {
		for _, u := range s.users() {
			size := mine
			if u.ID != req.user.ID {
				if home, err := s.scopeBase(u, "personal"); err == nil {
					size = measure(home)
				}
			}
			users = append(users, obj{"id": u.ID, "username": u.Username, "displayName": u.DisplayName, "avatarUrl": avatarURL(u),
				"usedBytes": size, "quotaBytes": u.QuotaBytes})
		}
	}
	var drives any
	if req.user.Role == roleAdmin {
		if disks, system, err := scan(); err == nil {
			drives = drivesPayload(disks, system, diskUsage)
		}
	}
	writeJSON(w, 200, obj{"drives": drives, "storageRoot": s.data, "totalBytes": total, "usedBytes": used, "freeBytes": free, "usagePercent": percent,
		"breakdown":   obj{"usersBytes": measure(filepath.Join(s.data, "Users")), "trashBytes": measure(s.trashDir())},
		"currentUser": obj{"usedBytes": mine, "quotaBytes": req.user.QuotaBytes}, "users": users})
	return nil
}

func (s *server) activity(w http.ResponseWriter, r *http.Request, req *request) error {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 {
		limit = 120
	}
	wanted := q.Get("category")
	if wanted == "" {
		wanted = q.Get("filter")
	}
	search := strings.ToLower(strings.TrimSpace(q.Get("search")))
	classify := func(action string) string {
		kind, _, _ := strings.Cut(action, ".")
		switch {
		case kind == "auth" || action == "system.setup":
			return "auth"
		case kind == "file" || kind == "folder" || kind == "trash":
			return "file"
		case kind == "user":
			return "user"
		}
		return "system"
	}
	matches := func(values ...string) bool {
		return search == "" || slices.ContainsFunc(values, func(v string) bool { return strings.Contains(strings.ToLower(v), search) })
	}
	logs, accounts, sessions := []obj{}, []obj{}, []obj{}
	s.store.view(func(db *database) {
		type presence struct {
			count int
			row   *sessionRow
		}
		online := map[string]*presence{}
		for _, row := range db.Sessions {
			u := db.userByID(row.UserID)
			if u == nil || time.Now().After(row.Expires) {
				continue
			}
			p := online[u.ID]
			if p == nil {
				p = &presence{}
				online[u.ID] = p
			}
			p.count++
			if p.row == nil || row.LastSeen.After(p.row.LastSeen) {
				p.row = row
			}
			sessions = append(sessions, obj{"userId": u.ID, "username": u.Username, "displayName": u.DisplayName, "avatarUrl": avatarURL(*u),
				"ipAddress": row.IP, "lastSeenAt": stamp(row.LastSeen), "createdAt": stamp(row.CreatedAt)})
		}
		lastLogin := map[string]string{}
		for _, e := range db.Logs {
			if e.Action == "auth.login" || e.Action == "system.setup" {
				lastLogin[e.UserID] = e.Created
			}
		}
		for _, u := range db.Users {
			account := obj{"userId": u.ID, "username": u.Username, "displayName": u.DisplayName, "role": u.Role, "disabled": u.Disabled,
				"avatarUrl": avatarURL(*u), "isOnline": false, "activeSessionCount": 0, "ipAddress": "", "lastSeenAt": nil, "lastLoginAt": nil}
			ip := ""
			if p := online[u.ID]; p != nil {
				ip = p.row.IP
				account["isOnline"], account["activeSessionCount"], account["ipAddress"], account["lastSeenAt"] = true, p.count, ip, stamp(p.row.LastSeen)
			}
			if at := lastLogin[u.ID]; at != "" {
				account["lastLoginAt"] = at
			}
			if matches(u.Username, u.DisplayName, ip) {
				accounts = append(accounts, account)
			}
		}
		for _, e := range slices.Backward(db.Logs) {
			kind := classify(e.Action)
			if len(logs) >= min(limit, 300) {
				break
			}
			if (wanted == "auth" || wanted == "file" || wanted == "user") && kind != wanted {
				continue
			}
			display, role, avatar := e.Username, any(nil), (*string)(nil)
			if u := db.userByID(e.UserID); u != nil {
				display, role, avatar = u.DisplayName, u.Role, avatarURL(*u)
			}
			if !matches(e.Username, display, e.Action, e.Target, e.Details, e.IP) {
				continue
			}
			logs = append(logs, obj{"id": e.ID, "user_id": e.UserID, "username": e.Username, "displayName": display, "role": role,
				"avatarUrl": avatar, "isOnline": online[e.UserID] != nil, "category": kind, "action": e.Action, "target": e.Target,
				"details": e.Details, "ip_address": e.IP, "created_at": e.Created})
		}
	})
	writeJSON(w, 200, obj{"logs": logs, "accounts": accounts, "activeSessions": sessions})
	return nil
}

// checkAdminPassword meminta ulang sandi pengguna yang sedang masuk.
func (s *server) checkAdminPassword(req *request, password string) error {
	if !s.limits.allow("confirm:"+req.user.ID, 10, 15*time.Minute) {
		return fail(429, "Too many attempts. Try again later.")
	}
	if !verifyPassword(password, req.user.Password) {
		return fail(403, "Incorrect administrator password.")
	}
	return nil
}
