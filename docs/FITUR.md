# MonolithOS: daftar fitur acuan

Status dokumen: **draf, menunggu persetujuan**. Pembangunan OS belum dimulai.
Disusun 2026-12-26. Arsitektur ada di [ARSITEKTUR.md](ARSITEKTUR.md).

## Cara membaca

Sumber:
- **M** = ada di `monolith-nas.zip` (versi 1.2.2). Dibaca dari kode; belum dijalankan ulang.
- **Z** = disebut di dokumentasi publik ZimaOS.
- **Z?** = perkiraan atau sumber tidak resmi; harus diverifikasi sebelum dibuat.

Pekerjaan:
- **Sambung** = tampilan sudah ada di zip; backend ditulis/dipindahkan dan diuji di OS baru.
- **Baru** = tampilan dan backend harus dibuat.
- **Berat** = baru, besar, atau bergantung pada perangkat keras/layanan luar.

"Selesai" berarti ada uji otomatis yang lulus di VM, bukan sekadar tampil.

## 1. Instalasi, boot, sistem dasar

| ID | Fitur | Sumber | Pekerjaan | Tahap |
|---|---|---|---|---|
| S01 | ISO bootable UEFI | Z | Baru | 2 |
| S02 | Boot BIOS lama (tambahan MonolithOS) | - | Baru | 2 |
| S03 | Installer layar teks ke HDD/SSD (desain sendiri) | Z | Baru | 2 |
| S04 | Konsol setelah boot: ASCII, alamat IP, menu (desain sendiri) | Z | Baru | 2 |
| S05 | Wizard pertama kali: buat admin, nama server | M, Z | Sambung | 3 |
| S06 | Update OTA / offline dengan rollback A/B | Z | Baru | 4 |
| S07 | Pemulihan sistem dan reset pabrik | M, Z | Sambung + Baru | 4 |
| S08 | Reset password dan reset jaringan dari konsol | Z | Baru | 2 |
| S09 | Instalasi offline | Z | Baru | 2 |
| S10 | VM: QEMU/KVM, Proxmox, VMware, VirtualBox, Hyper-V | Z (Proxmox) | Baru | 2 dan 4 |
| S11 | Migrasi dari CasaOS | Z | Baru | 5 |

## 2. Antarmuka (dari monolith-nas.zip, visual tidak diubah)

| ID | Fitur | Sumber | Pekerjaan | Tahap |
|---|---|---|---|---|
| U01 | Desktop: jendela, dock, menu konteks, "New Window" | M | Sambung | 3 |
| U02 | Posisi dock kiri/bawah/kanan, auto-hide, tambah/hapus ikon | M | Sambung | 3 |
| U03 | App Launcher (launchpad): cari aplikasi dan file, kategori | M | Sambung | 3 |
| U04 | Tampilan tablet (split view) dan ponsel | M | Sambung | 3 |
| U05 | Panel kontrol: jaringan, disk, transfer, restart, matikan, keluar | M | Sambung | 3 |
| U06 | Tema terang/gelap/sistem, wallpaper, kurangi animasi | M | Sambung | 3 |
| U07 | Multi bahasa | M | Sambung | 3 |
| U08 | PWA (pasang di perangkat) | M | Sambung | 3 |
| U09 | Widget dasbor | Z? | Baru | 5 |

## 3. File Manager (sebelumnya "Finder")

| ID | Fitur | Sumber | Pekerjaan | Tahap |
|---|---|---|---|---|
| F01 | Jelajah, urutkan, cari, properti | M, Z | Sambung | 3 |
| F02 | Unggah file/folder, drag and drop, progres transfer, unduh | M | Sambung | 3 |
| F03 | Folder baru, catatan teks, ganti nama, salin, pindah, hapus | M | Sambung | 3 |
| F04 | Tempat sampah: pulihkan, hapus permanen, kosongkan | M | Sambung | 3 |
| F05 | Pratinjau file | M | Sambung | 3 |
| F06 | Bagikan lewat tautan | Z | Baru | 4 |
| F07 | Folder terenkripsi | Z | Baru | 5 |
| F08 | Cloud drive: Google Drive, Dropbox, OneDrive | Z | Berat (perlu akun pengembang tiap layanan) | 5 |
| F09 | Sambung ke NAS lain lewat SMB | Z | Baru | 4 |

## 4. App Center dan Docker

| ID | Fitur | Sumber | Pekerjaan | Tahap |
|---|---|---|---|---|
| A01 | Docker Engine dan Compose jalan di hasil instalasi | Z | Baru (saat ini gagal) | 2 |
| A02 | Toko aplikasi: katalog, kategori, cari, rekomendasi | M, Z | Sambung | 3 |
| A03 | Pasang dengan progres; atur port, volume, env | M, Z | Sambung | 3 |
| A04 | Start, stop, restart, copot, buka | M, Z | Sambung | 3 |
| A05 | Sumber katalog pihak ketiga: URL, unggah zip, sinkron | M, Z | Sambung | 3 |
| A06 | Aplikasi web kustom (pintasan) dan bingkai dalam jendela | M | Sambung | 3 |
| A07 | Impor/ubah YAML Compose | Z | Baru | 4 |
| A08 | Update aplikasi, log, terminal per aplikasi | Z | Baru | 4 |

## 5. Penyimpanan

