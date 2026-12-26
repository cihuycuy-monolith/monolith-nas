#!/bin/bash
# Membangun monolithos.iso. Jalankan sebagai root di Debian 13 setelah "make build".
set -euo pipefail
cd "$(dirname "$0")/.."
work=build; root=$work/root; iso=$work/iso
version=$(sed -n 's/^var version = "\(.*\)"/\1/p' main.go)
rm -rf "$work"; mkdir -p "$iso/live" "$iso/boot/grub"

mmdebstrap --variant=important --components="main contrib non-free non-free-firmware" \
  --include="$(grep -v '^#' iso/packages.list | tr -s ' \n' ',' | sed 's/,$//')" \
  trixie "$root" http://deb.debian.org/debian

cp -r iso/rootfs/. "$root/"
chmod 755 "$root"/usr/local/lib/monolithos/*
install -m 755 dist/monolithos-linux-amd64 "$root/usr/local/bin/monolithos"
install -m 644 monolithos.service "$root/etc/systemd/system/monolithos.service"

chroot "$root" sh -eu <<'CHROOT'
useradd --system --user-group --no-create-home --shell /usr/sbin/nologin monolithos-files
useradd --system --user-group --no-create-home --shell /usr/sbin/nologin monolithos-smb
touch /etc/samba/monolithos.conf
printf '\n[global]\n   include = /etc/samba/monolithos.conf\n' >> /etc/samba/smb.conf
systemctl enable systemd-networkd systemd-resolved monolithos smbd docker avahi-daemon \
  monolithos-installer monolithos-console.timer
passwd -l root
CHROOT

echo monolithos > "$root/etc/hostname"
printf '127.0.0.1 localhost\n127.0.1.1 monolithos\n::1 localhost ip6-localhost\n' > "$root/etc/hosts"
ln -sf /run/systemd/resolve/stub-resolv.conf "$root/etc/resolv.conf"
# Identitas unik dibuat saat boot pertama, bukan dibawa dari image.
: > "$root/etc/machine-id"
rm -rf "$root"/var/lib/dbus/machine-id "$root"/var/cache/apt/archives/*.deb "$root"/var/lib/apt/lists/* "$root"/var/lib/monolithos

cp "$root"/boot/vmlinuz-* "$iso/live/vmlinuz"
cp "$root"/boot/initrd.img-* "$iso/live/initrd.img"
mksquashfs "$root" "$iso/live/filesystem.squashfs" -comp zstd -noappend -quiet
cp iso/grub.cfg "$iso/boot/grub/grub.cfg"
grub-mkrescue -o "$work/monolithos-$version-amd64.iso" "$iso" -- -volid MONOLITHOS
(cd "$work" && sha256sum ./*.iso > SHA256SUMS)
ls -lh "$work"
