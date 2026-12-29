package main

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type sample struct {
	at                time.Time
	cpu, ram          float64
	ramUsed, ramTotal uint64
	rxRate, txRate    float64
	connected         bool
	watts             float64
	source            string
	battery           *int
}

type metrics struct {
	mu               sync.Mutex
	latest           sample
	history          []sample // satu titik per 30 detik, paling lama 7 hari
	busy, total      uint64
	rx, tx           uint64
	energy           map[string]energyCounter
	battery          battery
	power            powerReading
	events           []event
	file             string // tempat riwayat disimpan; kosong berarti tidak disimpan
	saved            time.Time
	online           bool // sudah pernah tersambung sejak layanan mulai
	ready            bool // sudah punya cuplikan pembanding
	lastAt           time.Time
	started          time.Time
	iface, ipv4, mac string
}

const historyStep, historyMax, historySave = 30 * time.Second, 7 * 24 * 120, 5 * time.Minute

func newMetrics() *metrics {
	m := &metrics{started: time.Now()}
	m.collect()
	return m
}

func (m *metrics) run(ctx context.Context) {
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			m.save()
			return
		case <-tick.C:
			m.collect()
			if time.Since(m.saved) >= historySave {
				m.save()
			}
		}
	}
}

func readText(name string) string {
	raw, _ := os.ReadFile(name)
	return strings.TrimSpace(string(raw))
}

func readNumber(name string) (uint64, bool) {
	n, err := strconv.ParseUint(readText(name), 10, 64)
	return n, err == nil
}

func cpuTimes() (busy, total uint64) {
	line, _, _ := strings.Cut(readText("/proc/stat"), "\n")
	for i, field := range strings.Fields(line) {
		if i == 0 || i > 8 {
			continue
		}
		n, _ := strconv.ParseUint(field, 10, 64)
		total += n
		if i != 4 && i != 5 { // idle dan iowait
			busy += n
		}
	}
	return
}

func memory() (total, available uint64) {
	for line := range strings.Lines(readText("/proc/meminfo")) {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		kb, _ := strconv.ParseUint(fields[1], 10, 64)
		switch fields[0] {
		case "MemTotal:":
			total = kb * 1024
		case "MemAvailable:":
			available = kb * 1024
		}
	}
	return
}

// primaryInterface memilih antarmuka fisik pertama yang punya alamat IPv4.
func primaryInterface() (name, ipv4, mac string) {
	interfaces, _ := net.Interfaces()
	for _, i := range interfaces {
		if i.Flags&net.FlagLoopback != 0 || i.Flags&net.FlagUp == 0 ||
			strings.HasPrefix(i.Name, "docker") || strings.HasPrefix(i.Name, "br-") || strings.HasPrefix(i.Name, "veth") {
			continue
		}
		addresses, _ := i.Addrs()
		for _, a := range addresses {
			if ip, ok := a.(*net.IPNet); ok && ip.IP.To4() != nil && !ip.IP.IsLinkLocalUnicast() {
				return i.Name, ip.IP.String(), i.HardwareAddr.String()
			}
		}
	}
	return "", "", ""
}

func (m *metrics) collect() {
	busy, total := cpuTimes()
	memTotal, memAvailable := memory()
	iface, ipv4, mac := primaryInterface()
	rx, _ := readNumber("/sys/class/net/" + iface + "/statistics/rx_bytes")
	tx, _ := readNumber("/sys/class/net/" + iface + "/statistics/tx_bytes")
	energy := raplCounters()
	bat := readBattery()

	m.mu.Lock()
	defer m.mu.Unlock()
	t := time.Now()
	s := sample{at: t, ramTotal: memTotal, ramUsed: memTotal - min(memAvailable, memTotal), connected: ipv4 != ""}
	if memTotal > 0 {
		s.ram = 100 * float64(s.ramUsed) / float64(memTotal)
	}
	seconds := t.Sub(m.lastAt).Seconds()
	if !m.lastAt.IsZero() && seconds > 0.2 {
		if total > m.total {
			s.cpu = 100 * float64(busy-min(busy, m.busy)) / float64(total-m.total)
		}
		if iface == m.iface && rx >= m.rx && tx >= m.tx {
			s.rxRate, s.txRate = float64(rx-m.rx)/seconds, float64(tx-m.tx)/seconds
		}
	}
	var rapl float64
	if !m.lastAt.IsZero() && seconds > 0.2 {
		rapl = raplWatts(m.energy, energy, seconds)
	}
	p := choosePower(bat, rapl, estimateWatts(s.cpu, s.ramUsed, s.rxRate, s.txRate))
	s.watts, s.source, s.battery = p.watts, p.source, bat.percent
	m.track(t, s.connected, bat)
	m.busy, m.total, m.rx, m.tx, m.energy, m.lastAt = busy, total, rx, tx, energy, t
	m.battery, m.power = bat, p
	m.iface, m.ipv4, m.mac, m.latest = iface, ipv4, mac, s
	m.ready = true
	if seconds > 0.2 && m.ready && (len(m.history) == 0 || t.Sub(m.history[len(m.history)-1].at) >= historyStep) {
		m.history = append(m.history, s)
		if len(m.history) > historyMax {
			m.history = slices.Delete(m.history, 0, len(m.history)-historyMax)
		}
	}
}