| ID | Fitur | Sumber | Pekerjaan | Tahap |
|---|---|---|---|---|
| D01 | Daftar disk, ringkasan pemakaian per volume dan pengguna | M, Z | Sambung | 3 |
| D02 | Tabel GPT, buat/hapus/format partisi, label | M | Sambung | 4 |
| D03 | Mount, unmount, automount, izin, eject USB | M, Z | Sambung | 4 |
| D04 | JBOD, RAID 0/1/5/6, pantau dan rebuild | Z | Berat | 4 |
| D05 | Pool ZFS, snapshot | Z | Berat | 5 |
| D06 | Target iSCSI | Z | Berat | 5 |
| D07 | Pindahkan lokasi AppData, image aplikasi, database pengguna | Z | Baru | 4 |

## 6. Backup dan sinkronisasi

| ID | Fitur | Sumber | Pekerjaan | Tahap |
|---|---|---|---|---|
| B01 | Tugas backup: sumber, tujuan, manual/harian/mingguan | M, Z | Sambung | 4 |
| B02 | 3-2-1: satu sumber ke dua tujuan | Z | Baru | 4 |
| B03 | Sumber/tujuan USB, LAN, cloud | Z | Baru (cloud bergantung F08) | 4-5 |
| B04 | Backup komputer (termasuk Time Machine) | Z | Baru | 4 |
| B05 | Backup foto ponsel | Z | Berat (ZimaOS memakai aplikasi klien sendiri) | 5 |

## 7. Media

| ID | Fitur | Sumber | Pekerjaan | Tahap |
|---|---|---|---|---|
| P01 | Photos: galeri, cari, zoom | M, Z | Sambung | 3 |
| P02 | Videos: putar MP4/WEBM | M | Sambung | 3 |
| P03 | Music: putar, ulang, cari | M | Sambung | 3 |
| P04 | DLNA | Z? | Baru | 5 |
| P05 | Pencarian foto/file dengan AI | Z | Berat | 6 |

## 8. Pengguna, jaringan, akses

| ID | Fitur | Sumber | Pekerjaan | Tahap |
|---|---|---|---|---|
| N01 | Multi pengguna: peran, kuota, folder, avatar, nonaktifkan | M, Z | Sambung | 3 |
| N02 | Berbagi folder SMB, Samba multi pengguna | M, Z | Sambung | 4 |
| N03 | IPv4 DHCP/statis, DNS, port, HTTPS | M, Z | Sambung | 3 |
| N04 | Akses jarak jauh P2P tanpa port forwarding | Z | Berat | 4 |
| N05 | Tailscale / WireGuard | Z | Baru | 4 |
| N06 | Aplikasi klien desktop/ponsel | Z | Berat (diganti PWA dulu) | 6 |
| N07 | Thunderbolt direct connect | Z | Berat (perlu perangkat keras) | 6 |

## 9. Pemantauan, VM, lain-lain

| ID | Fitur | Sumber | Pekerjaan | Tahap |
|---|---|---|---|---|
| M01 | Activity: CPU, RAM, jaringan, daya, uptime, riwayat | M | Sambung | 3 |
| M02 | Sesi aktif, log aktivitas, catatan insiden | M | Sambung | 3 |
| M03 | UPS | Z | Baru | 5 |
| M04 | ZVM: buat dan kelola VM | Z | Berat | 5 |
| M05 | Terminal web | Z | Baru (mati secara default) | 4 |
| M06 | API terdokumentasi | Z | Baru | 4 |
| M07 | LLM lokal dan agen AI | Z | Berat (perlu RAM/GPU) | 6 |

## Tahap

1. Selesai: prototipe berbasis Debian (akan ditinggalkan).
2. OS Buildroot: boot, installer, konsol, Docker teruji.
3. Antarmuka asli dari zip tersambung: login, File Manager, App Center, media, pengguna.
4. Penyimpanan, RAID, backup, berbagi, akses jarak jauh, update A/B.
5. ZFS, ZVM, cloud, UPS, fitur lanjutan.
6. AI, aplikasi klien, Thunderbolt.

Jumlah sesi per tahap belum bisa dipastikan.

## Keputusan yang perlu disetujui

1. **Layar untuk fitur Baru.** Zip belum punya tampilan untuk RAID, ZVM, tautan berbagi, akses jarak jauh, dan lainnya. Usul: layar yang ada tidak disentuh; layar baru memakai komponen dan gaya yang sama. Ikon, tab, atau tombol baru akan muncul.
2. **Bagian zip yang tidak cocok dengan OS appliance.** Unduh installer Debian, update `.sh`/`.monas`, "Uninstall", dan kolom user/password Linux. Usul: update diganti paket A/B (tampilan sama bila bisa), installer Debian dan Uninstall disembunyikan.
3. **Bahasa backend.** Zip memakai Node/TypeScript; ZimaOS memakai layanan Go. Usul: tulis layanan Go yang mengikuti API zip, sehingga frontend tidak berubah. Uji di zip dipakai sebagai acuan perilaku.
4. **Keamanan lebih ketat dari ZimaOS.** Firewall aktif, SSH mati, HTTPS default, 2FA.

## Batas yang jujur

- Bagian ZimaOS yang tertutup tidak bisa diperiksa, jadi perilakunya ditiru dari yang tampak publik.
- Kode, logo, dan tampilan ZimaOS tidak disalin.
- Daftar ini selengkap sumber yang dibaca (halaman indeks dan fitur, bukan tiap panduan). Tiap fitur diverifikasi lagi sebelum dibuat.
- CPU 32-bit dan Secure Boot belum didukung.

## Sumber

- https://www.zimaspace.com/docs/zimaos
- https://www.zimaspace.com/docs/zimaos/features
- https://www.zimaspace.com/docs/
- https://www.zimaspace.com/zimaos/timeline
- https://shop.zimaspace.com/blogs/zima-campaign-hub/casaos-vs-zimaos-choice-guide
