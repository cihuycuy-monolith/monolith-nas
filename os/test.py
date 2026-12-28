#!/usr/bin/env python3
"""Uji ISO MonolithOS di QEMU/KVM.

Pemakaian: test.py FOLDER_IMAGES FOLDER_HASIL

1. boot    ISO sebagai CD dan USB, firmware BIOS dan UEFI, sampai layar installer.
2. layar   tangkapan layar installer di monitor.
3. wizard  instalasi lewat layar installer sungguhan, lalu menu konsol.
4. disk    instalasi otomatis ke berbagai kontroler disk, boot dua kali, uji mandiri.

Semua uji dijalankan walau ada yang gagal; ringkasannya di hasil.txt.
"""
import glob
import http.cookiejar
import json
import os
import re
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import zlib

IMAGES, OUT = sys.argv[1], os.path.abspath(sys.argv[2])
WORK = "/tmp/monolith-test"
os.makedirs(OUT, exist_ok=True)
os.makedirs(WORK, exist_ok=True)
ISO = glob.glob(f"{IMAGES}/monolithos-*.iso")[0]
VERSION = re.search(r"monolithos-(.+?)-x86_64\.iso", ISO).group(1)
PASSWORD, NEW_PASSWORD = "rahasia-uji-1", "rahasia-uji-2"

QEMU = ["qemu-system-x86_64", "-enable-kvm", "-cpu", "host", "-smp", "2", "-m", "3072",
        "-display", "none", "-vga", "std", "-no-reboot"]
ESCAPES = re.compile(rb"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[()][A-Z0-9]|\x1b[=>78]|[\x00\x0e\x0f]")


