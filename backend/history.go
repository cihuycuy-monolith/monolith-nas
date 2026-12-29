package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"slices"
	"time"
)

const maxEvents = 100

type savedSample struct {
	At        int64   `json:"t"`
	CPU       float64 `json:"c"`
	RAM       float64 `json:"m"`
	RAMUsed   uint64  `json:"mu"`
	RAMTotal  uint64  `json:"mt"`
	Rx        float64 `json:"r"`
	Tx        float64 `json:"x"`
	Connected bool    `json:"n"`
	Watts     float64 `json:"w"`
	Battery   *int    `json:"b,omitempty"`
}

type savedHistory struct {
	Samples []savedSample `json:"samples"`
	Events  []event       `json:"events"`
}

// load memulihkan riwayat sebelum restart.
func (m *metrics) load(file string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.file, m.saved = file, time.Now()
	raw, err := os.ReadFile(file)
	if err != nil {
		return
	}
	var h savedHistory
	if err := json.Unmarshal(raw, &h); err != nil {
		log.Printf("riwayat pemantauan rusak: %v", err)
		return
	}
	old := make([]sample, 0, len(h.Samples))
	oldest := time.Now().Add(-historyMax * historyStep)
	for _, s := range h.Samples {
		if at := time.Unix(s.At, 0); at.After(oldest) {
			old = append(old, sample{at: at, cpu: s.CPU, ram: s.RAM, ramUsed: s.RAMUsed, ramTotal: s.RAMTotal,
				rxRate: s.Rx, txRate: s.Tx, connected: s.Connected, watts: s.Watts, battery: s.Battery})
		}
	}
	m.history = append(old, m.history...)
	m.events = h.Events
	// Gangguan yang masih terbuka saat mesin mati dianggap selesai saat terakhir tercatat.
	for i := range m.events {
		if m.events[i].End.IsZero() {
			m.events[i].End = m.events[i].Start
			if len(old) > 0 && old[len(old)-1].at.After(m.events[i].Start) {
				m.events[i].End = old[len(old)-1].at
			}
		}
	}
}

func (m *metrics) save() {
	m.mu.Lock()
	m.saved = time.Now()
	file := m.file
	h := savedHistory{Events: slices.Clone(m.events), Samples: make([]savedSample, len(m.history))}
	for i, s := range m.history {
		h.Samples[i] = savedSample{s.at.Unix(), round1(s.cpu), round1(s.ram), s.ramUsed, s.ramTotal,
			round1(s.rxRate), round1(s.txRate), s.connected, s.watts, s.battery}
	}
	m.mu.Unlock()
	if file == "" {
		return
	}
	raw, err := json.Marshal(h)
	if err == nil {
		if err = os.WriteFile(file+".tmp", raw, 0o600); err == nil {
			err = os.Rename(file+".tmp", file)
		}
	}
	if err != nil {
		log.Printf("riwayat pemantauan tidak tersimpan: %v", err)
	}
}

// open mengembalikan indeks gangguan yang masih berlangsung, atau -1.
func (m *metrics) open(kind string) int {
	for i := len(m.events) - 1; i >= 0; i-- {
		if m.events[i].Type == kind && m.events[i].End.IsZero() {
			return i
		}
	}
	return -1
}

func (m *metrics) mark(kind string, active bool, t time.Time, details string) {
	i := m.open(kind)
	switch {
	case active && i < 0:
		id := 1
		if n := len(m.events); n > 0 {
			id = m.events[n-1].ID + 1
		}
		m.events = append(m.events, event{ID: id, Type: kind, Start: t, Details: details})
		if len(m.events) > maxEvents {
			m.events = slices.Delete(m.events, 0, len(m.events)-maxEvents)
		}
	case !active && i >= 0:
		m.events[i].End = t
	}
}

// track mencatat jaringan putus, listrik putus (mesin pindah ke baterai), dan
// baterai hampir habis. Dipanggil dengan mu terkunci.
func (m *metrics) track(t time.Time, connected bool, b battery) {
	if connected {
		m.online = true
	}
	if m.online {
		m.mark("network_down", !connected, t, "Network connection was lost.")
	}
	discharging := b.present && b.status == "Discharging"
	m.mark("power_loss", discharging, t, "Power adapter disconnected; running on battery.")
	low := discharging && b.percent != nil && *b.percent <= 5
	details := ""
	if low {
		details = fmt.Sprintf("Battery dropped to %d%% while discharging.", *b.percent)
	}
	m.mark("battery_depleted", low, t, details)
}

var eventTitles = map[string]string{
	"network_down":     "Network disconnected",
	"power_loss":       "Running on battery",
	"battery_depleted": "Battery almost empty",
}

// eventList menyiapkan gangguan sejak from, terbaru lebih dulu.
func (m *metrics) eventList(from time.Time) ([]obj, map[string]int) {
	list, counts := []obj{}, map[string]int{}
	for i := len(m.events) - 1; i >= 0; i-- {
		e := m.events[i]
		if !e.End.IsZero() && e.End.Before(from) {
			continue
		}
		counts[e.Type]++
		status, severity, ended, duration := "open", "warning", any(nil), any(nil)
		if e.Type == "battery_depleted" {
			severity = "critical"
		}
		if !e.End.IsZero() {
			status, ended, duration = "resolved", stamp(e.End), int(e.End.Sub(e.Start).Seconds())
		}
		list = append(list, obj{"id": e.ID, "eventType": e.Type, "severity": severity, "status": status,
			"startedAt": stamp(e.Start), "endedAt": ended, "durationSec": duration,
			"title": eventTitles[e.Type], "details": e.Details, "metadata": obj{}})
	}
	return list, counts
}
