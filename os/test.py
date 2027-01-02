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
MENU = r"listed IP Address\."  # baris penutup layar konsol
# ISO rilis sebelumnya, untuk menguji pembaruan .monas dari pemasangan yang sudah ada.
OLD_ISO = os.environ.get("OLD_ISO", "")
OLD_MENU = MENU  # rilis sebelumnya (1.3.2) memakai layar konsol yang sama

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
    def __init__(self, name, args, reboot=False):
        self.name, self.data, self.pos = name, b"", 0
        self.lock = threading.Condition()
        self.mon = f"{WORK}/{name}.mon"
        serial = f"{WORK}/{name}.ser"
        for path in (self.mon, serial):
            if os.path.exists(path):
                os.remove(path)
        base = [a for a in QEMU if not (reboot and a == "-no-reboot")]
        self.proc = subprocess.Popen(
            base + args + ["-monitor", f"unix:{self.mon},server=on,wait=off",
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

    def skip(self):
        """Abaikan keluaran serial yang sudah ada."""
        with self.lock:
            self.pos = len(self.text())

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

    def request(self, url, body=None, method=None, raw=None, timeout=30):
        headers = {"X-Requested-With": "MONOLITH", "X-CSRF-Token": self.csrf}
        data = None
        if raw is not None:
            data, headers["Content-Type"] = raw
        elif body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        try:
            with self.opener.open(urllib.request.Request(url, data, headers, method=method), timeout=timeout) as reply:
                return reply.status, reply.headers, reply.read().decode(errors="replace")
        except urllib.error.HTTPError as error:
            return error.code, error.headers, error.read().decode(errors="replace")

    def api(self, path, body=None, want=200, port=18443, **options):
        status, _, text = self.request(f"https://127.0.0.1:{port}{path}", body, **options)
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
        vm.expect("ENTIRE", 180)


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
        vm.monitor("sendkey y")
        time.sleep(3)
        vm.screenshot("4-sandi")


def login_shell(vm, password):
    vm.send("5")
    vm.expect("Password:", 30)
    vm.send(password + "\r")
    vm.expect("# ", 30)


def change_root_password(vm, current):
    """Menu [3]; sandi sekarang diminta bila sudah ada."""
    vm.send("3")
    if vm.expect("(Current|New) root password", 30).group(1) == b"Current":
        vm.send(current + "\r")
        vm.expect("New root password", 30)
    vm.send(NEW_PASSWORD + "\r")
    vm.expect("Repeat the password", 30)
    vm.send(NEW_PASSWORD + "\r")
    vm.expect("Root password changed", 30)


def shut_down(vm):
    vm.send("7")
    vm.expect("to confirm:", 30)
    vm.send("y")
    vm.wait_exit(120)


def wizard():
    disk = new_disk("wizard")
    with VM("wizard-pasang", medium("usb", "wizard") + drive("sata", disk) + uefi("wizard") + nic("e1000")) as vm:
        vm.pick_serial_entry()
        vm.expect("ENTIRE", 180)
        vm.send("\r", 2)
        vm.expect("Select", 60)
        vm.send("\r", 2)
        vm.expect("PERMANENTLY", 60)
        vm.send("y", 2)
        vm.expect("Required", 60)
        vm.send(PASSWORD + "\r", 2)
        vm.expect("Repeat", 60)
        vm.send(PASSWORD + "\r", 2)
        if vm.expect("(installed|failed)", 600).group(1) == b"failed":
            vm.send("G", 3)  # gulir catatan installer ke baris terakhir
            time.sleep(3)
            raise AssertionError("installer melaporkan gagal")
        vm.send("\r", 2)
        vm.wait_exit(180)

    with VM("wizard-konsol", drive("sata", disk, True) + uefi("wizard") + nic("e1000", WEB)) as vm:
        vm.expect(MENU, 180)
        vm.pos = 0
        vm.expect(re.escape(f"Granite v{VERSION}"), 30)
        vm.expect(r"10\.0\.2\.15", 90)
        vm.expect(MENU, 30)
        time.sleep(3)
        vm.screenshot("konsol")
        assert b"x1b" not in vm.text(), "kode escape tercetak di layar konsol"
        web_check(setup=True)
        login_shell(vm, PASSWORD)
        vm.send("for i in $(seq 60); do systemctl is-active -q docker && break; sleep 2; done; "
                "echo hasil=$(findmnt -no FSTYPE /)-$(findmnt -no FSTYPE /DATA)-$(systemctl is-active docker)\r")
        vm.expect("hasil=squashfs-ext4-active", 180)
        vm.send("exit\r")
        vm.expect(MENU, 30)
        vm.send("3")
        vm.expect("Current root password", 30)
        vm.send("salah-sandi\r")
        vm.expect("Wrong password", 30)
        vm.expect(MENU, 30)
        change_root_password(vm, PASSWORD)
        vm.expect(MENU, 30)
        shut_down(vm)

    # Boot lewat BIOS: sandi baru harus bertahan.
    with VM("wizard-bios", drive("sata", disk, True) + nic("e1000", WEB)) as vm:
        vm.expect(MENU, 180)
        web_check(setup=False)
        login_shell(vm, NEW_PASSWORD)
        vm.send("echo hasil=$(id -u)\r")
        vm.expect("hasil=0", 30)
        vm.send("exit\r")
        vm.expect(MENU, 30)
        shut_down(vm)


REQUIRED = {"web", "firewall", "machine-id", "root-hanya-baca", "data", "folder-data", "versi", "konsol", "docker", "compose", "data-docker", "swap", "samba"}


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
        vm.expect(MENU, 60)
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


FEATURE_PORTS = WEB + ",hostfwd=tcp:127.0.0.1:18444-:8443,hostfwd=tcp:127.0.0.1:18088-:8088"


def eventually(what, check, timeout=120):
    """Ulangi check() sampai hasilnya benar."""
    end, last = time.time() + timeout, None
    while time.time() < end:
        try:
            result = check()
            if result:
                return result
        except Exception as error:
            last = error
        time.sleep(3)
    raise AssertionError(f"tidak tercapai dalam {timeout} dtk: {what} ({last})")


def signed_in(port=18443):
    browser = Browser()
    browser.api("/api/auth/login", {"username": "admin", "password": PASSWORD}, port=port)
    return browser


def upload_update(browser, package):
    boundary = "monolith-uji"
    with open(package, "rb") as f:
        content = f.read()
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="password"\r\n\r\n{PASSWORD}\r\n'
            f'--{boundary}\r\nContent-Disposition: form-data; name="installer"; filename="u.monas"\r\n'
            "Content-Type: application/octet-stream\r\n\r\n").encode() + content + f"\r\n--{boundary}--\r\n".encode()
    result = browser.api("/api/system/update", raw=(body, f"multipart/form-data; boundary={boundary}"), timeout=600)
    assert result["rebooting"], result


def rebooted(vm):
    """Tunggu boot berikutnya sampai layar konsol muncul lagi."""
    vm.expect(r"sistem A\)", 240)
    vm.expect(MENU, 240)


def running_slot(vm):
    """Nomor partisi sistem yang sedang dipakai, dibaca dari shell konsol."""
    vm.skip()
    login_shell(vm, NEW_PASSWORD)
    vm.send("echo slot=$(findmnt -no SOURCE /mnt/overlay >/dev/null; lsblk -no PARTN $(blkid -t "
            "$(grep -o 'root=PARTUUID=[^ ]*' /proc/cmdline | cut -d= -f2-) -o device))\r")
    slot = int(vm.expect(r"slot=\s*(\d+)", 60).group(1))
    vm.send("exit\r")
    vm.expect(MENU, 30)
    return slot


def check_disks(browser):
    """RAID 1 dari dua disk dan satu disk berpartisi tunggal; kembalikan id disk RAID."""
    inventory = browser.api("/api/storage/devices")
    system = [d["name"] for d in inventory["disks"] if d["isSystemDisk"]]
    assert system == ["vda"], f"disk sistem yang dilindungi: {system}"
    spare = sorted(d["name"] for d in inventory["disks"] if not d["isSystemDisk"] and d["name"].startswith("vd"))
    assert len(spare) == 3, f"disk kosong: {spare}"
    browser.api("/api/storage/raid", {"confirm": True, "name": "arsip", "level": 1, "fsType": "ext4",
                                      "devices": spare[:2]}, timeout=300)
    browser.api(f"/api/storage/devices/{spare[2]}/partitions", {
        "confirm": True, "initGptIfNeeded": True, "mode": "full", "fsType": "btrfs", "label": "cadangan",
        "autoMountAfter": True}, timeout=300)
    mounted = {d["label"]: d for d in browser.api("/api/files/disks")["disks"]}
    assert {"arsip", "cadangan"} <= set(mounted), f"disk terpasang: {list(mounted)}"
    disk_id = mounted["arsip"]["id"]
    browser.api("/api/files/create-text", {"scope": "disk", "diskId": disk_id, "parentPath": "", "name": "bukti.txt",
                                           "content": "tersimpan di raid"}, 201)
    # Berkas di disk lain harus dikenali sebagai milik disk itu agar bisa dibuka.
    item = next(i for i in browser.api(f"/api/files/list?scope=disk&diskId={disk_id}&path=")["items"]
                if i["name"] == "bukti.txt")
    assert item["scope"] == "disk" and item["diskId"] == disk_id, item
    status, _, text = browser.request(
        f"https://127.0.0.1:18443/api/files/download?scope=disk&diskId={disk_id}&path=bukti.txt")
    assert status == 200 and "raid" in text, f"buka berkas disk: {status} {text[:200]}"
    browser.api("/api/storage/usage")
    return disk_id


def check_backup(browser):
    browser.api("/api/files/create-text", {"parentPath": "Documents", "name": "cadangkan.txt", "content": "isi"}, 201)
    task = browser.api("/api/backup/tasks", {"name": "Uji", "sourcePath": "/home/Documents",
                                             "destPath": "/run/media/cadangan"}, 201)["task"]
    browser.api(f"/api/backup/tasks/{task['id']}/run", {}, 202)

    def done():
        tasks = browser.api("/api/backup/tasks")["tasks"]
        status = next(t for t in tasks if t["id"] == task["id"])["lastStatus"]
        assert status != "failed", tasks
        return status == "completed"

    eventually("backup selesai", done)


def check_app(browser):
    compose = 'services:\n  uji-web:\n    image: nginx:alpine\n    ports:\n      - "8088:80"\n'
    job = browser.api("/api/apps/docker/install", {"slug": "uji-web", "name": "Uji Web",
                                                   "rawComposeYaml": compose}, 202)["jobId"]

    def done():
        state = browser.api(f"/api/apps/install-status/{job}")["job"]
        assert state["status"] != "failed" and not state["error"], state
        return state["status"] != "running"

    eventually("aplikasi terpasang", done, 300)
    eventually("aplikasi menjawab", lambda: "nginx" in browser.request("http://127.0.0.1:18088/")[2].lower(), 60)


def features():
    disk = new_disk("fitur")
    extra = []
    for i in range(1, 4):
        path = f"{WORK}/fitur-{i}.qcow2"
        subprocess.run(["qemu-img", "create", "-q", "-f", "qcow2", path, "4G"], check=True)
        extra += ["-drive", f"file={path},if=none,id=x{i},format=qcow2", "-device", f"virtio-blk-pci,drive=x{i}"]
    append = "monolith.live console=ttyS0 quiet systemd.show_status=false monolith.autoinstall=/dev/vda"
    with VM("fitur-pasang", medium("cd", "fitur", False) + drive("virtio", disk)
            + ["-kernel", f"{WORK}/bzImage", "-initrd", f"{WORK}/initramfs", "-append", append]) as vm:
        assert vm.expect("MONOLITH-INSTALL-(OK|GAGAL)", 600).group(1) == b"OK", "installer gagal"
        vm.wait_exit(180)

    subprocess.run(["xorriso", "-osirrox", "on", "-indev", ISO, "-extract", "/monolith/rootfs.squashfs",
                    f"{WORK}/rootfs.squashfs"], check=True, capture_output=True)
    good, bad = f"{WORK}/baru.monas", f"{WORK}/rusak.monas"
    with open(f"{WORK}/rusak.squashfs", "wb") as f:
        f.write(b"hsqs" + bytes(1 << 20))
    for image, target in ((f"{WORK}/rootfs.squashfs", good), (f"{WORK}/rusak.squashfs", bad)):
        subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "make-monas.py"),
                        image, VERSION, target], check=True)

    with VM("fitur", drive("virtio", disk, True) + extra + nic("virtio-net-pci", FEATURE_PORTS), reboot=True) as vm:
        vm.expect(MENU, 240)
        change_root_password(vm, NEW_PASSWORD)
        web_check(setup=True)
        browser = signed_in()
        raid = check_disks(browser)
        print("  disk dan RAID: beres", flush=True)
        check_backup(browser)
        print("  backup: beres", flush=True)
        check_app(browser)
        print("  app center: beres", flush=True)

        ports = {"mode": "dhcp", "port": 8081, "httpsPort": 8443, "httpsEnabled": True}
        browser.api("/api/system/network-config", ports, method="PATCH")
        eventually("antarmuka di port baru", lambda: signed_in(18444))
        ports.update(port=80, httpsPort=443)
        signed_in(18444).api("/api/system/network-config", ports, method="PATCH", port=18444)
        browser = eventually("antarmuka kembali ke port bawaan", signed_in)
        print("  ganti port: beres", flush=True)

        assert running_slot(vm) == 3
        vm.skip()
        upload_update(browser, bad)
        rebooted(vm)
        assert running_slot(vm) == 3, "pembaruan rusak seharusnya kembali ke sistem A"
        print("  pembaruan rusak kembali ke sistem lama: beres", flush=True)

        vm.skip()
        upload_update(eventually("masuk", signed_in), good)
        rebooted(vm)
        assert running_slot(vm) == 4, "seharusnya berjalan di sistem B"
        time.sleep(45)  # layanan web menetapkan sistem baru sesudah 30 detik
        vm.skip()
        vm.send("6")
        vm.expect("to confirm:", 30)
        vm.send("y")
        rebooted(vm)
        assert running_slot(vm) == 4, "sistem B tidak tetap sesudah restart"
        print("  pembaruan A/B: beres", flush=True)

        browser = eventually("masuk sesudah pembaruan", signed_in)
        listing = json.dumps(browser.api(f"/api/files/list?scope=disk&diskId={raid}&path="))
        assert "bukti.txt" in listing, "RAID tidak terpasang otomatis"
        eventually("aplikasi hidup sesudah restart",
                   lambda: "nginx" in browser.request("http://127.0.0.1:18088/")[2].lower(), 120)

        shut_down(vm)


