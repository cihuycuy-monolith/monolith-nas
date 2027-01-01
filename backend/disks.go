// Disk tambahan: deteksi, partisi, format, pasang, dan RAID. Disk sistem (tempat
// /DATA berada) tidak pernah boleh diubah; aturan itu diperiksa di setiap aksi.
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type diskConfig struct {
	Folder   string `json:"folder"`
	Access   string `json:"accessMode"`
	Auto     bool   `json:"autoMount"`
	DirMode  string `json:"dirMode,omitempty"`
	FileMode string `json:"fileMode,omitempty"`
}

type fsSpec struct {
	id, label, mkfs, relabel string
	posix                    bool
	maxLabel                 int
}

var filesystems = []fsSpec{
	{"ext4", "ext4", "mkfs.ext4", "e2label", true, 16},
	{"btrfs", "Btrfs", "mkfs.btrfs", "btrfs", true, 255},
	{"xfs", "XFS", "mkfs.xfs", "xfs_admin", true, 12},
	{"vfat", "FAT32", "mkfs.vfat", "fatlabel", false, 11},
	{"exfat", "exFAT", "mkfs.exfat", "exfatlabel", false, 15},
	{"ntfs", "NTFS", "mkntfs", "ntfslabel", false, 32},
}

func filesystem(id string) (fsSpec, bool) {
	for _, f := range filesystems {
		if f.id == id {
			return f, true
		}
	}
	return fsSpec{}, false
}

func have(tool string) bool { _, err := exec.LookPath(tool); return err == nil }

// run menjalankan perkakas sistem; pesan galatnya diteruskan ke pengguna.
func run(name string, args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	if err != nil {
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		return fail(400, name+": "+clip(lines[len(lines)-1], 300, err.Error()))
	}
	return nil
}

func settle() { exec.Command("udevadm", "settle", "--timeout=15").Run() }

// flexible menerima angka atau teks dari lsblk berbagai versi.
type flexible string

func (f *flexible) UnmarshalJSON(b []byte) error {
	s := strings.Trim(string(b), `"`)
	if s == "null" {
		s = ""
	}
	*f = flexible(s)
	return nil
}

func (f flexible) truth() bool { return f == "true" || f == "1" }
func (f flexible) number() int64 {
	n, _ := strconv.ParseInt(string(f), 10, 64)
	return n
}

type blockDevice struct {
	Name, Kname, Path, Type, Model, Vendor, Serial, Tran, Pttype, Fstype, Fsver, Label, UUID, Partuuid, Parttype flexible
	Size, Rm, Hotplug, Rota, Ro                                                                                  flexible
	Mountpoints                                                                                                  []*string
	Children                                                                                                     []*blockDevice
}

func (d *blockDevice) mounts() []string {
	out := []string{}
	for _, m := range d.Mountpoints {
		if m != nil && *m != "" {
			out = append(out, *m)
		}
	}
	return out
}

