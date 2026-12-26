#!/bin/sh
# Boot the built image in QEMU and check that Docker can pull and run a container.
set -e
images=$1; log=$2
cp "$images/rootfs.ext4" /tmp/test.ext4
timeout 600 sudo qemu-system-x86_64 -enable-kvm -cpu host -smp 2 -m 3072 -nographic -no-reboot \
  -kernel "$images/bzImage" -append "root=/dev/vda rw console=ttyS0 monolith.test=1" \
  -drive file=/tmp/test.ext4,format=raw,if=virtio \
  -netdev user,id=n0 -device virtio-net-pci,netdev=n0 < /dev/null > "$log" 2>&1 || true
grep "MONOLITH-TEST" "$log" || true
grep -q "MONOLITH-TEST docker OK" "$log"
