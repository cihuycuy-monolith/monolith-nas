// App Center: katalog CasaOS, aplikasi Docker Compose, dan pintasan web.
package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"monolithos/backend/internal/yaml"
)

type installedApp struct {
	ID          string `json:"id"`
	AppType     string `json:"appType"`
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Description string `json:"description"`
	IconURL     string `json:"iconUrl"`
	Category    string `json:"category"`
	TargetURL   string `json:"targetUrl"`
	WebPort     *int   `json:"webPort"`
	WebPath     string `json:"webPath"`
	ComposeYAML string `json:"composeYaml"`
	ComposeDir  string `json:"composeDir"`
	Status      string `json:"status"`
	HostPorts   []int  `json:"hostPorts,omitempty"` // dibuka di firewall (network_mode: host)
	ProxyPort   int    `json:"proxyPort,omitempty"` // port HTTPS untuk tampil di dalam jendela
	CreatedBy   string `json:"createdByUserId"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
}

type catalogSource struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	SourceType string  `json:"sourceType"`
	SourceURL  string  `json:"sourceUrl"`
	AppsCount  int     `json:"appsCount"`
	LastSynced *string `json:"lastSyncedAt"`
	CreatedAt  string  `json:"createdAt"`
}

type portSpec struct {
	ContainerPort string `json:"containerPort"`
	HostPort      string `json:"hostPort"`
	Protocol      string `json:"protocol"`
	Description   string `json:"description"`
}

type volumeSpec struct {
	ContainerPath string `json:"containerPath"`
	HostPath      string `json:"hostPath"`
	Description   string `json:"description"`
}

type envSpec struct {
	Key         string `json:"key"`
	Value       string `json:"value"`
	Description string `json:"description"`
}

type catalogApp struct {
	ID             string       `json:"id"`
	SourceID       string       `json:"sourceId"`
	SourceName     string       `json:"sourceName"`
	Slug           string       `json:"slug"`
	Name           string       `json:"name"`
	Tagline        string       `json:"tagline"`
	Description    string       `json:"description"`
	IconURL        string       `json:"iconUrl"`
	Category       string       `json:"category"`
	Developer      string       `json:"developer"`
	Version        string       `json:"version"`
	WebPort        *int         `json:"webPort"`
	WebPath        string       `json:"webPath"`
	Scheme         string       `json:"scheme"`
	DefaultPorts   []portSpec   `json:"defaultPorts"`
	DefaultVolumes []volumeSpec `json:"defaultVolumes"`
	DefaultEnvs    []envSpec    `json:"defaultEnvs"`
	Screenshots    []string     `json:"screenshots"`
	Thumbnail      string       `json:"thumbnail"`
	Tips           string       `json:"tips"`
	Website        string       `json:"website"`
	Repository     string       `json:"repository"`
	Docs           string       `json:"docs"`
	Featured       int          `json:"featured,omitempty"`    // urutan di unggulan
	Recommended    int          `json:"recommended,omitempty"` // urutan di rekomendasi
	RawCompose     string       `json:"-"`                     // dibaca saat memasang
}

type installJob struct {
	JobID     string  `json:"jobId"`
	AppID     string  `json:"appId"`
	Slug      string  `json:"slug"`
	Name      string  `json:"name"`
	Status    string  `json:"status"`
	Progress  int     `json:"progress"`
	Message   string  `json:"message"`
	Error     *string `json:"error"`
	UpdatedAt string  `json:"updatedAt"`
}

type appCenter struct {
	mu    sync.Mutex
	jobs  map[string]*installJob
	busy  map[string]bool // slug yang sedang dikerjakan
	cache map[string]cachedCatalog
}

type cachedCatalog struct {
	stamp time.Time
	apps  []catalogApp
}

func newAppCenter() *appCenter {
	return &appCenter{jobs: map[string]*installJob{}, busy: map[string]bool{}, cache: map[string]cachedCatalog{}}
}

var slugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

func slugify(name string) string {
	slug := strings.Trim(regexp.MustCompile(`[^a-z0-9]+`).ReplaceAllString(strings.ToLower(strings.TrimSpace(name)), "-"), "-")
	if len(slug) > 48 {
		slug = strings.Trim(slug[:48], "-")
	}
	if slug == "" {
		slug = "app-" + newID()[:6]
	}
	return slug
}

func httpURL(raw string) (string, bool) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", false
	}
	return u.String(), true
}

func timezone() string {
	if zone := strings.TrimSpace(readText("/etc/timezone")); zone != "" {
		return zone
	}
	if target, err := os.Readlink("/etc/localtime"); err == nil {
		if _, zone, ok := strings.Cut(target, "zoneinfo/"); ok {
			return zone
		}
	}
	return "UTC"
}

var variableRe = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)`)

// appEnv adalah variabel bawaan CasaOS. PUID/PGID 0 karena berkas di /DATA milik root.
func appEnv(slug string) map[string]string {
	return map[string]string{"AppID": slug, "PUID": "0", "PGID": "0", "TZ": timezone()}
}

func expand(value, slug string) string {
	env := appEnv(slug)
	return variableRe.ReplaceAllStringFunc(value, func(match string) string {
		parts := variableRe.FindStringSubmatch(match)
		name := parts[1] + parts[3]
		if v, ok := env[name]; ok {
			return v
		}
		if parts[2] != "" {
			return parts[2]
		}
		return match
	})
}

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func scalar(v any) string {
	switch n := v.(type) {
	case string:
		return n
	case int:
		return strconv.Itoa(n)
	case float64:
		return strconv.FormatFloat(n, 'f', -1, 64)
	case bool:
		return strconv.FormatBool(n)
	}
	return ""
}

