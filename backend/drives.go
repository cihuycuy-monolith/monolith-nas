package main

import "strings"

// Daftar drive untuk panel atas. Partisi milik sistem (boot, sistem A/B,
// pengaturan, swap) tidak ditampilkan; dari disk sistem hanya /DATA (Home).

const tinyPartition = 64 << 20 // partisi bantu (BIOS boot, MSR) tidak perlu tampil

func drivesPayload(disks []*blockDevice, system map[string]string, usage func(string) (int64, int64)) obj {
	items := []obj{}
	var total, used int64
	seen := map[string]bool{} // satu sistem berkas hanya dihitung sekali
	for _, disk := range disks {
		isSystem := system[string(disk.Name)] != ""
		typeLabel := "Disk"
		switch {
		case isArray(disk):
			typeLabel = strings.ToUpper(string(disk.Type))
		case disk.Tran == "usb":
			typeLabel = "USB"
		case disk.Tran == "nvme":
			typeLabel = "NVMe"
		case disk.Rota.truth():
			typeLabel = "HDD"
		default:
			typeLabel = "SSD"
		}
		member := func(d *blockDevice) bool { return d.Fstype == "linux_raid_member" }
		list := parts(disk)
		if len(list) == 0 {
			list = []*blockDevice{disk} // disk kosong
		}
		for _, part := range list {
			home, mount := false, ""
			for _, m := range part.mounts() {
				switch {
				case m == "/DATA":
					home, mount = true, m
				case strings.HasPrefix(m, diskMount+"/") && mount == "":
					mount = m
				}
			}
			switch {
			case isSystem && !home,
				part.Fstype == "swap", member(part),
				part != disk && mount == "" && part.Size.number() < tinyPartition:
				continue
			}
			label := string(part.Label)
			if label == "" {
				label = strings.TrimSpace(string(disk.Model))
			}
			if label == "" {
				label = string(part.Name)
			}
			if home {
				label = "Home"
			}
			item := obj{"kind": "partition", "id": string(part.Path), "diskName": string(disk.Name), "diskPath": string(disk.Path),
				"partName": string(part.Name), "partPath": string(part.Path), "label": label,
				"model": strings.TrimSpace(string(disk.Model)), "fsType": string(part.Fstype), "sizeBytes": part.Size.number(),
				"totalBytes": int64(0), "usedBytes": int64(0), "freeBytes": int64(0), "mounted": mount != "", "mountPoint": mount,
				"diskId": nil, "isFormatted": part.Fstype != "", "isSystemDisk": isSystem, "isSystemPartition": false,
				"deviceTypeLabel": typeLabel, "readOnly": part.Ro.truth()}
			if part == disk {
				item["kind"] = "disk"
				delete(item, "partName")
				delete(item, "partPath")
			}
			if mount != "" {
				size, free := usage(mount)
				item["totalBytes"], item["usedBytes"], item["freeBytes"] = size, max(0, size-free), free
				if !home {
					item["diskId"] = string(part.UUID)
				}
				if key := string(part.Path); !seen[key] {
					seen[key] = true
					total += size
					used += max(0, size-free)
				}
			}
			items = append(items, item)
		}
	}
	return obj{"formattedTotalBytes": total, "formattedUsedBytes": used, "items": items}
}