def png(source, target):
    """Ubah tangkapan layar PPM dari QEMU menjadi PNG."""
    with open(source, "rb") as f:
        assert f.readline().strip() == b"P6"
        width, height = map(int, f.readline().split())
        f.readline()
        raw = f.read()
    rows = b"".join(b"\x00" + raw[y * width * 3:(y + 1) * width * 3] for y in range(height))

    def chunk(tag, body):
        return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body))

    with open(target, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


class VM:
    def __init__(self, name, args):
        self.name, self.data, self.pos = name, b"", 0
        self.lock = threading.Condition()
        self.mon = f"{WORK}/{name}.mon"
        serial = f"{WORK}/{name}.ser"
        for path in (self.mon, serial):
            if os.path.exists(path):
                os.remove(path)
        self.proc = subprocess.Popen(
            QEMU + args + ["-monitor", f"unix:{self.mon},server=on,wait=off",
                           "-chardev", f"socket,id=s0,path={serial},server=on,wait=on",
                           "-serial", "chardev:s0"],
            stdin=subprocess.DEVNULL, stdout=open(f"{OUT}/{name}.qemu.log", "wb"), stderr=subprocess.STDOUT)
        self.sock = socket.socket(socket.AF_UNIX)
        for _ in range(100):
            try:
                self.sock.connect(serial)
                break
            except OSError:
                if self.proc.poll() is not None:
                    raise RuntimeError(f"QEMU berhenti, lihat {name}.qemu.log")
                time.sleep(0.1)
        threading.Thread(target=self._read, daemon=True).start()

    def __enter__(self):
        return self

    def __exit__(self, kind, value, trace):
        if kind is not None and self.proc.poll() is None:
            self.screenshot("gagal")
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait()
        if kind is not None:
            for source in (self.text()[-3000:], open(f"{OUT}/{self.name}.qemu.log", "rb").read()[-1000:]):
                print(f"--- {self.name}\n{source.decode(errors='replace')}", flush=True)
        with open(f"{OUT}/{self.name}.serial.log", "wb") as f:
            f.write(self.text())

    def _read(self):
        while True:
            try:
                chunk = self.sock.recv(65536)
            except OSError:
                return
            if not chunk:
                return
            with self.lock:
                self.data += chunk
                self.lock.notify_all()

    def text(self):
        return ESCAPES.sub(b"", self.data)

    def expect(self, pattern, timeout=120):
        regex, end = re.compile(pattern.encode()), time.time() + timeout
        while True:
            exited = self.proc.poll() is not None
            with self.lock:
                match = regex.search(self.text(), self.pos)
                if match:
                    self.pos = match.end()
                    return match
                self.lock.wait(1)
            if exited:
                raise AssertionError(f"VM mati sebelum muncul {pattern!r}")
            if time.time() > end:
                raise AssertionError(f"tidak muncul dalam {timeout} dtk: {pattern!r}")

    def send(self, text, pause=1.0):
        time.sleep(pause)
        self.sock.sendall(text.encode())

    def monitor(self, command):
        s = socket.socket(socket.AF_UNIX)
        s.connect(self.mon)
        s.settimeout(5)
        s.recv(4096)
        s.sendall(f"{command}\n".encode())
        time.sleep(0.3)
        s.close()

    def screenshot(self, label):
        ppm = f"{WORK}/{self.name}-{label}.ppm"
        try:
            self.monitor(f"screendump {ppm}")
            time.sleep(1)
            png(ppm, f"{OUT}/{self.name}-{label}.png")
        except Exception as error:  # tangkapan layar tidak boleh menutupi kegagalan asli
            print(f"  tangkapan layar {self.name}-{label} gagal: {error}")

    def pick_serial_entry(self):
        """Pilih menu GRUB kedua (konsol serial). Tombol pertama menghentikan hitung mundur."""
        for _ in range(20):
            time.sleep(1)
            self.monitor("sendkey down")
        self.monitor("sendkey ret")

    def wait_exit(self, timeout=120):
        self.proc.wait(timeout=timeout)


def uefi(name):
    variables = f"{WORK}/{name}.vars"
    if not os.path.exists(variables):
        shutil.copy("/usr/share/OVMF/OVMF_VARS_4M.fd", variables)
    return ["-drive", "if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd",
            "-drive", f"if=pflash,format=raw,file={variables}"]


def medium(kind, name, boot=True):
    """boot=False untuk boot kernel langsung: -kernel sudah memakai bootindex 0."""
    if kind == "cd":
        return ["-drive", f"file={ISO},if=none,id=cd,format=raw,media=cdrom,readonly=on",
                "-device", "ide-cd,drive=cd,bus=ide.1" + (",bootindex=0" if boot else "")]
    stick = f"{WORK}/{name}.usb"
    shutil.copy(ISO, stick)
    return ["-device", "qemu-xhci", "-drive", f"file={stick},if=none,id=usb,format=raw",
            "-device", "usb-storage,drive=usb,removable=on,bootindex=0"]


def new_disk(name):
    path = f"{WORK}/{name}.qcow2"
    subprocess.run(["qemu-img", "create", "-q", "-f", "qcow2", path, "32G"], check=True)
    return path


CONTROLLERS = {"virtio-scsi": "virtio-scsi-pci", "mptsas": "mptsas1068", "pvscsi": "pvscsi",
               "lsi": "lsi53c895a"}


def drive(bus, disk, boot=False):
    """Argumen QEMU untuk satu disk pada kontroler tertentu; boot=True menjadikannya pilihan firmware."""
    args = controller(bus, disk)
    if boot:
        args[-1] += ",bootindex=0"
    return args


def controller(bus, disk):
    args = ["-drive", f"file={disk},if=none,id=d0,format=qcow2"]
    if bus == "ide":
        return args + ["-device", "ide-hd,drive=d0,bus=ide.0"]
    if bus == "sata":
        return args + ["-device", "ahci,id=ahci", "-device", "ide-hd,drive=d0,bus=ahci.0"]
    if bus == "nvme":
        return args + ["-device", "nvme,drive=d0,serial=monolith"]
    if bus == "virtio":
        return args + ["-device", "virtio-blk-pci,drive=d0"]
    return args + ["-device", f"{CONTROLLERS[bus]},id=hba", "-device",
                   "scsi-hd,drive=d0,bus=hba.0" + (",wwn=0x5000c50012345678" if bus == "mptsas" else "")]


def nic(model, forward=""):
    return ["-netdev", "user,id=n0" + forward, "-device", f"{model},netdev=n0,romfile="]


WEB = ",hostfwd=tcp:127.0.0.1:18080-:80,hostfwd=tcp:127.0.0.1:18443-:443"


class Browser:
    """Pemakai dari luar VM: memeriksa antarmuka web menembus firewall."""

    def __init__(self):
        context = ssl._create_unverified_context()  # sertifikat buatan sendiri
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPSHandler(context=context),
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()), NoRedirect())
        self.csrf = ""

    def request(self, url, body=None):
        headers = {"X-Requested-With": "MONOLITH", "X-CSRF-Token": self.csrf}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        try:
            with self.opener.open(urllib.request.Request(url, data, headers), timeout=30) as reply:
                return reply.status, reply.headers, reply.read().decode(errors="replace")
        except urllib.error.HTTPError as error:
            return error.code, error.headers, error.read().decode(errors="replace")

    def api(self, path, body=None, want=200):
        status, _, text = self.request("https://127.0.0.1:18443" + path, body)
        assert status == want, f"{path}: status {status}, ingin {want}: {text[:200]}"
        result = json.loads(text)
        self.csrf = result.get("csrfToken") or self.csrf
        return result


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def web_check(setup):
    """setup=True: jalankan wizard web; False: akun dari boot sebelumnya harus masih ada."""
    browser = Browser()
    for attempt in range(30):
        try:
            status, headers, _ = browser.request("http://127.0.0.1:18080/")
            break
        except OSError:
            if attempt == 29:
                raise
            time.sleep(2)
    assert status == 307 and headers["Location"].startswith("https://"), f"HTTP tidak dialihkan: {status}"
    status, _, page = browser.request("https://127.0.0.1:18443/")
    assert status == 200 and 'id="root"' in page, f"antarmuka tidak tersaji: {status}"
    script = re.search(r'src="(/assets/[^"]+\.js)"', page).group(1)
    assert browser.request("https://127.0.0.1:18443" + script)[0] == 200, "berkas antarmuka hilang"
    assert browser.api("/api/auth/status")["setupRequired"] is setup
    account = {"username": "admin", "password": PASSWORD}
    if setup:
        browser.api("/api/auth/setup", {**account, "confirmPassword": PASSWORD}, 201)
    else:
        browser.api("/api/auth/login", account)
    listing = json.dumps(browser.api("/api/files/list"))
    for folder in ("AppData", "Documents", "Gallery"):
        assert folder in listing, f"folder {folder} tidak tampil di File Manager"


