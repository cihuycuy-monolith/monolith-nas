package main

import (
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
)

type cpuSampler struct {
	mu          sync.Mutex
	total, idle uint64
}

// percent menghitung pemakaian CPU sejak sampel sebelumnya.
func (c *cpuSampler) percent() float64 {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0
	}
	line, _, _ := strings.Cut(string(b), "\n")
	var total, idle uint64
	for i, f := range strings.Fields(line) {
		if i == 0 || i > 8 {
			continue
		}
		v, _ := strconv.ParseUint(f, 10, 64)
		total += v
		if i == 4 || i == 5 {
			idle += v
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	dt, di := total-c.total, idle-c.idle
	c.total, c.idle = total, idle
	if dt == 0 || di > dt {
		return 0
	}
	return 100 * float64(dt-di) / float64(dt)
}

func meminfo() (total, avail uint64) {
	b, _ := os.ReadFile("/proc/meminfo")
	for _, l := range strings.Split(string(b), "\n") {
		f := strings.Fields(l)
		if len(f) < 2 {
			continue
		}
		v, _ := strconv.ParseUint(f[1], 10, 64)
		switch f[0] {
		case "MemTotal:":
			total = v * 1024
		case "MemAvailable:":
			avail = v * 1024
		}
	}
	return
}

func (s *Server) system(w http.ResponseWriter, r *http.Request) {
	total, avail := meminfo()
	var st syscall.Statfs_t
	_ = syscall.Statfs(s.dataDir, &st)
	up, _ := os.ReadFile("/proc/uptime")
	secs, _, _ := strings.Cut(string(up), " ")
	uptime, _ := strconv.ParseFloat(secs, 64)
	host, _ := os.Hostname()
	writeJSON(w, 200, map[string]any{
		"host": host, "uptime": uptime, "cpu": s.cpu.percent(),
		"memTotal": total, "memUsed": total - avail,
		"diskTotal": st.Blocks * uint64(st.Bsize),
		"diskUsed":  (st.Blocks - st.Bfree) * uint64(st.Bsize),
	})
}
