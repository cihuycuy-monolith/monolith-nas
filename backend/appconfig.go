package main

// Pengaturan aplikasi Docker yang sudah terpasang (Settings → Apps).

import (
	"context"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"monolithos/backend/internal/yaml"
)

type appConfig struct {
	Name        string       `json:"name"`
	WebPort     *int         `json:"webPort"`
	WebPath     string       `json:"webPath"`
	Ports       []portSpec   `json:"ports"`
	Volumes     []volumeSpec `json:"volumes"`
	Envs        []envSpec    `json:"envs"`
	ComposeYaml string       `json:"composeYaml"`
}

// literal membaca nilai seperti yang akan diterima kontainer: "$$" adalah tanda
// dolar biasa, sedangkan variabel bawaan CasaOS diisi.
func literal(value, slug string) string {
	parts := strings.Split(value, "$$")
	for i := range parts {
		parts[i] = expand(parts[i], slug)
	}
	return strings.Join(parts, "$")
}

func readConfig(compose, slug string) (ports []portSpec, volumes []volumeSpec, envs []envSpec) {
	ports, volumes, envs = []portSpec{}, []volumeSpec{}, []envSpec{}
	var doc map[string]any
	if yaml.Unmarshal([]byte(compose), &doc) != nil {
		return
	}
	_, service, _ := mainService(doc)
	list, _ := service["ports"].([]any)
	for _, item := range list {
		if p, ok := parsePort(item, slug); ok {
			ports = append(ports, p)
		}
	}
	list, _ = service["volumes"].([]any)
	for _, item := range list {
		if v, _, ok := parseVolume(item, slug); ok {
			volumes = append(volumes, v)
		}
	}
	switch env := service["environment"].(type) {
	case []any:
		for _, item := range env {
			if key, value, ok := strings.Cut(scalar(item), "="); ok && key != "" {
				envs = append(envs, envSpec{Key: strings.TrimSpace(key), Value: literal(value, slug)})
			}
		}
	case map[string]any:
		for key, value := range env {
			envs = append(envs, envSpec{Key: key, Value: literal(scalar(value), slug)})
		}
		slices.SortFunc(envs, func(a, b envSpec) int { return strings.Compare(a.Key, b.Key) })
	}
	return
}

// editCompose menerapkan isian formulir pada compose yang tersimpan. Daftar yang
// dikosongkan pengguna benar-benar dihapus.
func editCompose(old string, in appConfig, app installedApp, appData string) (string, *int, []int, error) {
	var doc map[string]any
	if yaml.Unmarshal([]byte(old), &doc) != nil {
		return "", nil, nil, fail(400, "The stored docker-compose.yml is not valid.")
	}
	services, service, main := mainService(doc)
	if service == nil {
		return "", nil, nil, fail(400, "The stored docker-compose.yml has no service.")
	}
	if len(in.Ports) == 0 {
		delete(service, "ports")
	}
	if len(in.Volumes) == 0 {
		delete(service, "volumes")
	}
	if len(in.Envs) == 0 {
		delete(service, "environment")
	}
	services[main] = service
	base, err := yaml.Marshal(doc)
	if err != nil {
		return "", nil, nil, err
	}
	compose, webPort, hostPorts, err := buildCompose(installInput{RawComposeYaml: string(base), WebPort: in.WebPort,
		Ports: in.Ports, Volumes: in.Volumes, Envs: in.Envs}, app.Slug, appData)
	if err != nil {
		return "", nil, nil, err
	}
	if scalar(service["network_mode"]) == "host" && len(in.Ports) == 0 {
		hostPorts = slices.Clone(app.HostPorts) // daftar port tidak ada di compose
		if webPort != nil {
			hostPorts = append(hostPorts, *webPort)
		}
		hostPorts = uniquePorts(hostPorts...)
	}
	return compose, webPort, hostPorts, nil
}

