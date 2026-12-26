# MonolithOS: rancangan arsitektur

Status: **draf, menunggu persetujuan**. Ini rancangan sendiri yang meniru pola ZimaOS yang diketahui publik, bukan salinan isi dalamnya.

## Lapisan

| Lapisan | Rancangan |
|---|---|
| Boot | GRUB, UEFI + BIOS lama, pemilih slot A/B |
| Basis OS | Linux dibangun dengan Buildroot (tanpa Debian), kernel LTS, systemd |
| Root filesystem | SquashFS hanya-baca; konfigurasi lewat overlay di partisi data |
| Update | RAUC, slot A/B, kembali otomatis bila boot gagal |
| Perangkat keras | Driver dan firmware dipilih eksplisit: SATA, NVMe, SAS/RAID, virtio, NIC umum |
| Penyimpanan | ext4, btrfs, xfs, mdadm, smartmontools; ZFS menyusul |
| Kontainer | Docker Engine + Compose |
| Berbagi | Samba; iSCSI menyusul |
| Virtualisasi | KVM + libvirt (ZVM) |
| Layanan (Go) | gateway, message bus, user, storage, app management, file, backup, monitor |
| Frontend | React dari monolith-nas.zip, di-build di GitHub Actions |
| Akses jarak jauh | P2P (kandidat ZeroTier, seperti temuan riset) + Tailscale/WireGuard |

## Partisi

| Partisi | Isi |
|---|---|
| ESP / BIOS boot | bootloader |
| system-A, system-B | root SquashFS |
| overlay | pengaturan yang bertahan saat update |
| data | dipasang di `/DATA` |

## Struktur data

```text
/DATA/
  AppData/<aplikasi>/
  Documents/
  Downloads/
  Gallery/
  Media/
  Backup/
```

`/DATA/AppData` dan `/DATA/Media` adalah jalur yang dipakai aplikasi toko ZimaOS/CasaOS, jadi harus sama persis. Folder per disk tambahan dan lokasi data Docker perlu diverifikasi di ZimaOS asli.

## Keamanan

- Firewall aktif, SSH mati secara default, HTTPS default, 2FA, batas percobaan login.
- Layanan hanya terbuka lewat gateway; setiap permintaan diautentikasi di layanan.
- Paket update bertanda tangan.
- Akses file dibatasi ke akar penyimpanan pengguna, termasuk terhadap symlink.

## Uji

Tiap perubahan membangun ISO di GitHub Actions, memasangnya di QEMU (UEFI dan BIOS), lalu menguji: boot, login, pasang satu aplikasi Docker, restart, dan cek data tetap ada. Perangkat keras fisik perlu Anda uji sendiri.