def boot_medium(firmware, kind):
    name = f"boot-{firmware}-{kind}"
    with VM(name, medium(kind, name) + (uefi(name) if firmware == "uefi" else [])) as vm:
        vm.pick_serial_entry()
        vm.expect("SELURUH", 180)


def screens(firmware):
    name = f"layar-{firmware}"
    extra = uefi(name) if firmware == "uefi" else []
    with VM(name, medium("cd", name) + drive("sata", new_disk(name)) + extra) as vm:
        time.sleep(3 if firmware == "bios" else 7)
        vm.screenshot("0-menu")
        time.sleep(45)
        vm.screenshot("1-sambutan")
        for label in ("2-disk", "3-konfirmasi"):
            vm.monitor("sendkey ret")
            time.sleep(3)
            vm.screenshot(label)
        for letter in "hapus":
            vm.monitor(f"sendkey shift-{letter}")
        vm.monitor("sendkey ret")
        time.sleep(3)
        vm.screenshot("4-sandi")


def login_shell(vm, password):
    vm.send("4")
    vm.expect("Password:", 30)
    vm.send(password + "\r")
    vm.expect("# ", 30)


def shut_down(vm):
    vm.send("6")
    vm.expect("ya:", 30)
    vm.send("y")
    vm.wait_exit(120)