func uptime() int64 {
	first, _, _ := strings.Cut(readText("/proc/uptime"), " ")
	seconds, _ := strconv.ParseFloat(first, 64)
	return int64(seconds)
}

func cpuModel() string {
	for line := range strings.Lines(readText("/proc/cpuinfo")) {
		if key, value, ok := strings.Cut(line, ":"); ok && strings.TrimSpace(key) == "model name" {
			return strings.TrimSpace(value)
		}
	}
	return runtime.GOARCH + " processor"
}

func temperature() *float64 {
	zones, _ := filepath.Glob("/sys/class/thermal/thermal_zone*/temp")
	for _, zone := range zones {
		if n, ok := readNumber(zone); ok && n > 0 {
			value := float64(n) / 1000
			return &value
		}
	}
	return nil
}

func (m *metrics) network() obj {
	m.mu.Lock()
	defer m.mu.Unlock()
	interfaces := []obj{}
	if m.iface != "" {
		interfaces = append(interfaces, obj{"name": m.iface, "ipv4": m.ipv4, "mac": m.mac})
	}
	return obj{"connected": m.latest.connected, "interfaceName": m.iface, "ipv4": m.ipv4, "interfaces": interfaces,
		"rxBytesPerSec": m.latest.rxRate, "txBytesPerSec": m.latest.txRate, "totalRxBytes": m.rx, "totalTxBytes": m.tx,
		"timestamp": m.lastAt.UnixMilli()}
}

func (m *metrics) hardware() obj {
	var load [3]float64
	for i, field := range strings.Fields(readText("/proc/loadavg")) {
		if i < 3 {
			load[i], _ = strconv.ParseFloat(field, 64)
		}
	}
	network := m.network()
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.latest
	b := m.battery
	return obj{"timestamp": stamp(s.at), "epochMs": s.at.UnixMilli(), "uptimeSeconds": uptime(),
		"cpu":     obj{"usagePercent": s.cpu, "cores": runtime.NumCPU(), "model": cpuModel(), "loadAvg": load, "tempC": temperature()},
		"memory":  obj{"totalBytes": s.ramTotal, "usedBytes": s.ramUsed, "availableBytes": s.ramTotal - s.ramUsed, "usagePercent": s.ram},
		"network": network,
		"battery": obj{"present": b.present, "name": nullable(b.name), "percent": b.percent, "status": b.status, "powerWatts": b.watts, "health": b.health},
		"power":   obj{"watts": m.power.watts, "source": m.power.source, "voltageVolts": m.power.volts}}
}

func nullable(text string) any {
	if text == "" {
		return nil
	}
	return text
}

func (m *metrics) analytics(span string) obj {
	spans := map[string]time.Duration{"1h": time.Hour, "24h": 24 * time.Hour, "7d": 7 * 24 * time.Hour, "30d": 30 * 24 * time.Hour}
	if _, ok := spans[span]; !ok && span != "all" {
		span = "24h"
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	from := time.Time{}
	if d, ok := spans[span]; ok {
		from = time.Now().Add(-d)
	}
	var picked []sample
	for _, s := range m.history {
		if s.at.After(from) {
			picked = append(picked, s)
		}
	}
	var cpu, ram, watts, rx, tx, peakCPU, peakRAM, peakWatts float64
	var percent *int
	for _, s := range picked {
		if s.battery != nil {
			percent = s.battery
		}
		cpu, ram, watts, rx, tx = cpu+s.cpu, ram+s.ram, watts+s.watts, rx+s.rxRate, tx+s.txRate
		peakCPU, peakRAM, peakWatts = max(peakCPU, s.cpu), max(peakRAM, s.ram), max(peakWatts, s.watts)
	}
	count := float64(max(1, len(picked)))
	step := max(1, len(picked)/240)
	series := []obj{}
	for i := 0; i < len(picked); i += step {
		s := picked[i]
		series = append(series, obj{"timestamp": stamp(s.at), "epochMs": s.at.UnixMilli(), "cpuPercent": s.cpu, "ramPercent": s.ram,
			"ramUsedBytes": s.ramUsed, "ramTotalBytes": s.ramTotal, "netRxBps": s.rxRate, "netTxBps": s.txRate,
			"netConnected": s.connected, "powerWatts": s.watts, "batteryPresent": s.battery != nil, "batteryPercent": s.battery})
	}
	events, counts := m.eventList(from)
	return obj{"range": span, "series": series, "events": events, "summary": obj{
		"monitoringSince": stamp(m.started), "totalSamples": len(picked), "avgCpuPercent": cpu / count, "peakCpuPercent": peakCPU,
		"avgRamPercent": ram / count, "peakRamPercent": peakRAM, "avgPowerWatts": watts / count, "peakPowerWatts": peakWatts,
		"totalEstimatedKwh": watts / count * float64(len(picked)) * historyStep.Hours() / 1000,
		"avgNetRxBps":       rx / count, "avgNetTxBps": tx / count, "hasBatteryHistory": percent != nil, "latestBatteryPercent": percent,
		"networkIncidentsCount": counts["network_down"], "openNetworkIssue": m.open("network_down") >= 0,
		"powerOutageCount": counts["power_loss"], "batteryOutageCount": counts["battery_depleted"],
		"lastBootAt": stamp(time.Now().Add(-time.Duration(uptime()) * time.Second))}}
}