func first(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// localized mengambil teks dari nilai biasa atau peta bahasa CasaOS.
func localized(v any) string {
	if m := asMap(v); m != nil {
		for _, key := range []string{"en_us", "en_US", "en"} {
			if s, ok := m[key].(string); ok {
				return strings.TrimSpace(s)
			}
		}
		for _, value := range m {
			return strings.TrimSpace(scalar(value))
		}
		return ""
	}
	return strings.TrimSpace(scalar(v))
}

func parsePort(raw any, slug string) (portSpec, bool) {
	if m := asMap(raw); m != nil {
		container := expand(scalar(m["target"]), slug)
		host := expand(first(scalar(m["published"]), container), slug)
		protocol := "tcp"
		if scalar(m["protocol"]) == "udp" {
			protocol = "udp"
		}
		return portSpec{container, host, protocol, ""}, container != ""
	}
	address, protocol, _ := strings.Cut(strings.TrimSpace(expand(scalar(raw), slug)), "/")
	if protocol != "udp" {
		protocol = "tcp"
	}
	pieces := strings.Split(address, ":")
	container := pieces[len(pieces)-1]
	host := container
	if len(pieces) > 1 && pieces[len(pieces)-2] != "" {
		host = pieces[len(pieces)-2]
	}
	return portSpec{container, host, protocol, ""}, container != ""
}

func parseVolume(raw any, slug string) (volumeSpec, string, bool) {
	if m := asMap(raw); m != nil {
		spec := volumeSpec{ContainerPath: expand(scalar(m["target"]), slug), HostPath: expand(scalar(m["source"]), slug)}
		mode := ""
		if m["read_only"] == true {
			mode = "ro"
		}
		return spec, mode, spec.ContainerPath != ""
	}
	parts := strings.Split(strings.TrimSpace(expand(scalar(raw), slug)), ":")
	switch len(parts) {
	case 1:
		return volumeSpec{ContainerPath: parts[0]}, "", parts[0] != ""
	case 2:
		return volumeSpec{ContainerPath: parts[1], HostPath: parts[0]}, "", parts[1] != ""
	}
	return volumeSpec{ContainerPath: parts[1], HostPath: parts[0]}, parts[2], parts[1] != ""
}

func parseEnvs(raw any, slug string) []envSpec {
	out := []envSpec{}
	switch list := raw.(type) {
	case []any:
		for _, item := range list {
			if key, value, ok := strings.Cut(scalar(item), "="); ok && key != "" {
				out = append(out, envSpec{Key: strings.TrimSpace(key), Value: expand(value, slug)})
			}
		}
	case map[string]any:
		for key, value := range list {
			out = append(out, envSpec{Key: key, Value: expand(scalar(value), slug)})
		}
		slices.SortFunc(out, func(a, b envSpec) int { return strings.Compare(a.Key, b.Key) })
	}
	return out
}

// mainService memilih layanan utama sebuah berkas compose.
func mainService(doc map[string]any) (map[string]any, map[string]any, string) {
	services := asMap(doc["services"])
	if len(services) == 0 {
		return nil, nil, ""
	}
	names := make([]string, 0, len(services))
	for name := range services {
		names = append(names, name)
	}
	slices.Sort(names)
	main := scalar(asMap(doc["x-casaos"])["main"])
	if asMap(services[main]) == nil {
		main = names[0]
	}
	return services, asMap(services[main]), main
}

func describe(list any) map[string]string {
	out := map[string]string{}
	items, _ := list.([]any)
	for _, item := range items {
		m := asMap(item)
		out[scalar(m["container"])] = localized(m["description"])
	}
	return out
}

func parseCatalog(data []byte, source catalogSource) ([]catalogApp, error) {
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, fail(400, "Invalid app catalog ZIP.")
	}
	apps, seen := []catalogApp{}, map[string]bool{}
	featured, recommended := appList(archive, "featured-apps.json"), appList(archive, "recommend-list.json")
	for _, entry := range archive.File {
		name := strings.ReplaceAll(entry.Name, `\`, "/")
		base := strings.ToLower(path.Base(name))
		if base != "docker-compose.yml" && base != "docker-compose.yaml" {
			continue
		}
		folder := path.Base(path.Dir(name))
		if folder == "." || folder == ".." || folder == "/" {
			continue
		}
		slug := slugify(folder)
		if seen[slug] || len(apps) >= 1000 {
			continue
		}
		file, err := entry.Open()
		if err != nil {
			continue
		}
		raw, err := io.ReadAll(io.LimitReader(file, 1<<20))
		file.Close()
		var doc map[string]any
		if err != nil || yaml.Unmarshal(raw, &doc) != nil {
			continue
		}
		services, service, _ := mainService(doc)
		if services == nil {
			continue
		}
		root, meta := asMap(doc["x-casaos"]), asMap(service["x-casaos"])
		if list, _ := root["architectures"].([]any); len(list) > 0 && !slices.Contains(list, any("amd64")) {
			continue
		}
		image := scalar(service["image"])
		tagline := unbrand(localized(root["tagline"]))
		app := catalogApp{ID: source.ID + ":" + slug, SourceID: source.ID, SourceName: source.Name, Slug: slug,
			Name:        first(localized(root["title"]), localized(doc["name"]), folder),
			Tagline:     tagline,
			Description: first(unbrand(localized(root["description"])), tagline, "Docker container application ("+first(image, slug)+")"),
			Category:    first(localized(root["category"]), "Utilities"),
			Developer:   first(unbrand(localized(root["developer"])), unbrand(localized(root["author"])), "Community"),
			Version:     "latest", WebPath: "/", Scheme: "http",
			DefaultPorts: []portSpec{}, DefaultVolumes: []volumeSpec{}, DefaultEnvs: []envSpec{},
			RawCompose: string(raw)}
		if icon, ok := httpURL(scalar(root["icon"])); ok {
			app.IconURL = icon
		}
		if i := strings.LastIndex(image, ":"); i > strings.LastIndex(image, "/") {
			app.Version = image[i+1:]
		}
		app.Version = first(scalar(root["version"]), app.Version)
		app.Screenshots = []string{}
		shots, _ := root["screenshot_link"].([]any)
		for _, shot := range shots {
			if link, ok := httpURL(scalar(shot)); ok && len(app.Screenshots) < 8 {
				app.Screenshots = append(app.Screenshots, link)
			}
		}
		link := func(key string) string {
			out, _ := httpURL(scalar(root[key]))
			return out
		}
		app.Thumbnail, app.Website, app.Repository, app.Docs = link("thumbnail"), link("website"), link("repo"), link("docs")
		app.Tips = unbrand(expand(localized(asMap(root["tips"])["before_install"]), slug))
		for _, name := range []string{slug, scalar(doc["name"])} {
			app.Featured = max(app.Featured, featured[appKey(name)])
			app.Recommended = max(app.Recommended, recommended[appKey(name)])
		}
		portText, volumeText, envText := describe(meta["ports"]), describe(meta["volumes"]), describe(meta["envs"])
		ports, _ := service["ports"].([]any)
		for _, item := range ports {
			if p, ok := parsePort(item, slug); ok {
				p.Description = portText[p.ContainerPort]
				app.DefaultPorts = append(app.DefaultPorts, p)
			}
		}
		volumes, _ := service["volumes"].([]any)
		for _, item := range volumes {
			if v, _, ok := parseVolume(item, slug); ok {
				v.Description = volumeText[v.ContainerPath]
				app.DefaultVolumes = append(app.DefaultVolumes, v)
			}
		}
		for _, e := range parseEnvs(service["environment"], slug) {
			e.Description = envText[e.Key]
			app.DefaultEnvs = append(app.DefaultEnvs, e)
		}
		port, _ := strconv.Atoi(expand(scalar(root["port_map"]), slug))
		if port < 1 && len(app.DefaultPorts) > 0 {
			port, _ = strconv.Atoi(app.DefaultPorts[0].HostPort)
		}
		if port > 0 && port <= 65535 {
			app.WebPort = &port
		}
		if index := strings.TrimSpace(scalar(root["index"])); index != "" {
			app.WebPath = "/" + strings.TrimPrefix(index, "/")
		}
		if scalar(root["scheme"]) == "https" {
			app.Scheme = "https"
		}
		seen[slug] = true
		apps = append(apps, app)
	}
	slices.SortFunc(apps, func(a, b catalogApp) int { return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)) })
	return apps, nil
}

type installInput struct {
	Slug, Name, Description, IconURL, Category, RawComposeYaml, CatalogAppID, WebPath string
	WebPort                                                                           *int
	Ports                                                                             []portSpec
	Volumes                                                                           []volumeSpec
	Envs                                                                              []envSpec
}

var envKeyRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// buildCompose menerapkan pilihan pengguna pada layanan utama. Folder data aplikasi
// selalu diarahkan ke appData/<slug>.
func buildCompose(in installInput, slug, appData string) (text string, webPort *int, hostPorts []int, err error) {
	var doc map[string]any
	if yaml.Unmarshal([]byte(in.RawComposeYaml), &doc) != nil {
		return "", nil, nil, fail(400, "Invalid docker-compose.yml structure.")
	}
	services, service, main := mainService(doc)
	if services == nil || service == nil {
		return "", nil, nil, fail(400, "docker-compose.yml must define at least one service.")
	}
	validPort := func(s string) int {
		n, err := strconv.Atoi(strings.TrimSpace(s))
		if err != nil || n < 1 || n > 65535 {
			return 0
		}
		return n
	}
	if in.WebPort != nil && *in.WebPort > 0 && *in.WebPort <= 65535 {
		webPort = in.WebPort
	}
	ports := in.Ports
	if len(ports) == 0 {
		list, _ := service["ports"].([]any)
		for _, item := range list {
			if p, ok := parsePort(item, slug); ok {
				ports = append(ports, p)
			}
		}
	}
	hostNetwork := scalar(service["network_mode"]) == "host"
	mapped := []any{}
	for _, p := range ports {
		container, host := validPort(p.ContainerPort), validPort(first(p.HostPort, p.ContainerPort))
		// Rentang port (8000-8010) dibiarkan apa adanya.
		if container == 0 || host == 0 {
			if regexp.MustCompile(`^\d+-\d+$`).MatchString(p.ContainerPort) && regexp.MustCompile(`^\d+-\d+$`).MatchString(p.HostPort) {
				mapped = append(mapped, p.HostPort+":"+p.ContainerPort+udpSuffix(p.Protocol))
				continue
			}
			return "", nil, nil, fail(400, "Invalid port number mapping: "+p.HostPort+":"+p.ContainerPort)
		}
		if webPort == nil && p.Protocol != "udp" {
			webPort = &host
		}
		if hostNetwork {
			hostPorts = append(hostPorts, container)
			continue
		}
		mapped = append(mapped, strconv.Itoa(host)+":"+strconv.Itoa(container)+udpSuffix(p.Protocol))
	}
	if hostNetwork {
		delete(service, "ports")
		if webPort != nil {
			hostPorts = append(hostPorts, *webPort)
		}
	} else if len(mapped) > 0 {
		service["ports"] = mapped
	}

	for _, raw := range services {
		dropMissingDevices(asMap(raw))
	}

	base := path.Join(appData, slug)
	appDataRe := regexp.MustCompile(`^/DATA/AppData/[^/]+/?`)
	place := func(host string, index int) (string, error) {
		host = strings.TrimSpace(host)
		if strings.Contains(host, "..") || strings.ContainsAny(host, "\x00:") {
			return "", fail(400, "Invalid host volume path: "+host)
		}
		if host == "" || strings.HasPrefix(host, "/DATA/AppData") || strings.HasPrefix(host, "./") {
			sub := strings.TrimPrefix(appDataRe.ReplaceAllString(host, ""), "./")
			return path.Join(base, first(sub, "vol-"+strconv.Itoa(index))), nil
		}
		return host, nil
	}
	current, _ := service["volumes"].([]any)
	modes := map[string]string{}
	var existing []volumeSpec
	for _, item := range current {
		if v, mode, ok := parseVolume(item, slug); ok {
			modes[v.ContainerPath] = mode
			existing = append(existing, v)
		}
	}
	volumes := in.Volumes
	if len(volumes) == 0 {
		volumes = existing
	}
	binds := []any{}
	for i, v := range volumes {
		target := strings.TrimSpace(v.ContainerPath)
		if target == "" || strings.Contains(target, "..") || strings.ContainsAny(target, "\x00:") {
			return "", nil, nil, fail(400, "Invalid container volume path: "+target)
		}
		// Volume bernama (bukan alamat) dibiarkan milik Docker.
		source := strings.TrimSpace(v.HostPath)
		if source == "" || strings.ContainsAny(source, "/") {
			if source, err = place(source, i); err != nil {
				return "", nil, nil, err
			}
		}
		if missingSystemPath(source) {
			continue
		}
		if mode := modes[target]; mode != "" {
			target += ":" + mode
		}
		binds = append(binds, source+":"+target)
	}
	if len(binds) > 0 {
		service["volumes"] = binds
	} else {
		delete(service, "volumes")
	}
	if len(in.Envs) > 0 {
		env := map[string]any{}
		for _, item := range in.Envs {
			key := strings.TrimSpace(item.Key)
			if key == "" {
				continue
			}
			if !envKeyRe.MatchString(key) {
				return "", nil, nil, fail(400, "Invalid environment variable key: "+key)
			}
			env[key] = strings.ReplaceAll(item.Value, "$", "$$") // nilai dari formulir dipakai apa adanya
		}
		service["environment"] = env
	}
	services[main] = service
	if service["restart"] == nil {
		service["restart"] = "unless-stopped"
	}
	out, err := yaml.Marshal(doc)
	if err != nil {
		return "", nil, nil, err
	}
	return string(out), webPort, hostPorts, nil
}

var pathExists = func(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// Aplikasi toko sering menyebut perangkat papan tertentu (mis. Raspberry Pi).
// Docker menolak memulai kontainer bila perangkatnya tidak ada.
func dropMissingDevices(service map[string]any) {
	list, ok := service["devices"].([]any)
	if !ok {
		return
	}
	kept := []any{}
	for _, item := range list {
		host, _, _ := strings.Cut(scalar(item), ":")
		if !strings.HasPrefix(host, "/dev/") || pathExists(host) {
			kept = append(kept, item)
		}
	}
	if len(kept) == 0 {
		delete(service, "devices")
		return
	}
	service["devices"] = kept
}

// Folder sistem seperti /opt/vc/lib tidak bisa dibuat di sistem baca-saja.
func missingSystemPath(source string) bool {
	return (strings.HasPrefix(source, "/opt/") || strings.HasPrefix(source, "/usr/")) && !pathExists(source)
}

func udpSuffix(protocol string) string {
	if protocol == "udp" {
		return "/udp"
	}
	return ""
}

// --- Docker ---

func (s *server) appsDir(slug string) string   { return filepath.Join(s.state, "apps", slug) }
func (s *server) catalogFile(id string) string { return filepath.Join(s.state, "catalogs", id+".zip") }
func (s *server) appDataRoot() string          { return filepath.Join(s.data, "AppData") }
func (s *server) composeFile(slug string) string {
	return filepath.Join(s.appsDir(slug), "docker-compose.yml")
}

func (s *server) compose(ctx context.Context, slug string, args ...string) error {
	full := append([]string{"compose", "-p", "monolith-" + strings.ReplaceAll(slug, ".", "-"), "-f", s.composeFile(slug)}, args...)
	cmd := exec.CommandContext(ctx, "docker", full...)
	cmd.Dir = s.appsDir(slug)
	cmd.Env = os.Environ()
	for key, value := range appEnv(slug) {
		cmd.Env = append(cmd.Env, key+"="+value)
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		if len(lines) > 3 {
			lines = lines[len(lines)-3:]
		}
		return fail(400, clip(strings.Join(lines, " "), 600, "Docker command failed."))
	}
	return nil
}

func dockerAvailable(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, "docker", "info", "--format", "{{.ServerVersion}}").Run() == nil
}

// containerStates memetakan proyek compose ke "running" atau "stopped".
func containerStates(ctx context.Context) map[string]string {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "docker", "ps", "-a", "--format", `{{.Label "com.docker.compose.project"}} {{.State}}`).Output()
	if err != nil {
		return nil
	}
	states := map[string]string{}
	for line := range strings.Lines(string(out)) {
		if project, state, ok := strings.Cut(strings.TrimSpace(line), " "); ok {
			if state == "running" {
				states[project] = "running"
			} else if states[project] == "" {
				states[project] = "stopped"
			}
		}
	}
	return states
}

// openAppPorts menyamakan port aplikasi ber-network host di firewall.
func (s *server) openAppPorts() {
	if _, err := exec.LookPath("nft"); err != nil || s.data != "/DATA" {
		return
	}
	var ports []string
	s.store.view(func(db *database) {
		for _, app := range db.Apps {
			for _, port := range app.HostPorts {
				if port != 80 && port != 443 {
					ports = append(ports, strconv.Itoa(port))
				}
			}
		}
	})
	slices.Sort(ports)
	ports = slices.Compact(ports)
	exec.Command("nft", "flush", "set", "inet", "monolith", "app_ports").Run()
	if len(ports) > 0 {
		exec.Command("nft", "add", "element", "inet", "monolith", "app_ports", "{ "+strings.Join(ports, ", ")+" }").Run()
	}
}

// --- katalog ---

var otherBrands = regexp.MustCompile(`(?i)\b(casaos|zimaos|zimacube|zimaboard|zimablade|icewhaletech|icewhale)\b`)

// unbrand menyesuaikan teks toko yang ditulis untuk sistem lain. Lisensi dan
// atribusi katalog ditampilkan terpisah di Settings → About.
func unbrand(text string) string {
	return otherBrands.ReplaceAllString(text, "MonolithOS")
}

// publicSources menyembunyikan alamat katalog bawaan dari antarmuka.
func (s *server) publicSources() []catalogSource {
	out := s.catalogSources()
	for i := range out {
		if out[i].ID == defaultCatalogID {
			out[i].SourceURL = ""
		}
	}
	return out
}

func (s *server) catalogSources() []catalogSource {
	out := []catalogSource{}
	s.store.view(func(db *database) {
		for _, c := range db.Catalogs {
			if c.ID != retiredCatalogID {
				entry := *c
				if entry.ID == defaultCatalogID {
					entry.Name = defaultCatalogName // nama lama tersimpan di database
				}
				out = append(out, entry)
			}
		}
	})
	if !slices.ContainsFunc(out, func(c catalogSource) bool { return c.ID == defaultCatalogID }) {
		builtin := catalogSource{ID: defaultCatalogID, Name: defaultCatalogName, SourceType: "url", SourceURL: defaultCatalogURL, CreatedAt: now()}
		builtin.AppsCount = officialAppCount()
		out = append([]catalogSource{builtin}, out...)
	}
	return out
}

func (s *server) findCatalog(id string) (catalogSource, bool) {
	for _, c := range s.catalogSources() {
		if c.ID == id {
			return c, true
		}
	}
	return catalogSource{}, false
}

func (s *server) saveCatalog(source catalogSource) error {
	return s.store.update(func(db *database) error {
		for i, c := range db.Catalogs {
			if c.ID == source.ID {
				db.Catalogs[i] = &source
				return nil
			}
		}
		db.Catalogs = append(db.Catalogs, &source)
		return nil
	})
}

// storeCatalog memeriksa arsip, menyimpannya, lalu mencatat sumbernya.
func (s *server) storeCatalog(source catalogSource, data []byte) (catalogSource, error) {
	apps, err := parseCatalog(data, source)
	if err != nil {
		return source, err
	}
	if len(apps) == 0 {
		return source, fail(400, "No applications found in this catalog archive.")
	}
	file := s.catalogFile(source.ID)
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return source, err
	}
	if err := os.WriteFile(file, data, 0o600); err != nil {
		return source, err
	}
	at := now()
	source.AppsCount, source.LastSynced = len(apps), &at
	return source, s.saveCatalog(source)
}

func (s *server) syncCatalog(ctx context.Context, id string) (catalogSource, error) {
	source, ok := s.findCatalog(id)
	if !ok {
		return source, fail(404, "Catalog source not found.")
	}
	if source.SourceType == "zip" {
		data, err := os.ReadFile(s.catalogFile(id))
		if err != nil {
			return source, fail(400, "Uploaded catalog archive file is missing.")
		}
		return s.storeCatalog(source, data)
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, source.SourceURL, nil)
	if err != nil {
		return source, fail(400, "Invalid URL format.")
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return source, fail(400, "Unable to download the catalog. Check the internet connection.")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return source, fail(400, "Failed to fetch catalog archive (HTTP "+strconv.Itoa(response.StatusCode)+").")
	}
	dir := filepath.Dir(s.catalogFile(id))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return source, err
	}
	temp, err := os.CreateTemp(dir, "unduh-*.zip")
	if err != nil {
		return source, err
	}
	defer os.Remove(temp.Name())
	defer temp.Close()
	size, err := io.Copy(temp, io.LimitReader(response.Body, maxDownloadBytes+1))
	if err != nil {
		return source, fail(400, "Catalog download was interrupted.")
	}
	if size > maxDownloadBytes {
		return source, fail(400, "Downloaded catalog ZIP exceeds 600 MB limit.")
	}
	data, err := slimCatalog(temp, size)
	if err != nil {
		return source, err
	}
	return s.storeCatalog(source, data)
}

func (s *server) catalogApps() (apps []catalogApp, problem any) {
	apps = []catalogApp{}
	seen := map[string]bool{}
	for _, source := range s.catalogSources() {
		stamp, read, ok := s.catalogData(source.ID)
		if !ok {
			continue
		}
		s.apps.mu.Lock()
		cached := s.apps.cache[source.ID]
		s.apps.mu.Unlock()
		if !cached.stamp.Equal(stamp) {
			data, err := read()
			if err == nil {
				cached.apps, err = parseCatalog(data, source)
			}
			if err != nil {
				problem = "Failed to read catalog " + source.Name
				continue
			}
			cached.stamp = stamp
			s.apps.mu.Lock()
			s.apps.cache[source.ID] = cached
			s.apps.mu.Unlock()
		}
		for _, app := range cached.apps {
			if !seen[app.Slug] {
				seen[app.Slug] = true
				apps = append(apps, app)
			}
		}
	}
	return apps, problem
}

// --- aplikasi terpasang ---

// failInterrupted menandai instalasi yang terputus oleh restart layanan.
func (s *server) failInterrupted() {
	s.store.view(func(db *database) {
		for _, app := range db.Apps {
			if app.Status == "installing" {
				app.Status = "error"
			}
		}
	})
}

func (s *server) findApp(id string) (installedApp, bool) {
	var out installedApp
	var ok bool
	s.store.view(func(db *database) {
		for _, app := range db.Apps {
			if app.ID == id {
				out, ok = *app, true
			}
		}
	})
	return out, ok
}

func (s *server) saveApp(app installedApp) error {
	app.UpdatedAt = now()
	return s.store.update(func(db *database) error {
		for i, a := range db.Apps {
			if a.ID == app.ID {
				db.Apps[i] = &app
				return nil
			}
		}
		db.Apps = append(db.Apps, &app)
		return nil
	})
}

func (s *server) lockApp(slug string) bool {
	s.apps.mu.Lock()
	defer s.apps.mu.Unlock()
	if s.apps.busy[slug] {
		return false
	}
	s.apps.busy[slug] = true
	return true
}

func (s *server) unlockApp(slug string) {
	s.apps.mu.Lock()
	defer s.apps.mu.Unlock()
	delete(s.apps.busy, slug)
}

func (s *server) setJob(job installJob) {
	job.UpdatedAt = now()
	s.apps.mu.Lock()
	defer s.apps.mu.Unlock()
	s.apps.jobs[job.JobID] = &job
}

func (s *server) installApp(req *request, in installInput) (installJob, installedApp, error) {
	var job installJob
	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if !slugRe.MatchString(slug) || strings.Contains(slug, "..") {
		return job, installedApp{}, fail(400, "Invalid application identifier.")
	}
	var match catalogApp
	apps, _ := s.catalogApps()
	for _, a := range apps {
		if a.ID == in.CatalogAppID || (match.ID == "" && a.Slug == slug) {
			match = a
		}
	}
	in.RawComposeYaml = first(in.RawComposeYaml, match.RawCompose)
	if in.RawComposeYaml == "" {
		return job, installedApp{}, fail(400, "Docker Compose manifest for this application was not found.")
	}
	if in.WebPort == nil {
		in.WebPort = match.WebPort
	}
	compose, webPort, hostPorts, err := buildCompose(in, slug, s.appDataRoot())
	if err != nil {
		return job, installedApp{}, err
	}
	if !s.lockApp(slug) {
		return job, installedApp{}, fail(409, "This application is busy. Try again shortly.")
	}
	compose, moved, err := s.moveBusyPorts(compose, slug, hostPorts)
	if err != nil {
		s.unlockApp(slug)
		return job, installedApp{}, err
	}
	note := ""
	for from, to := range moved {
		note += " Port " + strconv.Itoa(from) + " was in use, so port " + strconv.Itoa(to) + " is used instead."
	}
	if webPort != nil && moved[*webPort] != 0 {
		to := moved[*webPort]
		webPort = &to
	}
	if err := os.MkdirAll(s.appsDir(slug), 0o700); err != nil {
		s.unlockApp(slug)
		return job, installedApp{}, err
	}
	if err := os.WriteFile(s.composeFile(slug), []byte(compose), 0o600); err != nil {
		s.unlockApp(slug)
		return job, installedApp{}, err
	}
	name := clip(first(in.Name, match.Name), 80, slug)
	app := installedApp{ID: "docker:" + slug, AppType: "docker", Slug: slug, Name: name,
		Description: clip(first(in.Description, match.Description), 300, ""), Category: clip(first(in.Category, match.Category), 40, "Docker"),
		WebPort: webPort, WebPath: "/" + strings.TrimPrefix(first(in.WebPath, match.WebPath), "/"), ComposeYAML: compose,
		ComposeDir: s.appsDir(slug), Status: "installing", HostPorts: hostPorts, CreatedBy: req.user.ID, CreatedAt: now()}
	if icon, ok := httpURL(first(in.IconURL, match.IconURL)); ok {
		app.IconURL = icon
	}
	app.ProxyPort = s.freeProxyPort(app.ID)
	if err := s.saveApp(app); err != nil {
		s.unlockApp(slug)
		return job, app, err
	}
	s.openAppPorts()
	s.syncProxies()
	job = installJob{JobID: "app-job-" + newID(), AppID: app.ID, Slug: slug, Name: name, Status: "running", Progress: 20,
		Message: "Preparing container configuration for " + name + "..."}
	s.setJob(job)
	go func() {
		defer s.unlockApp(slug)
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Minute)
		defer cancel()
		done := job
		done.Progress, done.Message = 40, "Downloading the image for "+name+"..."
		s.setJob(done)
		err := s.compose(ctx, slug, "pull", "--ignore-pull-failures")
		if err == nil {
			done.Progress, done.Message = 80, "Starting "+name+"..."
			s.setJob(done)
			err = s.compose(ctx, slug, "up", "-d", "--remove-orphans")
		}
		done.Progress = 100
		if err != nil {
			app.Status = "error"
			message := err.Error()
			done.Status, done.Message, done.Error = "failed", message, &message
		} else {
			app.Status = "running"
			done.Status, done.Message = "completed", name+" is running."+note
		}
		s.saveApp(app)
		s.setJob(done)
	}()
	return job, app, nil
}

func (s *server) removeApp(ctx context.Context, app installedApp) error {
	if app.AppType == "docker" {
		if !s.lockApp(app.Slug) {
			return fail(409, "This application is busy. Try again shortly.")
		}
		defer s.unlockApp(app.Slug)
		if _, err := os.Stat(s.composeFile(app.Slug)); err == nil && dockerAvailable(ctx) {
			if err := s.compose(ctx, app.Slug, "down", "--remove-orphans"); err != nil {
				return err
			}
		}
		if slugRe.MatchString(app.Slug) {
			os.RemoveAll(s.appsDir(app.Slug))
		}
	}
	err := s.store.update(func(db *database) error {
		db.Apps = slices.DeleteFunc(db.Apps, func(a *installedApp) bool { return a.ID == app.ID })
		for _, u := range db.Users {
			u.Preferences.DockAppIDs = slices.DeleteFunc(slices.Clone(u.Preferences.DockAppIDs), func(id string) bool { return id == app.ID })
		}
		return nil
	})
	s.openAppPorts()
	s.syncProxies()
	return err
}

func (s *server) appRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/apps/status", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		available := dockerAvailable(r.Context())
		mode, message := "debian_helper", "Docker Engine is active."
		if !available {
			mode, message = "preview_inactive", "Docker Engine is not running."
		}
		writeJSON(w, 200, obj{"docker": obj{"available": available, "installedOnHost": true, "helperReady": available, "mode": mode, "message": message}})
		return nil
	}))

	mux.HandleFunc("GET /api/apps/installed", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		apps := []installedApp{}
		s.store.view(func(db *database) {
			for _, a := range db.Apps {
				apps = append(apps, *a)
			}
		})
		states := containerStates(r.Context())
		for i := range apps {
			a := &apps[i]
			if state := states["monolith-"+strings.ReplaceAll(a.Slug, ".", "-")]; a.AppType == "docker" && a.Status != "installing" && state != "" {
				a.Status = state
			}
			// Isi compose bisa memuat sandi aplikasi, jadi hanya untuk admin.
			if req.user.Role != roleAdmin {
				a.ComposeYAML, a.ComposeDir = "", ""
			}
		}
		writeJSON(w, 200, obj{"apps": apps})
		return nil
	}))

	mux.HandleFunc("GET /api/apps/catalog", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		apps, problem := s.catalogApps()
		writeJSON(w, 200, obj{"sources": s.publicSources(), "apps": apps, "syncError": problem})
		return nil
	}))

	mux.HandleFunc("GET /api/apps/catalogs", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		writeJSON(w, 200, obj{"sources": s.publicSources()})
		return nil
	}))

	mux.HandleFunc("POST /api/apps/catalogs", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in struct{ Name, URL string }
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		name := clip(in.Name, 64, "")
		address, ok := httpURL(in.URL)
		if name == "" || !ok {
			return fail(400, "Catalog name and a valid http:// or https:// URL are required.")
		}
		source := catalogSource{ID: "url-" + slugify(name) + "-" + newID()[:4], Name: name, SourceType: "url", SourceURL: address, CreatedAt: now()}
		if err := s.saveCatalog(source); err != nil {
			return err
		}
		source, err := s.syncCatalog(r.Context(), source.ID)
		if err != nil {
			return err
		}
		s.record(req, "apps.catalog.add", source.Name, source.SourceURL)
		writeJSON(w, 201, obj{"source": source})
		return nil
	}))

	mux.HandleFunc("POST /api/apps/catalogs/upload", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		r.Body = http.MaxBytesReader(w, r.Body, maxCatalogBytes+1<<20)
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			return fail(413, "Catalog ZIP exceeds 45 MB limit.")
		}
		defer r.MultipartForm.RemoveAll()
		var data []byte
		filename := ""
		for _, files := range r.MultipartForm.File {
			file, err := files[0].Open()
			if err != nil {
				return err
			}
			data, err = io.ReadAll(file)
			file.Close()
			if err != nil {
				return err
			}
			filename = files[0].Filename
			break
		}
		if len(data) == 0 {
			return fail(400, "Please upload a valid .zip catalog file.")
		}
		name := clip(first(r.FormValue("name"), strings.TrimSuffix(filename, ".zip")), 64, "Uploaded Catalog")
		source, err := s.storeCatalog(catalogSource{ID: "zip-" + slugify(name) + "-" + newID()[:4], Name: name, SourceType: "zip", CreatedAt: now()}, data)
		if err != nil {
			return err
		}
		s.record(req, "apps.catalog.upload", source.Name, strconv.Itoa(source.AppsCount)+" applications parsed")
		writeJSON(w, 201, obj{"source": source, "appsCount": source.AppsCount})
		return nil
	}))

	mux.HandleFunc("POST /api/apps/catalogs/{id}/sync", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		source, err := s.syncCatalog(r.Context(), r.PathValue("id"))
		if err != nil {
			return err
		}
		writeJSON(w, 200, obj{"source": source})
		return nil
	}))

	mux.HandleFunc("DELETE /api/apps/catalogs/{id}", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		id := r.PathValue("id")
		if id == defaultCatalogID {
			return fail(400, "The built-in app store cannot be deleted.")
		}
		if _, ok := s.findCatalog(id); !ok {
			return fail(404, "Catalog source not found.")
		}
		os.Remove(s.catalogFile(id))
		if err := s.store.update(func(db *database) error {
			db.Catalogs = slices.DeleteFunc(db.Catalogs, func(c *catalogSource) bool { return c.ID == id })
			return nil
		}); err != nil {
			return err
		}
		writeJSON(w, 200, obj{"ok": true})
		return nil
	}))

	mux.HandleFunc("POST /api/apps/docker/install", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in installInput
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		if !dockerAvailable(r.Context()) {
			return fail(503, "Docker Engine is not running.")
		}
		job, app, err := s.installApp(req, in)
		if err != nil {
			return err
		}
		s.record(req, "apps.docker.install", app.Name, app.Slug)
		writeJSON(w, 202, obj{"jobId": job.JobID, "app": app})
		return nil
	}))

	mux.HandleFunc("GET /api/apps/install-status/{id}", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		s.apps.mu.Lock()
		job := s.apps.jobs[r.PathValue("id")]
		var out []byte
		if job != nil {
			out, _ = json.Marshal(job)
		}
		s.apps.mu.Unlock()
		if out == nil {
			return fail(404, "Installation job not found.")
		}
		writeJSON(w, 200, obj{"job": json.RawMessage(out)})
		return nil
	}))

	mux.HandleFunc("POST /api/apps/installed/{id}/control", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in struct{ Action string }
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		args := map[string][]string{"start": {"up", "-d"}, "stop": {"stop"}, "restart": {"restart"}}[in.Action]
		if args == nil {
			return fail(400, "Action must be start, stop, or restart.")
		}
		app, ok := s.findApp(r.PathValue("id"))
		if !ok || app.AppType != "docker" {
			return fail(404, "Application not found.")
		}
		if !s.lockApp(app.Slug) {
			return fail(409, "This application is busy. Try again shortly.")
		}
		defer s.unlockApp(app.Slug)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		if err := s.compose(ctx, app.Slug, args...); err != nil {
			return err
		}
		app.Status = "running"
		if in.Action == "stop" {
			app.Status = "stopped"
		}
		if err := s.saveApp(app); err != nil {
			return err
		}
		s.record(req, "apps.docker."+in.Action, app.Name, app.Status)
		writeJSON(w, 200, obj{"app": app})
		return nil
	}))

	mux.HandleFunc("POST /api/apps/webapp", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in struct{ Name, TargetURL, IconURL, Category, Description string }
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		name := strings.TrimSpace(in.Name)
		if name == "" || len([]rune(name)) > 80 {
			return fail(400, "Application name must be between 1 and 80 characters.")
		}
		target, ok := httpURL(in.TargetURL)
		if !ok {
			return fail(400, "Only http:// and https:// URLs are permitted.")
		}
		slug := slugify(name)
		if _, taken := s.findApp("webapp:" + slug); taken {
			slug += "-" + newID()[:4]
		}
		app := installedApp{ID: "webapp:" + slug, AppType: "webapp", Slug: slug, Name: name, Description: clip(in.Description, 300, target),
			Category: clip(in.Category, 40, "Web Apps"), TargetURL: target, WebPath: "/", Status: "running", CreatedBy: req.user.ID, CreatedAt: now()}
		if icon, ok := httpURL(in.IconURL); ok {
			app.IconURL = icon
		}
		if err := s.saveApp(app); err != nil {
			return err
		}
		s.record(req, "apps.webapp.create", app.Name, app.TargetURL)
		writeJSON(w, 201, obj{"app": app})
		return nil
	}))

	mux.HandleFunc("DELETE /api/apps/installed/{id}", s.authed(func(w http.ResponseWriter, r *http.Request, req *request) error {
		app, ok := s.findApp(r.PathValue("id"))
		if !ok {
			return fail(404, "Application not found.")
		}
		if req.user.Role != roleAdmin && (app.AppType != "webapp" || app.CreatedBy != req.user.ID) {
			return fail(403, "Only the creator or administrator can remove this application.")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		if err := s.removeApp(ctx, app); err != nil {
			return err
		}
		s.record(req, "apps.uninstall", app.Name, app.ID)
		writeJSON(w, 200, obj{"ok": true})
		return nil
	}))
}