func (s *server) appConfigRoutes(mux *http.ServeMux) {
	find := func(r *http.Request) (installedApp, error) {
		app, ok := s.findApp(r.PathValue("id"))
		if !ok || app.AppType != "docker" {
			return app, fail(404, "Application not found.")
		}
		return app, nil
	}

	mux.HandleFunc("GET /api/apps/installed/{id}/config", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		app, err := find(r)
		if err != nil {
			return err
		}
		out := appConfig{Name: app.Name, WebPort: app.WebPort, WebPath: app.WebPath, ComposeYaml: app.ComposeYAML}
		out.Ports, out.Volumes, out.Envs = readConfig(app.ComposeYAML, app.Slug)
		writeJSON(w, 200, obj{"config": out})
		return nil
	}))

	mux.HandleFunc("PUT /api/apps/installed/{id}/config", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		var in struct {
			appConfig
			Mode string `json:"mode"` // form atau yaml
		}
		if err := readBody(w, r, &in); err != nil {
			return err
		}
		app, err := find(r)
		if err != nil {
			return err
		}
		if in.WebPort != nil && (*in.WebPort < 1 || *in.WebPort > 65535) {
			in.WebPort = nil
		}
		compose, webPort, hostPorts := in.ComposeYaml, in.WebPort, app.HostPorts
		if in.Mode == "yaml" {
			var doc map[string]any
			if yaml.Unmarshal([]byte(compose), &doc) != nil {
				return fail(400, "Invalid docker-compose.yml structure.")
			}
			_, service, _ := mainService(doc)
			if service == nil {
				return fail(400, "docker-compose.yml must define at least one service.")
			}
			hostPorts = nil
			if scalar(service["network_mode"]) == "host" {
				hostPorts = slices.Clone(app.HostPorts)
				if webPort != nil {
					hostPorts = uniquePorts(append(hostPorts, *webPort)...)
				}
			}
		} else if compose, webPort, hostPorts, err = editCompose(app.ComposeYAML, in.appConfig, app, s.appDataRoot()); err != nil {
			return err
		}
		if !dockerAvailable(r.Context()) {
			return fail(503, "Docker Engine is not running.")
		}
		if !s.lockApp(app.Slug) {
			return fail(409, "This application is busy. Try again shortly.")
		}
		old := app
		app.Name = clip(in.Name, 80, app.Name)
		app.WebPort, app.WebPath = webPort, "/"+strings.TrimPrefix(in.WebPath, "/")
		app.ComposeYAML, app.HostPorts, app.Status = compose, hostPorts, "installing"
		if err := os.WriteFile(s.composeFile(app.Slug), []byte(compose), 0o600); err != nil {
			s.unlockApp(app.Slug)
			return err
		}
		if err := s.saveApp(app); err != nil {
			s.unlockApp(app.Slug)
			return err
		}
		job := installJob{JobID: "app-job-" + newID(), AppID: app.ID, Slug: app.Slug, Name: app.Name, Status: "running",
			Progress: 30, Message: "Applying changes to " + app.Name + "..."}
		s.setJob(job)
		go s.applyConfig(app, old, job)
		s.record(req, "apps.docker.configure", app.Name, app.Slug)
		writeJSON(w, 202, obj{"jobId": job.JobID, "app": app})
		return nil
	}))
}

// applyConfig membuat ulang kontainer; bila gagal, pengaturan lama dipulihkan.
func (s *server) applyConfig(app, old installedApp, job installJob) {
	defer s.unlockApp(app.Slug)
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Minute)
	defer cancel()
	err := s.compose(ctx, app.Slug, "up", "-d", "--remove-orphans")
	job.Progress = 100
	if err == nil {
		app.Status = "running"
		job.Status, job.Message = "completed", app.Name+" is running."
	} else {
		message := err.Error()
		job.Status, job.Message, job.Error = "failed", message, &message
		app, app.Status = old, "error"
		if os.WriteFile(s.composeFile(app.Slug), []byte(old.ComposeYAML), 0o600) == nil &&
			s.compose(ctx, app.Slug, "up", "-d", "--remove-orphans") == nil {
			app.Status = "running"
		}
	}
	s.saveApp(app)
	s.openAppPorts()
	s.syncProxies()
	s.setJob(job)
}
