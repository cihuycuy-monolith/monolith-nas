#!/usr/bin/env python3
"""Uji ISO di QEMU: menu boot, instalasi otomatis, lalu boot BIOS dan UEFI."""
import glob, json, os, socket, ssl, subprocess, sys, time, urllib.request

iso = glob.glob("build/*.iso")[0]
os.makedirs("build/test", exist_ok=True)
T = "build/test"
OVMF = "/usr/share/OVMF/OVMF_CODE_4M.fd"
base = ["qemu-system-x86_64", "-m", "3072", "-smp", "2", "-display", "none", "-no-reboot"]
if os.path.exists("/dev/kvm"):
    base += ["-enable-kvm", "-cpu", "host"]

def run(args):
    subprocess.run(args, check=True)

def uefi():
    run(["cp", "/usr/share/OVMF/OVMF_VARS_4M.fd", f"{T}/vars.fd"])
    return ["-drive", f"if=pflash,format=raw,readonly=on,file={OVMF}", "-drive", f"if=pflash,format=raw,file={T}/vars.fd"]

def screenshot(mon, name):
    s = socket.socket(socket.AF_UNIX)
    s.connect(mon)
    s.sendall(f"screendump {os.path.abspath(T)}/{name}.ppm\n".encode())
    time.sleep(1)
    s.close()

def menu(name, extra):
    mon = f"{T}/{name}.sock"
    p = subprocess.Popen(base + extra + ["-cdrom", iso, "-boot", "d", "-monitor", f"unix:{mon},server,nowait"])
    time.sleep(8)
    screenshot(mon, f"{name}-menu")
    time.sleep(60)
    screenshot(mon, f"{name}-installer")
    p.kill(); p.wait()

def install(disk, bus, dev):
    run(["qemu-img", "create", "-q", "-f", "qcow2", disk, "24G"])
    run(["xorriso", "-osirrox", "on", "-indev", iso, "-extract", "/live/vmlinuz", f"{T}/vmlinuz", "-extract", "/live/initrd.img", f"{T}/initrd.img"])
    log = f"{T}/install-{bus}.log"
    run(["timeout", "900"] + base + drive(disk, bus) + ["-cdrom", iso, "-kernel", f"{T}/vmlinuz", "-initrd", f"{T}/initrd.img",
        "-append", f"boot=live console=ttyS0 monolithos.autoinstall={dev}", "-serial", f"file:{log}"])
    assert "MONOLITHOS-INSTALL-OK" in open(log, errors="replace").read(), "instalasi gagal, lihat " + log

def drive(disk, bus):
    d = ["-drive", f"file={disk},if=none,id=d0,format=qcow2"]
    if bus == "virtio":
        return d + ["-device", "virtio-blk-pci,drive=d0"]
    if bus == "sata":
        return d + ["-device", "ahci,id=a", "-device", "ide-hd,drive=d0,bus=a.0"]
    if bus == "nvme":
        return d + ["-device", "nvme,drive=d0,serial=mono"]
    hba = {"virtio-scsi": "virtio-scsi-pci", "pvscsi": "pvscsi", "lsisas": "mptsas1068"}[bus]
    return d + ["-device", f"{hba},id=r", "-device", "scsi-hd,drive=d0,bus=r.0"]

def boot(name, disk, bus, nic, extra):
    mon = f"{T}/{name}.sock"
    serial = f"{T}/{name}-serial.log"
    p = subprocess.Popen(base + extra + drive(disk, bus) + ["-monitor", f"unix:{mon},server,nowait", "-serial", f"file:{serial}",
        "-netdev", "user,id=n,hostfwd=tcp:127.0.0.1:18443-:8443", "-device", f"{nic},netdev=n"])
    ctx = ssl._create_unverified_context()  # sertifikat buatan sendiri, hanya uji lokal
    try:
        end = time.time() + 240
        while True:
            try:
                st = json.load(urllib.request.urlopen("https://127.0.0.1:18443/api/status", context=ctx, timeout=5))
                break
            except Exception:
                if time.time() > end:
                    screenshot(mon, f"{name}-gagal")
                    raise
                time.sleep(3)
        assert st["setup"] is True, st
        time.sleep(25)
        screenshot(mon, f"{name}-konsol")
        # Layar konsol harus benar-benar muncul, bukan hanya web yang hidup.
        console = open(serial, errors="replace").read()
        for want in ("M O N O L I T H", "Token setup", "https://10.0.2.15:8443", "login:"):
            assert want in console, f"{name}: konsol tidak menampilkan {want!r}"
        print(f"OK {name}: {st}", flush=True)
    finally:
        p.kill(); p.wait()

menu("bios", [])
menu("uefi", uefi())
# (bus disk, perangkat di dalam VM, kartu jaringan): mewakili VM dan server yang berbeda.
for bus, dev, nic in [("virtio", "/dev/vda", "virtio-net-pci"), ("sata", "/dev/sda", "e1000"),
                      ("nvme", "/dev/nvme0n1", "vmxnet3"), ("virtio-scsi", "/dev/sda", "virtio-net-pci"),
                      ("pvscsi", "/dev/sda", "vmxnet3"), ("lsisas", "/dev/sda", "igb")]:
    disk = f"{T}/{bus}.qcow2"
    install(disk, bus, dev)
    boot(f"{bus}-bios", disk, bus, nic, [])
    # Firmware OVMF di mesin uji tidak menemukan disk PVSCSI; LSI SAS diperlakukan sama.
    if bus not in ("pvscsi", "lsisas"):
        boot(f"{bus}-uefi", disk, bus, nic, uefi())
    os.remove(disk)
