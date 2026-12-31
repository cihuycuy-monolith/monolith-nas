# Menu boot sistem terpasang, dipakai installer dan pembaruan.
# shellcheck shell=bash

# write_grub_cfg BERKAS PARTUUID_PENGATURAN PARTUUID_DATA "console=..." TAMBAHAN PARTUUID_A [PARTUUID_B]
#
# saved_entry di grubenv menunjuk sistem yang terakhir berhasil jalan. next_entry
# dipakai satu kali sesudah pembaruan: bila sistem baru gagal, boot berikutnya
# kembali ke sistem lama.
write_grub_cfg() {
	local out=$1 conf=$2 data=$3 consoles=$4 extra=$5 serial= word unit speed slot=3 id=a label=A uuid
	shift 5
	for word in $consoles; do
		case $word in console=ttyS*) serial=${word#console=} ;; esac
	done
	{
		echo "set timeout=3"
		# Mengubah entri boot atau membuka baris perintah GRUB bisa melewati sandi
		# root, jadi dikunci dengan sandi acak. Entri biasa tetap boot sendiri.
		echo "set superusers=root"
		echo "password root $(head -c 32 /dev/urandom | sha256sum | cut -c1-40)"
		if [ -n "$serial" ]; then
			unit=${serial#ttyS}
			unit=${unit%%,*}
			speed=115200
			case $serial in *,*) speed=${serial#*,} ;; esac
			echo "serial --unit=$unit --speed=${speed%%[!0-9]*}"
			echo "terminal_input --append serial"
			echo "terminal_output --append serial"
		fi
		cat <<'CFG'
set default=slot-a
load_env
if [ -n "${saved_entry}" ]; then set default="${saved_entry}"; fi
set trial=
if [ -n "${next_entry}" ]; then
	set default="${next_entry}"
	set next_entry=
	save_env next_entry
	set trial=monolith.trial
	# Kernel sistem baru tidak bisa dimuat: langsung kembali ke sistem lama.
	if [ "${saved_entry}" = slot-b ]; then set fallback=1; else set fallback=0; fi
fi
export trial
CFG
		for uuid; do
			cat <<CFG
menuentry "MonolithOS Granite (sistem $label)" --id slot-$id --unrestricted {
	insmod part_gpt
	insmod squash4
	regexp --set=disk '^([^,]*),' \$root
	set root="\$disk,gpt$slot"
	linux /boot/bzImage root=PARTUUID=$uuid ro monolith.overlay=PARTUUID=$conf monolith.data=PARTUUID=$data $consoles quiet panic=10$extra \$trial
	initrd /boot/initramfs.cpio.gz
}
CFG
			slot=4 id=b label=B
		done
	} >"$out"
}
