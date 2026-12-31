#!/bin/sh
# Swap terkompresi di RAM, setengah ukuran memori (paling besar 4 GB). Di mesin
# kecil ini mencegah kehabisan memori yang mematikan layanan.
set -e
size=$(awk '/^MemTotal:/ { half = int($2 / 2); print (half > 4194304 ? 4194304 : half) }' /proc/meminfo)
grep -q /dev/zram0 /proc/swaps && exit 0
echo "${size}K" >/sys/block/zram0/disksize
mkswap /dev/zram0 >/dev/null
swapon -p 100 /dev/zram0
