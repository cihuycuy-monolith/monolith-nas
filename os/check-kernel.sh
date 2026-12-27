#!/bin/sh
# Pastikan opsi di linux.fragment tidak diam-diam dibuang Kconfig.
# Pemakaian: check-kernel.sh FRAGMENT .config
# Opsi yang menentukan bisa-tidaknya boot menggagalkan build; sisanya hanya peringatan.
fragment=$1
config=$2
critical=" SQUASHFS SQUASHFS_ZLIB BLK_DEV_LOOP OVERLAY_FS ISO9660_FS VFAT_FS EXT4_FS EFI_STUB
 BLK_DEV_SD BLK_DEV_SR SATA_AHCI ATA_PIIX BLK_DEV_NVME VIRTIO_BLK SCSI_VIRTIO VMWARE_PVSCSI
 MEGARAID_SAS FUSION_SAS SCSI_SYM53C8XX_2 USB_STORAGE SERIAL_8250_CONSOLE VETH BRIDGE "
critical=" $(echo $critical) "
status=0
for line in $(grep '^CONFIG_' "$fragment"); do
	name=${line%%=*}
	wanted=${line#*=}
	case $wanted in
	m) pattern="^$name=[ym]\$" ;;
	*) pattern="^$name=$wanted\$" ;;
	esac
	grep -q "$pattern" "$config" && continue
	case $critical in
	*" ${name#CONFIG_} "*)
		echo "GAGAL: $line tidak aktif"
		status=1
		;;
	*) echo "peringatan: $line tidak aktif" ;;
	esac
done
exit $status