def wizard():
    disk = new_disk("wizard")
    with VM("wizard-pasang", medium("usb", "wizard") + drive("sata", disk) + uefi("wizard") + nic("e1000")) as vm:
        vm.pick_serial_entry()
        vm.expect("SELURUH", 180)
        vm.send("\r", 2)
        vm.expect("tempat", 60)
        vm.send("\r", 2)
        vm.expect("PERMANEN", 60)
        vm.send("HAPUS", 2)
        vm.send("\r")
        vm.expect("Dipakai", 60)
        vm.send(PASSWORD + "\r", 2)
        vm.expect("Ulangi", 60)
        vm.send(PASSWORD + "\r", 2)
        if vm.expect("(terpasang|gagal)", 600).group(1) == b"gagal":
            vm.send("G", 3)  # gulir catatan installer ke baris terakhir
            time.sleep(3)
            raise AssertionError("installer melaporkan gagal")
        vm.send("\r", 2)
        vm.wait_exit(180)

    with VM("wizard-konsol", drive("sata", disk, True) + uefi("wizard") + nic("e1000", WEB)) as vm:
        vm.expect("Pilihan:", 180)
        vm.pos = 0
        vm.expect(re.escape(f"Granite v{VERSION}"), 30)
        vm.expect(r"10\.0\.2\.15", 90)
        vm.expect("Pilihan:", 30)
        time.sleep(3)
        vm.screenshot("konsol")
        web_check(setup=True)
        login_shell(vm, PASSWORD)
        vm.send("for i in $(seq 60); do systemctl is-active -q docker && break; sleep 2; done; "
                "echo hasil=$(findmnt -no FSTYPE /)-$(findmnt -no FSTYPE /DATA)-$(systemctl is-active docker)\r")
        vm.expect("hasil=squashfs-ext4-active", 180)
        vm.send("exit\r")
        vm.expect("Pilihan:", 30)
        vm.send("3")
        vm.expect("baru", 30)
        vm.send(NEW_PASSWORD + "\r")
        vm.expect("Ulangi", 30)
        vm.send(NEW_PASSWORD + "\r")
        vm.expect("Sandi root diubah", 30)
        vm.expect("Pilihan:", 30)
        shut_down(vm)

    # Boot lewat BIOS: sandi baru harus bertahan.
    with VM("wizard-bios", drive("sata", disk, True) + nic("e1000", WEB)) as vm:
        vm.expect("Pilihan:", 180)
        web_check(setup=False)
        login_shell(vm, NEW_PASSWORD)
        vm.send("echo hasil=$(id -u)\r")
        vm.expect("hasil=0", 30)
        vm.send("exit\r")
        vm.expect("Pilihan:", 30)
        shut_down(vm)


REQUIRED = {"web", "firewall", "machine-id", "root-hanya-baca", "data", "folder-data", "versi", "konsol", "docker", "compose", "data-docker"}


def self_test(name, args, second):
    with VM(name, args) as vm:
        vm.expect("MONOLITH-TEST selesai", 480)
        vm.screenshot("layar")
        text = vm.text().decode(errors="replace")
        results = dict(re.findall(r"MONOLITH-TEST (\S+) (OK|GAGAL)", text))
        failed = sorted(k for k, v in results.items() if v == "GAGAL")
        units = re.search(r"MONOLITH-TEST unit-gagal: ?([^\r\n]*)", text)
        if units and units.group(1).strip():
            print(f"  catatan {name}: unit systemd gagal: {units.group(1).strip()}")
        assert not failed, f"uji mandiri gagal: {failed}"
        wanted = REQUIRED | ({"boot-kedua", "bertahan-etc", "bertahan-var", "bertahan-docker", "bertahan-machine-id"} if second else {"boot-pertama"})
        assert wanted <= set(results), f"uji tidak lengkap: {sorted(wanted - set(results))}"
        vm.pos = 0  # layar konsol bisa tergambar sesudah uji mandiri selesai
        vm.expect("Pilihan:", 60)
        vm.wait_exit(120)


