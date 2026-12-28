// RAID perangkat lunak (md). Larik yang dibuat langsung diformat dan dipasang.
package main

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

var raidNameRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,11}$`)

var raidMinimum = map[int]int{0: 2, 1: 2, 5: 3, 10: 4}

func (s *server) createRaid(_ string, in diskInput) error {
	if !have("mdadm") {
		return fail(400, "RAID tools are not available.")
	}
	if !raidNameRe.MatchString(in.Name) {
		return fail(400, "Array name must be 1–12 letters, numbers, - or _ and start with a letter.")
	}
	minimum, ok := raidMinimum[in.Level]
	if !ok {
		return fail(400, "RAID level must be 0, 1, 5, or 10.")
	}
	devices := slices.Compact(slices.Sorted(slices.Values(in.Devices)))
	if len(devices) < minimum {
		return fail(400, "RAID "+strconv.Itoa(in.Level)+" needs at least "+strconv.Itoa(minimum)+" disks.")
	}
	fsType := first(in.FsType, "ext4")
	if f, ok := filesystem(fsType); !ok || !f.posix || !have(f.mkfs) {
		return fail(400, "Choose ext4, Btrfs, or XFS for an array.")
	}
	var paths []string
	for _, name := range devices {
		disk, _, err := pick(name, false)
		if err != nil {
			return err
		}
		if isArray(disk) || inUse(disk) {
			return fail(409, name+" is in use. Unmount it first.")
		}
		paths = append(paths, string(disk.Path))
	}
	for _, path := range paths {
		if err := run("wipefs", "-a", path); err != nil {
			return err
		}
	}
	array := "/dev/md/" + in.Name
	args := []string{"--create", array, "--run", "--level=" + strconv.Itoa(in.Level), "--raid-devices=" + strconv.Itoa(len(paths)),
		"--metadata=1.2", "--homehost=any", "--name=" + in.Name}
	if err := run("mdadm", append(args, paths...)...); err != nil {
		return err
	}
	settle()
	if err := format(array, fsType, in.Name); err != nil {
		return err
	}
	real, err := filepath.EvalSymlinks(array)
	if err != nil {
		return err
	}
	return s.after(filepath.Base(real), in.Name, "rw", true, true)
}

func (s *server) deleteRaid(name string, _ diskInput) error {
	disk, _, err := pick(name, false)
	if err != nil {
		return err
	}
	if !isArray(disk) {
		return fail(400, "That device is not a RAID array.")
	}
	members, _ := os.ReadDir("/sys/block/" + string(disk.Kname) + "/slaves")
	for _, d := range disk.all() {
		for _, mount := range d.mounts() {
			if !strings.HasPrefix(mount, diskMount+"/") {
				return fail(403, "This array is used by the system.")
			}
			if err := unmount(mount); err != nil {
				return err
			}
		}
	}
	if disk.UUID != "" {
		s.store.update(func(db *database) error { delete(db.Disks, string(disk.UUID)); return nil })
	}
	if err := run("mdadm", "--stop", string(disk.Path)); err != nil {
		return err
	}
	for _, member := range members {
		if err := run("mdadm", "--zero-superblock", "/dev/"+member.Name()); err != nil {
			return err
		}
	}
	return nil
}

// raidStatus membaca keadaan setiap larik dari sysfs.
func (s *server) raidStatus() []obj {
	out := []obj{}
	arrays, _ := filepath.Glob("/sys/block/md*/md")
	for _, dir := range arrays {
		read := func(name string) string { return strings.TrimSpace(readText(filepath.Join(dir, name))) }
		kname := filepath.Base(filepath.Dir(dir))
		members := []string{}
		slaves, _ := os.ReadDir("/sys/block/" + kname + "/slaves")
		for _, m := range slaves {
			members = append(members, m.Name())
		}
		degraded, _ := strconv.Atoi(read("degraded"))
		progress := 0.0
		if done, total, ok := strings.Cut(read("sync_completed"), " / "); ok {
			a, _ := strconv.ParseFloat(done, 64)
			if b, _ := strconv.ParseFloat(total, 64); b > 0 {
				progress = 100 * a / b
			}
		}
		sectors, _ := strconv.ParseInt(strings.TrimSpace(readText("/sys/block/"+kname+"/size")), 10, 64)
		out = append(out, obj{"name": kname, "level": read("level"), "state": read("array_state"), "members": members,
			"degraded": degraded, "action": read("sync_action"), "progress": int(progress), "sizeBytes": sectors * 512})
	}
	return out
}