UPGRADE_PORTS = WEB + ",hostfwd=tcp:127.0.0.1:18088-:8088,hostfwd=tcp:127.0.0.1:18521-:21000,hostfwd=tcp:127.0.0.1:18445-:445"


def upload_file(browser, folder, name, content):
    boundary = "monolith-uji-berkas"
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
            "Content-Type: application/octet-stream\r\n\r\n").encode() + content + f"\r\n--{boundary}--\r\n".encode()
    status, _, text = browser.request(f"https://127.0.0.1:18443/api/files/upload?scope=personal&path={folder}",
                                      raw=(body, f"multipart/form-data; boundary={boundary}"), timeout=120)
    assert status in (200, 201), f"unggah {name}: {status} {text[:200]}"


def media_samples():
    """Contoh berkas yang tidak bisa dibuka peramban tanpa bantuan server."""
    folder = f"{WORK}/media"
    os.makedirs(folder, exist_ok=True)
    with open(f"{folder}/teks.srt", "w") as f:
        f.write("1\n00:00:00,000 --> 00:00:01,000\nsubtitle tertanam\n")

    def ffmpeg(*args):
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", *args], check=True, cwd=folder)

    colour = ["-f", "lavfi", "-i", "color=c=orange:s=128x96:d=1"]
    ffmpeg(*colour, "-i", "teks.srt", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:s", "srt", "film.mkv")
    ffmpeg(*colour, "-frames:v", "1", "gambar.tiff")
    ffmpeg(*colour, "-frames:v", "1", "gambar.png")
    ffmpeg("-f", "lavfi", "-i", "sine=d=1", "-c:a", "ac3", "nada.ac3")
    subprocess.run(["heif-enc", "gambar.png", "-o", "gambar.heic"], check=True, cwd=folder, capture_output=True)
    samples = {}
    for name in ("film.mkv", "gambar.tiff", "gambar.heic", "nada.ac3"):
        with open(f"{folder}/{name}", "rb") as f:
            samples[name] = f.read()
    samples["film.id.srt"] = b"1\n00:00:00,000 --> 00:00:01,000\nsubtitle luar\n"
    return samples


def check_media(browser):
    for name, content in media_samples().items():
        upload_file(browser, "Documents", name, content)
    base = "https://127.0.0.1:18443/api/files/"
    for name, kind in (("gambar.tiff", "image/jpeg"), ("gambar.heic", "image/jpeg"), ("nada.ac3", "audio/mp4")):
        status, headers, text = browser.request(f"{base}download?path=Documents/{name}", timeout=120)
        assert status == 200 and headers["Content-Type"].startswith(kind), f"{name}: {status} {text[:200]}"
    tracks = {t["id"] for t in browser.api("/api/files/subtitles?path=Documents/film.mkv")["tracks"]}
    assert {"file:film.id.srt", "stream:0"} <= tracks, f"daftar subtitle: {tracks}"
    for track, words in (("file:film.id.srt", "subtitle luar"), ("stream:0", "subtitle tertanam")):
        status, _, text = browser.request(f"{base}subtitle?path=Documents/film.mkv&track={track}", timeout=120)
        assert status == 200 and text.startswith("WEBVTT") and words in text, f"{track}: {status} {text[:200]}"


def install_and_wait(browser, body):
    job = browser.api("/api/apps/docker/install", body, 202)["jobId"]

    def done():
        state = browser.api(f"/api/apps/install-status/{job}")["job"]
        assert state["status"] != "failed" and not state["error"], state
        return state["status"] != "running"

    eventually(f"pasang {body['slug']}", done, 600)


def check_new_installs(browser):
    """Memasang aplikasi BARU sesudah pembaruan (sistem B), seperti dari App Center."""
    compose = 'services:\n  uji-baru:\n    image: httpd:alpine\n    ports:\n      - "8089:80"\n'
    install_and_wait(browser, {"slug": "uji-baru", "name": "Uji Baru", "rawComposeYaml": compose})
    print("  aplikasi baru (compose) di sistem B: beres", flush=True)
    catalog = browser.api("/api/apps/catalog", timeout=300)
    apps = catalog["apps"]
    print(f"  katalog: {len(apps)} aplikasi, galat {catalog['syncError']}", flush=True)
    assert len(apps) >= 150 and not catalog["syncError"], "katalog bawaan tidak lengkap"
    drives = browser.api("/api/storage/drives")
    home = next((d for d in drives["items"] if d["label"] == "Home"), None)
    assert home and home["totalBytes"] > 0 and drives["formattedTotalBytes"] >= home["totalBytes"], drives
    assert not any(d["fsType"] == "swap" or d["label"].startswith("MONOSYS") for d in drives["items"]), drives
    print("  panel drives:", [d["label"] for d in drives["items"]], flush=True)
    for word in ("syncthing",):
        item = next((a for a in apps if a["slug"] == word), None)
        assert item, f"{word} tidak ada di katalog"
        if item:
            install_and_wait(browser, {"slug": item["slug"], "catalogAppId": item["id"], "name": item["name"],
                                       "iconUrl": item["iconUrl"],
                                       "webPort": item["webPort"]})
            print(f"  aplikasi katalog {item['slug']} di sistem B: beres", flush=True)


def check_sharing(browser):
    """Ukuran folder dan berbagi SMB, diakses dari luar VM dengan smbclient."""
    upload_file(browser, "Documents", "bagi.txt", b"isi yang dibagikan\n")

    def sized():
        items = browser.api("/api/files/list")["items"]
        folder = next(i for i in items if i["name"] == "Documents")
        return not folder.get("sizePending") and folder["sizeBytes"] > 0

    eventually("ukuran folder terhitung", sized, 120)
    print("  ukuran folder: beres", flush=True)
    state = browser.api("/api/shares", {"path": "Documents", "password": PASSWORD}, 201)
    assert state["running"] and state["passwordSet"], state

    def smb(password, command, share="Documents"):
        return subprocess.run(["smbclient", f"//127.0.0.1/{share}", "-p", "18445", "-U", f"monolith%{password}",
                               "-m", "SMB3", "-c", command], capture_output=True, text=True, timeout=60)

    def listed():
        result = smb(PASSWORD, "ls")
        assert "bagi.txt" in result.stdout, result.stdout + result.stderr
        return True

    eventually("folder terbuka lewat SMB", listed, 90)
    local = f"{WORK}/dari-smb.txt"
    with open(local, "w") as f:
        f.write("ditulis lewat smb\n")
    result = smb(PASSWORD, f"put {local} dari-smb.txt")
    assert result.returncode == 0, result.stdout + result.stderr
    assert "dari-smb.txt" in json.dumps(browser.api("/api/files/list?path=Documents"))
    assert smb("sandi-yang-salah", "ls").returncode != 0, "sandi salah diterima"
    state = browser.api(f"/api/shares/{state['shares'][0]['id']}", method="DELETE")
    assert not state["shares"] and not state["running"], state
    assert smb(PASSWORD, "ls").returncode != 0, "masih bisa dibuka sesudah berhenti dibagikan"
    print("  berbagi SMB: beres", flush=True)


def check_files_133(browser):
    """Salin/pindah di latar belakang, nama sama, pencarian, thumbnail video, dan Empty Trash."""
    def names(query):
        return sorted(i["name"] for i in browser.api(f"/api/files/{query}")["items"])

    browser.api("/api/files/folder", {"parentPath": "Documents", "name": "tujuan"}, 201)
    move = {"items": ["Documents/film.mkv"], "mode": "copy", "destPath": "Documents/tujuan"}

    def copied(count):
        return eventually("salinan selesai", lambda: len(names("list?path=Documents/tujuan")) == count)

    def transfer(**extra):
        status, _, text = browser.request("https://127.0.0.1:18443/api/files/transfer", {**move, **extra})
        assert status in (200, 202), f"salin: {status} {text[:200]}"

    transfer()
    copied(1)
    existing = browser.api("/api/files/conflicts", {"destPath": "Documents/tujuan", "items": ["film.mkv", "x"]})
    assert existing["existing"] == ["film.mkv"], existing
    transfer(conflict="keep")
    copied(2)
    assert browser.api("/api/jobs")["jobs"], "pekerjaan tidak tercatat"
    assert names("search?path=Documents&q=film").count("film.mkv") >= 2, "pencarian tidak menembus subfolder"
    status, headers, text = browser.request("https://127.0.0.1:18443/api/files/thumb?path=Documents/film.mkv", timeout=120)
    assert status == 200 and headers["Content-Type"] == "image/jpeg", f"thumbnail video: {status} {text[:200]}"
    browser.api("/api/files/views", {"key": "personal:Documents", "view": "grid"}, method="PUT")
    assert browser.api("/api/files/views")["views"]["personal:Documents"] == "grid"
    status, _, _ = browser.request("https://127.0.0.1:18443/api/files/delete", {"items": ["Documents/tujuan"]})
    assert status in (200, 202), f"hapus: {status}"
    eventually("masuk Trash", lambda: len(browser.api("/api/files/trash")["items"]) >= 1)
    status, _, _ = browser.request("https://127.0.0.1:18443/api/files/trash/empty", {})
    assert status in (200, 202), f"kosongkan: {status}"
    eventually("Trash kosong", lambda: not browser.api("/api/files/trash")["items"])
    print("  salin/timpa, cari, thumbnail, Trash: beres", flush=True)


def upgrade():
    """Pasang rilis lama, pakai sebentar, lalu perbarui dengan .monas versi ini."""
    old = f"{WORK}/lama"
    os.makedirs(old, exist_ok=True)
    subprocess.run(["xorriso", "-osirrox", "on", "-indev", OLD_ISO, "-extract", "/boot/bzImage", f"{old}/bzImage",
                    "-extract", "/boot/initramfs.cpio.gz", f"{old}/initramfs"], check=True, capture_output=True)
    disk = new_disk("upgrade")
    cd = ["-drive", f"file={OLD_ISO},if=none,id=cd,format=raw,media=cdrom,readonly=on",
          "-device", "ide-cd,drive=cd,bus=ide.1"]
    append = "monolith.live console=ttyS0 quiet systemd.show_status=false monolith.autoinstall=/dev/vda"
    with VM("upgrade-pasang", cd + drive("virtio", disk)
            + ["-kernel", f"{old}/bzImage", "-initrd", f"{old}/initramfs", "-append", append]) as vm:
        assert vm.expect("MONOLITH-INSTALL-(OK|GAGAL)", 600).group(1) == b"OK", "installer rilis lama gagal"
        vm.wait_exit(180)

    package = f"{WORK}/baru.monas"  # dibuat oleh features()
    with VM("upgrade", drive("virtio", disk, True) + nic("virtio-net-pci", UPGRADE_PORTS), reboot=True) as vm:
        vm.expect(OLD_MENU, 240)
        web_check(setup=True)
        browser = signed_in()
        browser.api("/api/files/create-text", {"parentPath": "Documents", "name": "sebelum.txt", "content": "lama"}, 201)
        check_app(browser)
        vm.skip()
        upload_update(browser, package)
        rebooted(vm)
        browser = eventually("masuk sesudah pembaruan", signed_in)
        assert browser.api("/api/system/info")["version"] == VERSION, "versi tidak berubah"
        listing = json.dumps(browser.api("/api/files/list?path=Documents"))
        assert "sebelum.txt" in listing, "berkas hilang sesudah pembaruan"
        eventually("aplikasi hidup sesudah pembaruan",
                   lambda: "nginx" in browser.request("http://127.0.0.1:18088/")[2].lower(), 180)
        print("  akun, berkas, dan aplikasi lama utuh: beres", flush=True)

        app = next(a for a in browser.api("/api/apps/installed")["apps"] if a["slug"] == "uji-web")
        assert app.get("proxyPort") == 21000, f"port jendela: {app.get('proxyPort')}"
        eventually("aplikasi tampil lewat port jendela",
                   lambda: "nginx" in browser.request("https://127.0.0.1:18521/")[2].lower(), 60)
        assert "nginx" not in Browser().request("https://127.0.0.1:18521/")[2].lower(), "port jendela tanpa login"
        config = browser.api(f"/api/apps/installed/{app['id']}/config")["config"]
        assert "8088" in json.dumps(config["ports"]), config
        print("  app di dalam jendela dan pengaturan aplikasi: beres", flush=True)
        check_media(browser)
        print("  subtitle dan format foto/musik: beres", flush=True)
        check_sharing(browser)
        check_files_133(browser)
        print("  daya:", json.dumps(browser.api("/api/activity/hardware"))[:600], flush=True)

        time.sleep(45)  # sistem baru ditetapkan sesudah 30 detik
        vm.skip()
        vm.send("1")
        vm.expect(MENU, 60)
        vm.screenshot("konsol-sesudah-update")
        assert b"x1b" not in vm.text()[vm.pos - 2000:], "kode escape tercetak di layar konsol"
        change_root_password(vm, NEW_PASSWORD)
        vm.expect(MENU, 30)
        assert running_slot(vm) == 4, "seharusnya berjalan di sistem B"
        check_new_installs(browser)
        browser.api("/api/system/shutdown", {})
        vm.wait_exit(180)
        print("  shutdown dari web tanpa sandi: beres", flush=True)


RESULTS = []
DEADLINE = time.time() + 95 * 60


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
run("fitur: disk, RAID, backup, aplikasi, port, update", features)
if OLD_ISO:
    run("update dari rilis sebelumnya lewat .monas", upgrade)
# (kontroler disk, kartu jaringan, boot kedua lewat UEFI): mewakili PC, server, dan VM.
# MegaRAID tidak diuji: emulasi megasas di QEMU 7.2 ke atas gagal membaca disk
# (https://gitlab.com/qemu-project/qemu/-/issues/1888).
for bus_name, card_name, with_uefi in [
        ("sata", "e1000", True), ("nvme", "e1000e", True), ("virtio", "virtio-net-pci", True),
        ("ide", "rtl8139", True), ("virtio-scsi", "virtio-net-pci", True), ("pvscsi", "vmxnet3", False),
        ("mptsas", "igb", False), ("lsi", "pcnet", False)]:
    run(f"disk {bus_name} + {card_name}", disk_test, bus_name, card_name, with_uefi)

sys.exit(0 if all(r.startswith("LULUS") for r in RESULTS) else 1)
