package main

// Disk yang isinya bisa dibaca langsung dipasang begitu terdeteksi (internal
// maupun USB), sehingga muncul di File Manager, Photos, Videos, dan Music.
// Disk yang dilepas pengguna tidak dipasang lagi sampai dicolok ulang.

import (
	"context"
	"log"
	"slices"
	"strings"
	"time"
)

// Partisi milik firmware atau Windows yang tidak berisi berkas pengguna.
var hiddenPartTypes = []string{
	"c12a7328-f81f-11d2-ba4b-00a0c93ec93b", // EFI
	"21686148-6449-6e6f-744e-656564454649", // BIOS boot
	"e3c9e316-0b5c-4db8-817d-f92df00215ae", // cadangan Microsoft
	"de94bba4-06d1-4d40-a16a-bfd50179d6ac", // pemulihan Windows
	"0xef", "0x27",
}

// mountable: partisi data non-sistem yang belum terpasang di mana pun.
func mountable(part *blockDevice, systemDisk bool) bool {
	if systemDisk || part.UUID == "" || len(part.mounts()) > 0 {
		return false
	}
	if _, ok := filesystem(string(part.Fstype)); !ok {
		return false
	}
	return !slices.Contains(hiddenPartTypes, strings.ToLower(string(part.Parttype)))
}

// mountNew memasang disk yang baru muncul. seen mengingat yang sudah dicoba.
func (s *server) mountNew(seen map[string]bool) {
	if !s.diskLock.TryLock() {
		return // aksi disk dari pengguna sedang berjalan
	}
	defer s.diskLock.Unlock()
	disks, system, err := scan()
	if err != nil {
		return
	}
	configs := s.diskConfigs()
	present := map[string]bool{}
	for _, d := range disks {
		for _, p := range parts(d) {
			id := string(p.UUID)
			present[id] = true
			config, known := configs[id]
			if seen[id] || !mountable(p, system[string(d.Name)] != "") || (known && !config.Auto) {
				if len(p.mounts()) > 0 {
					seen[id] = true
				}
				continue
			}
			seen[id] = true
			config.Folder = folderName(config.Folder, string(p.Label), string(p.Name))
			if config.Access == "" {
				config.Access = "rw"
			}
			if _, err := s.mountPart(p, config); err != nil {
				log.Printf("pasang otomatis %s: %v", p.Path, err)
			}
		}
	}
	for id := range seen {
		if !present[id] {
			delete(seen, id)
		}
	}
}

func (s *server) watchDisks(ctx context.Context) {
	if !have("lsblk") || !have("mount") {
		return
	}
	seen := map[string]bool{}
	tick := time.NewTicker(4 * time.Second)
	defer tick.Stop()
	for {
		s.mountNew(seen)
		s.syncShares()
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
