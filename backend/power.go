package main

import (
	"math"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

// sysfs bisa diganti di dalam uji.
var sysfs = "/sys"

type battery struct {
	present      bool
	name, status string
	percent      *int
	watts        *float64
	volts        *float64
	health       *string
}

type powerReading struct {
	watts  float64
	source string // battery_sensor, hwmon, rapl, atau estimated
	volts  *float64
}

func signedNumber(name string) (float64, bool) {
	n, err := strconv.ParseFloat(readText(name), 64)
	// Sebagian baterai melaporkan arus negatif saat dipakai.
	return math.Abs(n), err == nil
}

// readBattery menjumlahkan semua baterai milik mesin (bukan baterai tetikus
// atau perangkat lain, yang bertanda scope "Device").
func readBattery() battery {
	b := battery{status: "Not present"}
	dirs, _ := filepath.Glob(sysfs + "/class/power_supply/*")
	slices.Sort(dirs)
	var percentSum, percentN int
	var watts, full, design float64
	cycles := ""
	statuses := []string{}
	for _, dir := range dirs {
		if readText(dir+"/type") != "Battery" || readText(dir+"/scope") == "Device" || readText(dir+"/present") == "0" {
			continue
		}
		if !b.present {
			b.present, b.name = true, strings.TrimSpace(readText(dir+"/manufacturer")+" "+readText(dir+"/model_name"))
			if b.name == "" {
				b.name = filepath.Base(dir)
			}
			cycles = readText(dir + "/cycle_count")
		}
		if n, ok := readNumber(dir + "/capacity"); ok {
			percentSum, percentN = percentSum+int(min(n, 100)), percentN+1
		}
		if s := readText(dir + "/status"); s != "" {
			statuses = append(statuses, s)
		}
		voltage, hasVoltage := signedNumber(dir + "/voltage_now")
		if hasVoltage && voltage > 0 && b.volts == nil {
			v := round1(voltage / 1e6)
			b.volts = &v
		}
		if n, ok := signedNumber(dir + "/power_now"); ok {
			watts += n / 1e6
		} else if n, ok := signedNumber(dir + "/current_now"); ok && hasVoltage {
			watts += n * voltage / 1e12
		}
		for _, kind := range []string{"energy", "charge"} {
			f, ok1 := signedNumber(dir + "/" + kind + "_full")
			d, ok2 := signedNumber(dir + "/" + kind + "_full_design")
			if ok1 && ok2 && d > 0 {
				full, design = full+f, design+d
				break
			}
		}
	}
	if !b.present {
		return b
	}
	b.status = "Unknown"
	for _, want := range []string{"Discharging", "Charging", "Not charging", "Full"} {
		if slices.Contains(statuses, want) {
			b.status = want
			break
		}
	}
	if percentN > 0 {
		p := percentSum / percentN
		b.percent = &p
	}
	if watts > 0 && watts < 1000 {
		w := round1(watts)
		b.watts = &w
	}
	health := []string{}
	if design > 0 {
		health = append(health, strconv.Itoa(int(math.Round(min(100, 100*full/design))))+"% health")
	}
	if n, err := strconv.Atoi(cycles); err == nil && n > 0 {
		health = append(health, cycles+" cycles")
	}
	if len(health) > 0 {
		text := strings.Join(health, " · ")
		b.health = &text
	}
	return b
}

func round1(v float64) float64 { return math.Round(v*10) / 10 }

type energyCounter struct{ value, limit uint64 }

// raplCounters membaca penghitung energi Intel/AMD. Zona "psys" mencakup
// seluruh papan; bila tidak ada, dipakai jumlah semua paket prosesor.
func raplCounters() map[string]energyCounter {
	zones, _ := filepath.Glob(sysfs + "/class/powercap/intel-rapl:*")
	all := map[string]energyCounter{}
	psys := ""
	for _, zone := range zones {
		if strings.Count(filepath.Base(zone), ":") != 1 {
			continue // sub-zona (core, uncore, dram) sudah termasuk di paketnya
		}
		name := readText(zone + "/name")
		if name != "psys" && !strings.HasPrefix(name, "package") {
			continue
		}
		value, ok := readNumber(zone + "/energy_uj")
		if !ok {
			continue
		}
		limit, _ := readNumber(zone + "/max_energy_range_uj")
		all[zone] = energyCounter{value, limit}
		if name == "psys" {
			psys = zone
		}
	}
	if psys != "" {
		return map[string]energyCounter{psys: all[psys]}
	}
	return all
}

func raplWatts(before, after map[string]energyCounter, seconds float64) float64 {
	var joules float64
	for zone, now := range after {
		old, ok := before[zone]
		if !ok {
			continue
		}
		delta := now.value - old.value
		if now.value < old.value { // penghitung berputar kembali ke nol
			if now.limit < old.value {
				continue
			}
			delta = now.limit - old.value + now.value
		}
		joules += float64(delta) / 1e6
	}
	if w := joules / seconds; w > 0 && w < 3000 {
		return w
	}
	return 0
}

// hwmonWatts membaca sensor daya papan atau catu daya. Sensor kartu grafis
// dilewati karena hanya mengukur kartu itu, bukan seluruh mesin.
func hwmonWatts() float64 {
	devices, _ := filepath.Glob(sysfs + "/class/hwmon/hwmon*")
	for _, dir := range devices {
		switch readText(dir + "/name") {
		case "amdgpu", "nouveau", "i915", "xe", "radeon":
			continue
		}
		var total float64
		inputs, _ := filepath.Glob(dir + "/power*_input")
		if len(inputs) == 0 {
			inputs, _ = filepath.Glob(dir + "/power*_average")
		}
		if len(inputs) > 0 {
			n, _ := readNumber(inputs[0])
			total = float64(n) / 1e6
		}
		if total > 0 && total < 3000 {
			return total
		}
	}
	return 0
}

// estimateWatts dipakai bila mesin tidak punya sensor apa pun (PC lama, VM).
// Rumusnya sama dengan antarmuka referensi; hasilnya perkiraan kasar.
func estimateWatts(cpuPercent float64, ramUsed uint64, rxRate, txRate float64) float64 {
	cores := float64(runtime.NumCPU())
	base := min(28, 8+max(1, cores)*1.2)
	cpu := cpuPercent / 100 * max(10, min(65, cores*7.5))
	ram := min(8, float64(ramUsed)/(1<<30)*0.35)
	network := min(6, (rxRate+txRate)*8/1e6*0.015)
	return base + cpu + ram + network
}

// choosePower memilih angka paling lengkap: saat memakai baterai, arus
// baterai mengukur seluruh mesin.
func choosePower(b battery, rapl, estimate float64) powerReading {
	switch {
	case b.status == "Discharging" && b.watts != nil:
		return powerReading{*b.watts, "battery_sensor", b.volts}
	}
	if w := hwmonWatts(); w > 0 {
		return powerReading{round1(w), "hwmon", b.volts}
	}
	if rapl > 0 {
		return powerReading{round1(rapl), "rapl", b.volts}
	}
	return powerReading{round1(estimate), "estimated", b.volts}
}

// event adalah catatan gangguan untuk tab Analitik.
type event struct {
	ID      int       `json:"id"`
	Type    string    `json:"type"`
	Start   time.Time `json:"start"`
	End     time.Time `json:"end,omitzero"`
	Details string    `json:"details"`
}
