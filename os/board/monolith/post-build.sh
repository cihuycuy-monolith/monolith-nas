#!/bin/sh
# Dijalankan Buildroot setelah isi sistem selesai disusun: identitas OS,
# penyesuaian untuk root hanya-baca, dan pembuatan initramfs.
set -eu
target=$1
board=$(dirname "$(readlink -f "$0")")
version=$(cat "$board/version")

# Root hanya-baca (SquashFS); /etc dan /var diberi lapisan tulis oleh initramfs.
echo "/dev/root / squashfs ro 0 0" >"$target/etc/fstab"
rm -f "$target/etc/machine-id"
: >"$target/etc/machine-id"
mkdir -p "$target/DATA" "$target/mnt/overlay" "$target/boot"

rm -f "$target/etc/os-release"
cat >"$target/usr/lib/os-release" <<OSRELEASE
NAME="MonolithOS"
ID=monolithos
VERSION="Granite v$version"
VERSION_ID=$version
PRETTY_NAME="MonolithOS Granite v$version"
OSRELEASE
ln -s ../usr/lib/os-release "$target/etc/os-release"

# Tanggal pembuatan sistem, ditampilkan di layar konsol.
mkdir -p "$target/usr/lib/monolithos"
date -u +%Y-%m-%d >"$target/usr/lib/monolithos/build-date"

# Salinan bawaan konfigurasi jaringan, dipakai menu reset di konsol.
install -D -m 644 "$target/etc/systemd/network/80-wired.network" \
	"$target/usr/share/monolithos/80-wired.network"

# Layanan web dan antarmukanya dibangun lebih dulu ke os/app (lihat build-app.sh).
app=$board/../../app
[ -x "$app/usr/bin/monolithd" ] && [ -f "$app/usr/share/monolithos/web/index.html" ] || {
	echo "post-build: os/app belum dibangun; jalankan os/build-app.sh" >&2
	exit 1
}
rm -rf "$target/usr/share/monolithos/web"
cp -R "$app/." "$target/"

# Buildroot tidak menyalakan getty di tty1; layar konsol MonolithOS memerlukannya.
mkdir -p "$target/etc/systemd/system/getty.target.wants"
ln -sf /usr/lib/systemd/system/getty@.service \
	"$target/etc/systemd/system/getty.target.wants/getty@tty1.service"

# smbd hanya dijalankan lewat monolith-smb.service. Unit bawaan ditutup (mask)
# karena `systemctl preset-all` Buildroot berjalan setelah skrip ini.
mkdir -p "$target/etc/systemd/system"
for unit in smb nmb winbind samba samba-bgqd; do
	rm -f "$target"/etc/systemd/system/*.wants/$unit.service
	ln -sfn /dev/null "$target/etc/systemd/system/$unit.service"
done
rm -f "$target/etc/init.d/S91smb"

# Semua perintah yang dipakai installer, konsol, dan uji harus ada di sistem.
missing=
for cmd in agetty awk bash blkid blockdev dd dialog docker e2fsck efibootmgr findmnt grub-install \
	head ip login lsblk mkfs.ext4 mkfs.vfat mkpasswd mountpoint nft sed seq sgdisk sha256sum stty \
	udevadm uname paste lspci ffmpeg ffprobe heif-dec wc wipefs mount umount sfdisk mdadm mkfs.btrfs btrfs mkfs.exfat \
	exfatlabel mkntfs ntfslabel fatlabel e2label wget grub-editenv ping smbd smbpasswd mkswap swapon; do
	found=
	for dir in usr/bin usr/sbin; do
		if [ -e "$target/$dir/$cmd" ] || [ -L "$target/$dir/$cmd" ]; then found=1; fi
	done
	[ -n "$found" ] || missing="$missing $cmd"
done
if [ -n "$missing" ]; then
	echo "post-build: perintah tidak ada di sistem:$missing" >&2
	exit 1
fi

# Initramfs: busybox, blkid, e2fsck, pustakanya, dan skrip /init.
work=$BUILD_DIR/monolith-initramfs
rm -rf "$work"
mkdir -p "$work/bin" "$work/lib" "$work/dev" "$work/proc" "$work/sys" "$work/run" "$work/newroot"
ln -s lib "$work/lib64"
mkdir -p "$work/etc"
ln -s ../proc/mounts "$work/etc/mtab" # dipakai e2fsck

copy_deps() {
	for needed in $(readelf -d "$1" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p'); do
		copy_lib "$needed"
	done
}

copy_lib() {
	[ -e "$work/lib/$1" ] && return 0
	for dir in lib usr/lib lib64 usr/lib64; do
		if [ -e "$target/$dir/$1" ]; then
			cp -L "$target/$dir/$1" "$work/lib/$1"
			copy_deps "$work/lib/$1"
			return 0
		fi
	done
	echo "initramfs: pustaka $1 tidak ditemukan" >&2
	exit 1
}

copy_bin() {
	for dir in usr/bin usr/sbin bin sbin; do
		if [ -e "$target/$dir/$1" ]; then
			cp -L "$target/$dir/$1" "$work/bin/$1"
			chmod 755 "$work/bin/$1"
			copy_deps "$work/bin/$1"
			return 0
		fi
	done
	echo "initramfs: program $1 tidak ditemukan" >&2
	exit 1
}

copy_bin busybox
copy_bin blkid
copy_bin e2fsck
readelf -d "$work/bin/blkid" | grep -q libblkid || {
	echo "initramfs: blkid bukan milik util-linux" >&2
	exit 1
}
loader=$(readelf -l "$work/bin/busybox" | sed -n 's/.*program interpreter: \(.*\)\]/\1/p')
copy_lib "${loader##*/}"
for applet in sh mount umount mkdir cat sleep head switch_root poweroff reboot; do
	ln -s busybox "$work/bin/$applet"
done
install -m 755 "$board/initramfs-init" "$work/init"
# Lewat berkas sementara agar kegagalan cpio menghentikan build (tidak tertutup pipa).
(cd "$work" && find . | LC_ALL=C sort | cpio --quiet -o -H newc -R 0:0) >"$work.cpio"
gzip -9 -c "$work.cpio" >"$target/boot/initramfs.cpio.gz"