def direct_kernel(disk):
    """Argumen -kernel untuk sistem yang sudah terpasang di disk, seperti isi grub.cfg-nya."""
    raw = f"{WORK}/partisi.raw"
    subprocess.run(["qemu-img", "convert", "-O", "raw", disk, raw], check=True)
    table = json.loads(subprocess.run(["sfdisk", "--json", raw], check=True, capture_output=True).stdout)
    os.remove(raw)
    uuid = [part["uuid"].lower() for part in table["partitiontable"]["partitions"]]
    append = (f"root=PARTUUID={uuid[2]} ro monolith.overlay=PARTUUID={uuid[4]} "
              f"monolith.data=PARTUUID={uuid[5]} console=ttyS0 quiet monolith.test=1")
    return ["-kernel", f"{WORK}/bzImage", "-initrd", f"{WORK}/initramfs", "-append", append]


def disk_test(bus, card, try_uefi):
    disk = new_disk(bus)
    append = "monolith.live console=ttyS0 loglevel=6 systemd.show_status=false monolith.autoinstall=auto monolith.test=1"
    with VM(f"pasang-{bus}", medium("cd", bus, False) + drive(bus, disk)
            + ["-kernel", f"{WORK}/bzImage", "-initrd", f"{WORK}/initramfs", "-append", append]) as vm:
        result = vm.expect("MONOLITH-INSTALL-(OK|GAGAL)", 600).group(1)
        assert result == b"OK", "installer melaporkan gagal"
        vm.wait_exit(180)
    if bus == "mptsas":
        # QEMU tidak bisa mem-boot lewat kontroler ini (SeaBIOS merusak bacaan kernel, OVMF
        # tidak punya drivernya). Sistem terpasang tetap diuji, dengan kernel dimuat langsung.
        direct = drive(bus, disk) + nic(card) + direct_kernel(disk)
        self_test(f"boot1-{bus}", direct, False)
        self_test(f"boot2-{bus}", direct, True)
    else:
        self_test(f"boot1-{bus}", drive(bus, disk, True) + nic(card), False)
        firmware = uefi(bus) if try_uefi else []
        self_test(f"boot2-{bus}", drive(bus, disk, True) + nic(card) + firmware, True)
    os.remove(disk)


RESULTS = []
DEADLINE = time.time() + 55 * 60


def run(name, function, *args):
    start = time.time()
    if start > DEADLINE:
        RESULTS.append(f"DILEWATI {name}: waktu habis")
    else:
        try:
            function(*args)
            RESULTS.append(f"LULUS {name} ({int(time.time() - start)} dtk)")
        except Exception as error:
            RESULTS.append(f"GAGAL {name}: {error}")
    print(RESULTS[-1], flush=True)
    with open(f"{OUT}/hasil.txt", "w") as f:
        f.write("\n".join(RESULTS) + "\n")


subprocess.run(["xorriso", "-osirrox", "on", "-indev", ISO, "-extract", "/boot/bzImage", f"{WORK}/bzImage",
                "-extract", "/boot/initramfs.cpio.gz", f"{WORK}/initramfs"], check=True, capture_output=True)

for firmware_name in ("bios", "uefi"):
    for kind_name in ("cd", "usb"):
        run(f"boot {firmware_name} {kind_name}", boot_medium, firmware_name, kind_name)
if not any(r.startswith("LULUS") for r in RESULTS):
    sys.exit("ISO tidak bisa boot sama sekali; uji lain dilewati.")
run("layar bios", screens, "bios")
run("layar uefi", screens, "uefi")
run("wizard", wizard)
# (kontroler disk, kartu jaringan, boot kedua lewat UEFI): mewakili PC, server, dan VM.
# MegaRAID tidak diuji: emulasi megasas di QEMU 7.2 ke atas gagal membaca disk
# (https://gitlab.com/qemu-project/qemu/-/issues/1888).
for bus_name, card_name, with_uefi in [
        ("sata", "e1000", True), ("nvme", "e1000e", True), ("virtio", "virtio-net-pci", True),
        ("ide", "rtl8139", True), ("virtio-scsi", "virtio-net-pci", True), ("pvscsi", "vmxnet3", False),
        ("mptsas", "igb", False), ("lsi", "pcnet", False)]:
    run(f"disk {bus_name} + {card_name}", disk_test, bus_name, card_name, with_uefi)

sys.exit(0 if all(r.startswith("LULUS") for r in RESULTS) else 1)
