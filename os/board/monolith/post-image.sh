#!/bin/sh
# Dijalankan setelah image filesystem jadi: susun ISO instalasi (BIOS dan UEFI,
# bisa dibakar ke CD atau ditulis mentah ke USB).
set -eu
images=$1
board=$(dirname "$(readlink -f "$0")")
version=$(cat "$board/version")

iso=$BUILD_DIR/monolith-iso
rm -rf "$iso"
mkdir -p "$iso/boot/grub" "$iso/monolith"
cp "$images/bzImage" "$iso/boot/bzImage"
cp "$TARGET_DIR/boot/initramfs.cpio.gz" "$iso/boot/initramfs.cpio.gz"
cp "$images/rootfs.squashfs" "$iso/monolith/rootfs.squashfs"
sed "s/@VERSION@/$version/g" "$board/grub-iso.cfg" >"$iso/boot/grub/grub.cfg"

# grub-mkrescue milik host tidak membawa modul platform: pakai modul GRUB
# yang dibangun untuk target.
mkdir -p "$HOST_DIR/lib/grub"
for platform in i386-pc x86_64-efi; do
	rm -rf "$HOST_DIR/lib/grub/$platform"
	cp -a "$TARGET_DIR/usr/lib/grub/$platform" "$HOST_DIR/lib/grub/$platform"
done
# grub-mkrescue menggambar label boot (untuk Mac) dengan unicode.pf2. GRUB host
# dibangun tanpa pembuat font, jadi berkasnya diambil dari mesin build.
font=/usr/share/grub/unicode.pf2
[ -f "$font" ] || {
	echo "post-image: $font tidak ada (pasang paket grub-common di mesin build)" >&2
	exit 1
}
"$HOST_DIR/bin/grub-mkrescue" --xorriso="$HOST_DIR/bin/xorriso" --label-font="$font" \
	-o "$images/monolithos-$version-x86_64.iso" "$iso" -- -volid MONOLITHOS
ls -lh "$images/monolithos-$version-x86_64.iso" "$images/rootfs.squashfs"