func lsblk() ([]*blockDevice, error) {
	out, err := exec.Command("lsblk", "-J", "-b", "-o",
		"NAME,KNAME,PATH,TYPE,SIZE,MODEL,VENDOR,SERIAL,TRAN,RM,HOTPLUG,ROTA,RO,PTTYPE,FSTYPE,FSVER,LABEL,UUID,PARTUUID,PARTTYPE,MOUNTPOINTS").Output()
	if err != nil {
		return nil, fail(500, "Unable to scan disks.")
	}
	var parsed struct {
		Blockdevices []*blockDevice `json:"blockdevices"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return nil, err
	}
	return parsed.Blockdevices, nil
}

// all mengumpulkan sebuah perangkat beserta semua turunannya.
func (d *blockDevice) all() []*blockDevice {
	list := []*blockDevice{d}
	for _, c := range d.Children {
		list = append(list, c.all()...)
	}
	return list
}

func isArray(d *blockDevice) bool { return strings.HasPrefix(string(d.Type), "raid") }

// scan mengembalikan disk fisik dan larik RAID (tanpa duplikat), serta nama disk sistem.
func scan() (disks []*blockDevice, system map[string]string, err error) {
	roots, err := lsblk()
	if err != nil {
		return nil, nil, err
	}
	system = map[string]string{}
	seen := map[string]bool{}
	var arrays []*blockDevice
	for _, root := range roots {
		name := string(root.Name)
		if root.Type != "disk" && !isArray(root) || strings.HasPrefix(name, "zram") || strings.HasPrefix(name, "ram") || strings.HasPrefix(name, "fd") || root.Size.number() == 0 {
			continue
		}
		for _, d := range root.all() {
			if isArray(d) && !seen[string(d.Name)] {
				seen[string(d.Name)] = true
				arrays = append(arrays, d)
			}
			for _, m := range d.mounts() {
				if m == "/" || m == "/DATA" || m == "[SWAP]" || strings.HasPrefix(m, "/boot") || strings.HasPrefix(m, "/mnt/overlay") {
					system[name] = "Holds the MonolithOS system or data"
				}
			}
		}
		if root.Type == "disk" {
			disks = append(disks, root)
		}
	}
	return append(disks, arrays...), system, nil
}

// parts: partisi sebuah disk; sistem berkas tanpa tabel partisi dianggap satu partisi.
func parts(disk *blockDevice) []*blockDevice {
	var list []*blockDevice
	for _, c := range disk.Children {
		if c.Type == "part" || c.Type == "md" {
			list = append(list, c)
		}
	}
	if len(list) == 0 && disk.Fstype != "" {
		list = []*blockDevice{disk}
	}
	return list
}

var partNumberRe = regexp.MustCompile(`\d+$`)

func (s *server) diskConfigs() map[string]diskConfig {
	out := map[string]diskConfig{}
	s.store.view(func(db *database) {
		for k, v := range db.Disks {
			out[k] = v
		}
	})
	return out
}

func (s *server) saveDisk(uuid string, config diskConfig) error {
	return s.store.update(func(db *database) error {
		if db.Disks == nil {
			db.Disks = map[string]diskConfig{}
		}
		db.Disks[uuid] = config
		return nil
	})
}

func userMount(d *blockDevice) string {
	for _, m := range d.mounts() {
		if strings.HasPrefix(m, diskMount+"/") {
			return m
		}
	}
	return ""
}

func (s *server) partitionView(disk, part *blockDevice, systemReason string, configs map[string]diskConfig) obj {
	isSystem := systemReason != ""
	mount := userMount(part)
	mounts := part.mounts()
	fsType, raw := string(part.Fstype), string(part.Fstype)
	member := raw == "linux_raid_member"
	if raw == "" {
		fsType = "unformatted"
	}
	var total, free int64
	readOnly := part.Ro.truth()
	if mount != "" {
		total, free = diskUsage(mount)
		var st syscall.Statfs_t
		if syscall.Statfs(mount, &st) == nil && st.Flags&1 != 0 {
			readOnly = true
		}
	}
	config := configs[string(part.UUID)]
	access := "rw"
	if readOnly {
		access = "ro"
	}
	number := any(nil)
	if part != disk {
		if n, err := strconv.Atoi(partNumberRe.FindString(string(part.Name))); err == nil {
			number = n
		}
	}
	var diskID, autoPoint any
	if mount != "" {
		diskID = string(part.UUID)
	}
	if config.Auto {
		autoPoint = filepath.Join(diskMount, config.Folder)
	}
	free0 := !isSystem && !member
	point := mount
	if point == "" && len(mounts) > 0 {
		point = mounts[0]
	}
	reasons := []string{}
	if isSystem {
		reasons = []string{systemReason}
	}
	_, known := filesystem(raw)
	return obj{"name": string(part.Name), "kname": string(part.Kname), "path": string(part.Path), "parentDiskPath": string(disk.Path),
		"partNumber": number, "sizeBytes": part.Size.number(), "fsType": fsType, "rawFsType": raw, "fsVersion": string(part.Fsver),
		"label": string(part.Label), "uuid": string(part.UUID), "partUuid": string(part.Partuuid), "mounted": len(mounts) > 0,
		"mountPoint": point, "mountPoints": mounts, "diskId": diskID, "totalBytes": total, "usedBytes": max(0, total-free), "freeBytes": free,
		"readOnly": readOnly, "accessMode": access, "autoMount": config.Auto, "autoMountPoint": autoPoint,
		"isSystemPartition": isSystem, "systemReasons": reasons, "isFormatted": raw != "",
		"canMount":              free0 && len(mounts) == 0 && known,
		"canUnmount":            free0 && mount != "",
		"canFormat":             free0 && len(mounts) == 0,
		"canDelete":             free0 && len(mounts) == 0 && part != disk,
		"canEditPermissions":    free0 && mount != "",
		"canConfigureAutoMount": free0 && part.UUID != "" && known}
}

func (s *server) inventory() (obj, error) {
	disks, system, err := scan()
	if err != nil {
		return nil, err
	}
	configs := s.diskConfigs()
	list := []obj{}
	for _, d := range disks {
		reason := system[string(d.Name)]
		partitions := []obj{}
		mounted := false
		for _, p := range parts(d) {
			partitions = append(partitions, s.partitionView(d, p, reason, configs))
			mounted = mounted || len(p.mounts()) > 0
		}
		member := d.Fstype == "linux_raid_member" || slices.ContainsFunc(d.Children, func(c *blockDevice) bool { return c.Fstype == "linux_raid_member" || isArray(c) })
		transport, rota, removable := string(d.Tran), d.Rota.truth(), d.Rm.truth()
		kind, label := "ssd", "SSD"
		switch {
		case isArray(d):
			kind, label = "virtual", strings.ToUpper(string(d.Type))+" array"
		case transport == "usb" && rota:
			kind, label = "usb_hdd", "USB HDD"
		case transport == "usb":
			kind, label = "usb_flash", "USB drive"
		case transport == "nvme":
			kind, label = "nvme", "NVMe SSD"
		case strings.HasPrefix(string(d.Name), "vd") || strings.Contains(string(d.Model), "QEMU") || strings.Contains(string(d.Model), "Virtual"):
			kind, label = "virtual", "Virtual disk"
		case rota:
			kind, label = "hdd", "HDD"
		}
		table := string(d.Pttype)
		if table == "" {
			table = "none"
		}
		reasons := []string{}
		if reason != "" {
			reasons = []string{reason}
		}
		model := strings.TrimSpace(string(d.Model))
		if model == "" {
			model = "/dev/" + string(d.Kname)
		}
		editable := reason == "" && !member && !isArray(d)
		list = append(list, obj{"name": string(d.Name), "kname": string(d.Kname), "path": string(d.Path), "model": model,
			"vendor": strings.TrimSpace(string(d.Vendor)), "serial": string(d.Serial), "transport": transport, "deviceType": kind,
			"deviceTypeLabel": label, "removable": removable, "hotplug": d.Hotplug.truth(), "rotational": rota,
			"sizeBytes": d.Size.number(), "partitionTable": table, "isSystemDisk": reason != "", "systemReasons": reasons,
			"hasMountedPartitions": mounted, "isUnpartitioned": len(partitions) == 0, "partitions": partitions,
			"canCreatePartitionTable": editable && !mounted, "canCreatePartition": editable && table != "dos",
			"canEject": editable && (removable || transport == "usb")})
	}
	raw, _ := json.Marshal(list)
	sum := sha256.Sum256(raw)
	capabilities := []obj{}
	for _, f := range filesystems {
		capabilities = append(capabilities, obj{"id": f.id, "label": f.label, "mkfsTool": f.mkfs, "labelTool": f.relabel,
			"supported": have(f.mkfs), "canRenameLabel": have(f.relabel), "supportsUnixPermissions": f.posix, "maxLabelLength": f.maxLabel, "packageHint": ""})
	}
	tools := obj{}
	for _, name := range []string{"lsblk", "parted", "blkid", "findmnt", "udevadm", "eject", "setfacl", "sudo"} {
		tools[name] = have(name)
	}
	return obj{"revision": hex.EncodeToString(sum[:8]), "scannedAt": now(), "mountBase": diskMount,
		"capabilities": obj{"helperInstalled": true, "sudoConfigured": true, "privilegedActionsReady": true, "tools": tools, "filesystems": capabilities},
		"disks":        list, "raid": s.raidStatus(), "raidAvailable": have("mdadm")}, nil
}

// pick mencari disk atau partisi yang boleh diubah.
func pick(name string, wantPartition bool) (disk, part *blockDevice, err error) {
	disks, system, err := scan()
	if err != nil {
		return nil, nil, err
	}
	for _, d := range disks {
		var found *blockDevice
		if wantPartition {
			for _, p := range parts(d) {
				if string(p.Name) == name {
					found = p
				}
			}
		} else if string(d.Name) == name {
			found = d
		}
		if found == nil {
			continue
		}
		if system[string(d.Name)] != "" {
			return nil, nil, fail(403, "The system disk cannot be changed.")
		}
		if found.Fstype == "linux_raid_member" {
			return nil, nil, fail(409, "This device belongs to a RAID array. Delete the array first.")
		}
		if wantPartition {
			return d, found, nil
		}
		return found, nil, nil
	}
	return nil, nil, fail(404, "Device not found. Scan the disks again.")
}

func inUse(d *blockDevice) bool {
	return slices.ContainsFunc(d.all(), func(x *blockDevice) bool {
		return len(x.mounts()) > 0 || x.Fstype == "linux_raid_member" || isArray(x) && x != d
	})
}

var folderRe = regexp.MustCompile(`[^A-Za-z0-9._ -]+`)

func folderName(values ...string) string {
	for _, v := range values {
		if v = strings.Trim(folderRe.ReplaceAllString(v, "-"), " .-"); v != "" {
			return clip(v, 48, "disk")
		}
	}
	return "disk"
}

var octalRe = regexp.MustCompile(`^0?[0-7]{3}$`)

func mountOptions(fsType string, config diskConfig) string {
	options := []string{"nosuid", "nodev", "noatime"}
	if config.Access == "ro" {
		options = append(options, "ro")
	}
	if f, ok := filesystem(fsType); ok && !f.posix {
		mask := func(mode, fallback string) string {
			if !octalRe.MatchString(mode) {
				mode = fallback
			}
			n, _ := strconv.ParseUint(mode, 8, 16)
			return "0" + strconv.FormatUint(0o777&^n, 8)
		}
		options = append(options, "uid=0", "gid=0", "dmask="+mask(config.DirMode, "0755"), "fmask="+mask(config.FileMode, "0644"))
	}
	return strings.Join(options, ",")
}

func (s *server) mountPart(part *blockDevice, config diskConfig) (string, error) {
	fsType := string(part.Fstype)
	if _, ok := filesystem(fsType); !ok {
		return "", fail(400, "This filesystem cannot be mounted: "+fsType)
	}
	target := filepath.Join(diskMount, config.Folder)
	for i := 2; ; i++ {
		entries, err := os.ReadDir(target)
		if os.IsNotExist(err) || (err == nil && len(entries) == 0 && !mountPoint(target)) {
			break
		}
		target = filepath.Join(diskMount, config.Folder+"-"+strconv.Itoa(i))
	}
	if err := os.MkdirAll(target, 0o755); err != nil {
		return "", err
	}
	driver := fsType
	if fsType == "ntfs" {
		driver = "ntfs3"
	}
	if err := run("mount", "-t", driver, "-o", mountOptions(fsType, config), string(part.Path), target); err != nil {
		os.Remove(target)
		return "", err
	}
	return target, nil
}

func mountPoint(dir string) bool {
	var a, b syscall.Stat_t
	if syscall.Stat(dir, &a) != nil || syscall.Stat(filepath.Dir(dir), &b) != nil {
		return false
	}
	return a.Dev != b.Dev
}

func unmount(dir string) error {
	if err := run("umount", dir); err != nil {
		return fail(409, "The disk is busy. Close files and stop apps that use it, then try again.")
	}
	os.Remove(dir)
	return nil
}

// autoMount memasang semua disk yang ditandai otomatis; dipanggil saat boot.
func (s *server) autoMount() {
	if have("mdadm") {
		exec.Command("mdadm", "--assemble", "--scan").Run()
		settle()
	}
	configs := s.diskConfigs()
	disks, system, err := scan()
	if err != nil {
		return
	}
	for _, d := range disks {
		for _, p := range parts(d) {
			config, ok := configs[string(p.UUID)]
			if ok && config.Auto && p.UUID != "" && system[string(d.Name)] == "" && len(p.mounts()) == 0 {
				if _, err := s.mountPart(p, config); err != nil {
					os.Stderr.WriteString("pasang otomatis " + string(p.Path) + ": " + err.Error() + "\n")
				}
			}
		}
	}
}

// mounted: disk tambahan yang sedang terpasang, untuk File Manager.
func mountedDisks() []obj {
	out := []obj{}
	disks, system, err := scan()
	if err != nil {
		return out
	}
	for _, d := range disks {
		for _, p := range parts(d) {
			mount := userMount(p)
			if mount == "" || system[string(d.Name)] != "" {
				continue
			}
			total, free := diskUsage(mount)
			var st syscall.Statfs_t
			readOnly := syscall.Statfs(mount, &st) == nil && st.Flags&1 != 0
			out = append(out, obj{"id": string(p.UUID), "label": filepath.Base(mount), "device": string(p.Path), "mountPoint": mount,
				"fsType": string(p.Fstype), "totalBytes": total, "usedBytes": max(0, total-free), "freeBytes": free, "readOnly": readOnly,
				"removable": d.Rm.truth() || d.Tran == "usb", "transport": string(d.Tran), "model": strings.TrimSpace(string(d.Model))})
		}
	}
	return out
}

func format(device, fsType, label string) error {
	f, ok := filesystem(fsType)
	if !ok || !have(f.mkfs) {
		return fail(400, "Unsupported filesystem.")
	}
	if len(label) > f.maxLabel || strings.ContainsAny(label, "\x00\n/") || strings.HasPrefix(label, "-") {
		return fail(400, "Label is too long or contains invalid characters.")
	}
	if err := run("wipefs", "-a", device); err != nil {
		return err
	}
	args := map[string][]string{"ext4": {"-F", "-L"}, "btrfs": {"-f", "-L"}, "xfs": {"-f", "-L"}, "vfat": {"-F", "32", "-n"},
		"exfat": {"-L"}, "ntfs": {"-f", "-F", "-L"}}[fsType]
	if label == "" {
		args = args[:len(args)-1]
	} else {
		args = append(args, label)
	}
	err := run(f.mkfs, append(args, device)...)
	settle()
	return err
}

// after memformat lalu, bila diminta, memasang dan mencatat pasang otomatis.
func (s *server) after(name, folder, access string, mount, auto bool) error {
	_, part, err := pick(name, true)
	if err != nil {
		return err
	}
	config := diskConfig{Folder: folderName(folder, string(part.Label), name), Access: access, Auto: auto}
	if auto && part.UUID != "" {
		if err := s.saveDisk(string(part.UUID), config); err != nil {
			return err
		}
	}
	if mount || auto {
		_, err = s.mountPart(part, config)
	}
	return err
}

type diskInput struct {
	Confirm, InitGptIfNeeded, AutoMountAfter, MountAfter, Enabled bool
	Mode, FsType, Label, MountFolder, AccessMode                  string
	DirMode, FileMode, Name                                       string
	Level                                                         int
	SizeMb                                                        float64
	Devices                                                       []string
	Partitions                                                    []struct {
		Percent       float64
		FsType, Label string
	}
}

// createPartitions membuat satu atau beberapa partisi GPT di ruang kosong.
func (s *server) createPartitions(name string, in diskInput) error {
	disk, _, err := pick(name, false)
	if err != nil {
		return err
	}
	if isArray(disk) {
		return fail(400, "Format the array directly instead of partitioning it.")
	}
	device := string(disk.Path)
	switch disk.Pttype {
	case "gpt":
	case "":
		if !in.InitGptIfNeeded || disk.Fstype != "" || inUse(disk) {
			return fail(400, "Create a GPT partition table first.")
		}
		if err := run("sgdisk", "-Z", "-o", device); err != nil {
			return err
		}
	default:
		return fail(400, "This disk uses an MBR table. Initialize it as GPT first (erases the disk).")
	}
	type wanted struct {
		size      string
		fs, label string
	}
	var list []wanted
	switch in.Mode {
	case "custom":
		if in.SizeMb < 16 {
			return fail(400, "Partition size must be at least 16 MB.")
		}
		list = []wanted{{"+" + strconv.FormatInt(int64(in.SizeMb), 10) + "M", in.FsType, in.Label}}
	case "split":
		total := 0.0
		for _, p := range in.Partitions {
			total += p.Percent
		}
		if len(in.Partitions) < 2 || len(in.Partitions) > 16 || total > 100.01 {
			return fail(400, "Invalid partition split.")
		}
		for i, p := range in.Partitions {
			size := "+" + strconv.FormatInt(int64(float64(disk.Size.number()/(1<<20))*p.Percent/100)-2, 10) + "M"
			if i == len(in.Partitions)-1 {
				size = "0"
			}
			list = append(list, wanted{size, p.FsType, p.Label})
		}
	default:
		list = []wanted{{"0", in.FsType, in.Label}}
	}
	names := func() map[string]bool {
		out := map[string]bool{}
		if d, _, err := pick(name, false); err == nil {
			for _, c := range d.Children {
				out[string(c.Name)] = true
			}
		}
		return out
	}
	for _, p := range list {
		before := names()
		if err := run("sgdisk", "-n", "0:0:"+p.size, "-t", "0:8300", device); err != nil {
			return err
		}
		settle()
		for created := range names() {
			if before[created] || p.fs == "" {
				continue
			}
			_, part, err := pick(created, true)
			if err != nil {
				return err
			}
			if err := format(string(part.Path), p.fs, p.label); err != nil {
				return err
			}
			if in.AutoMountAfter {
				if err := s.after(created, p.label, "rw", true, true); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func (s *server) diskRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/storage/devices", s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
		out, err := s.inventory()
		if err != nil {
			return err
		}
		writeJSON(w, 200, out)
		return nil
	}))
	action := func(pattern, event string, confirm bool, do func(name string, in diskInput) error) {
		mux.HandleFunc(pattern, s.admin(func(w http.ResponseWriter, r *http.Request, req *request) error {
			var in diskInput
			if err := readBody(w, r, &in); err != nil {
				return err
			}
			if confirm && !in.Confirm {
				return fail(400, "Confirmation is required.")
			}
			if !s.diskLock.TryLock() {
				// Pemasangan otomatis hanya sebentar; tunggu sesaat.
				time.Sleep(2 * time.Second)
				if !s.diskLock.TryLock() {
					return fail(409, "Another disk operation is running.")
				}
			}
			defer s.diskLock.Unlock()
			name := r.PathValue("name")
			if err := do(name, in); err != nil {
				return err
			}
			settle()
			s.record(req, event, first(name, in.Name), strings.TrimSpace(in.FsType+" "+in.Label))
			inventory, err := s.inventory()
			if err != nil {
				return err
			}
			mount := ""
			if _, part, err := pick(name, true); err == nil {
				mount = userMount(part)
			}
			writeJSON(w, 200, obj{"ok": true, "inventory": inventory, "mountPoint": mount})
			return nil
		}))
	}

	action("POST /api/storage/devices/{name}/partition-table", "storage.gpt", true, func(name string, in diskInput) error {
		disk, _, err := pick(name, false)
		if err != nil {
			return err
		}
		if isArray(disk) || inUse(disk) {
			return fail(409, "Unmount all partitions first.")
		}
		if err := run("wipefs", "-a", string(disk.Path)); err != nil {
			return err
		}
		return run("sgdisk", "-Z", "-o", string(disk.Path))
	})
	action("POST /api/storage/devices/{name}/partitions", "storage.partition", true, s.createPartitions)
	action("POST /api/storage/devices/{name}/eject", "storage.eject", false, func(name string, in diskInput) error {
		disk, _, err := pick(name, false)
		if err != nil {
			return err
		}
		if !disk.Rm.truth() && disk.Tran != "usb" {
			return fail(400, "Only removable drives can be ejected.")
		}
		for _, p := range parts(disk) {
			if mount := userMount(p); mount != "" {
				if err := unmount(mount); err != nil {
					return err
				}
			}
		}
		syscall.Sync()
		os.WriteFile("/sys/block/"+string(disk.Kname)+"/device/delete", []byte("1"), 0o200)
		return nil
	})
	action("POST /api/storage/partitions/{name}/format", "storage.format", true, func(name string, in diskInput) error {
		_, part, err := pick(name, true)
		if err != nil {
			return err
		}
		if len(part.mounts()) > 0 {
			return fail(409, "Unmount the partition first.")
		}
		if err := format(string(part.Path), in.FsType, in.Label); err != nil {
			return err
		}
		if in.MountAfter {
			return s.after(name, in.MountFolder, in.AccessMode, true, false)
		}
		return nil
	})
	action("POST /api/storage/partitions/{name}/mount", "storage.mount", false, func(name string, in diskInput) error {
		_, part, err := pick(name, true)
		if err != nil {
			return err
		}
		if len(part.mounts()) > 0 {
			return fail(409, "Already mounted.")
		}
		config := s.diskConfigs()[string(part.UUID)]
		config.Folder, config.Access = folderName(in.MountFolder, string(part.Label), name), in.AccessMode
		_, err = s.mountPart(part, config)
		return err
	})
	action("POST /api/storage/partitions/{name}/unmount", "storage.unmount", false, func(name string, in diskInput) error {
		_, part, err := pick(name, true)
		if err != nil {
			return err
		}
		mount := userMount(part)
		if mount == "" {
			return fail(409, "Not mounted.")
		}
		return unmount(mount)
	})
	action("POST /api/storage/partitions/{name}/automount", "storage.automount", false, func(name string, in diskInput) error {
		_, part, err := pick(name, true)
		if err != nil {
			return err
		}
		if part.UUID == "" {
			return fail(400, "Format the partition first.")
		}
		config := s.diskConfigs()[string(part.UUID)]
		config.Auto, config.Access = in.Enabled, in.AccessMode
		config.Folder = folderName(in.MountFolder, config.Folder, string(part.Label), name)
		if mount := userMount(part); mount != "" {
			config.Folder = filepath.Base(mount)
		}
		return s.saveDisk(string(part.UUID), config)
	})
	action("PATCH /api/storage/partitions/{name}/label", "storage.label", false, func(name string, in diskInput) error {
		_, part, err := pick(name, true)
		if err != nil {
			return err
		}
		f, ok := filesystem(string(part.Fstype))
		if !ok || !have(f.relabel) {
			return fail(400, "This filesystem cannot be renamed.")
		}
		if len(part.mounts()) > 0 {
			return fail(409, "Unmount the partition first.")
		}
		if in.Label == "" || len(in.Label) > f.maxLabel || strings.HasPrefix(in.Label, "-") || strings.ContainsAny(in.Label, "\x00\n/") {
			return fail(400, "Invalid label.")
		}
		device := string(part.Path)
		switch f.id {
		case "btrfs":
			return run(f.relabel, "filesystem", "label", device, in.Label)
		case "xfs":
			return run(f.relabel, "-L", in.Label, device)
		}
		return run(f.relabel, device, in.Label)
	})
	action("PATCH /api/storage/partitions/{name}/permissions", "storage.permissions", false, func(name string, in diskInput) error {
		_, part, err := pick(name, true)
		if err != nil {
			return err
		}
		mount := userMount(part)
		if mount == "" {
			return fail(409, "Mount the partition first.")
		}
		if (in.DirMode != "" && !octalRe.MatchString(in.DirMode)) || (in.FileMode != "" && !octalRe.MatchString(in.FileMode)) {
			return fail(400, "Modes must be octal, for example 0755.")
		}
		config := s.diskConfigs()[string(part.UUID)]
		config.Folder, config.Access, config.DirMode, config.FileMode = filepath.Base(mount), in.AccessMode, in.DirMode, in.FileMode
		if part.UUID != "" {
			if err := s.saveDisk(string(part.UUID), config); err != nil {
				return err
			}
		}
		if err := unmount(mount); err != nil {
			return err
		}
		target, err := s.mountPart(part, config)
		if err != nil {
			return err
		}
		if f, _ := filesystem(string(part.Fstype)); f.posix && in.DirMode != "" && config.Access != "ro" {
			mode, _ := strconv.ParseUint(in.DirMode, 8, 16)
			return os.Chmod(target, os.FileMode(mode))
		}
		return nil
	})
	action("DELETE /api/storage/partitions/{name}", "storage.delete", true, func(name string, in diskInput) error {
		disk, part, err := pick(name, true)
		if err != nil {
			return err
		}
		if part == disk || len(part.mounts()) > 0 {
			return fail(409, "Unmount the partition first.")
		}
		number := partNumberRe.FindString(name)
		if err := run("wipefs", "-a", string(part.Path)); err != nil {
			return err
		}
		if disk.Pttype != "gpt" {
			return run("sfdisk", "--delete", string(disk.Path), number)
		}
		return run("sgdisk", "-d", number, string(disk.Path))
	})
	action("POST /api/storage/raid", "storage.raid.create", true, s.createRaid)
	action("DELETE /api/storage/raid/{name}", "storage.raid.delete", true, s.deleteRaid)
}
