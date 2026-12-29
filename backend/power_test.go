package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func fakeSys(t *testing.T, files map[string]string) {
	t.Helper()
	root := t.TempDir()
	for name, value := range files {
		path := filepath.Join(root, name)
		os.MkdirAll(filepath.Dir(path), 0o755)
		os.WriteFile(path, []byte(value+"\n"), 0o644)
	}
	old := sysfs
	sysfs = root
	t.Cleanup(func() { sysfs = old })
}

func TestBatteryAndPower(t *testing.T) {
	fakeSys(t, map[string]string{
		"class/power_supply/BAT0/type": "Battery", "class/power_supply/BAT0/capacity": "76",
		"class/power_supply/BAT0/status": "Discharging", "class/power_supply/BAT0/model_name": "Pack",
		"class/power_supply/BAT0/current_now": "-1500000", "class/power_supply/BAT0/voltage_now": "11400000",
		"class/power_supply/BAT0/energy_full": "40000000", "class/power_supply/BAT0/energy_full_design": "50000000",
		"class/power_supply/BAT0/cycle_count": "120",
		"class/power_supply/mouse/type":       "Battery", "class/power_supply/mouse/scope": "Device",
		"class/power_supply/mouse/capacity": "3",
	})
	b := readBattery()
	if !b.present || *b.percent != 76 || *b.watts != 17.1 || *b.health != "80% health · 120 cycles" || b.name != "Pack" {
		t.Fatalf("%+v %v %v", b, b.watts, b.health)
	}
	if p := choosePower(b, 5, 9); p.source != "battery_sensor" || p.watts != 17.1 {
		t.Fatalf("%+v", p)
	}
	b.status = "Charging"
	if p := choosePower(b, 5, 9); p.source != "rapl" || p.watts != 5 {
		t.Fatalf("%+v", p)
	}
	if p := choosePower(b, 0, 9); p.source != "estimated" || p.watts != 9 {
		t.Fatalf("%+v", p)
	}
}

func TestRaplWrap(t *testing.T) {
	before := map[string]energyCounter{"a": {value: 9_000_000, limit: 10_000_000}}
	after := map[string]energyCounter{"a": {value: 1_000_000, limit: 10_000_000}}
	if w := raplWatts(before, after, 2); w != 1 {
		t.Fatal(w)
	}
}

func TestHistorySurvivesRestart(t *testing.T) {
	file := filepath.Join(t.TempDir(), "metrics.json")
	percent := 50
	m := &metrics{file: file}
	m.history = []sample{{at: time.Now().Add(-time.Minute), watts: 12, battery: &percent}}
	m.track(time.Now().Add(-time.Minute), true, battery{present: true, status: "Discharging"})
	m.save()
	n := &metrics{}
	n.load(file)
	if len(n.history) != 1 || n.history[0].watts != 12 || *n.history[0].battery != 50 {
		t.Fatalf("%+v", n.history)
	}
	list, counts := n.eventList(time.Time{})
	if counts["power_loss"] != 1 || list[0]["status"] != "resolved" {
		t.Fatalf("%+v", list)
	}
}
