# MonolithOS 0.2

Dashboard server rumahan yang terinspirasi CasaOS. Ditulis dari nol, tanpa kode CasaOS dan tanpa pustaka pihak ketiga.

**Status: versi awal (alpha). Jangan dipakai untuk satu-satunya salinan data penting.**

## Fitur
- Desktop: menu bar, dock, jendela, launcher (Ctrl+K), wallpaper, tema, mode HP
- Finder: cari, filter, urutkan, grid/daftar, seret untuk unggah, salin/pindah, catatan, pratinjau
- Recycle Bin, Foto, Video, Musik
- Berbagi (Samba), App Center (4 aplikasi), Penyimpanan, Aktivitas, Pengaturan

## Belum ada (ada di referensi tampilan)
Multi-pengguna dan kuota, Backup, pembaruan sistem, katalog aplikasi eksternal dan aplikasi kustom,
partisi/format disk, pengaturan jaringan, daya (restart/matikan), bahasa Inggris, PWA.

## Pasang dari ISO
1. Unduh `.iso` dan `SHA256SUMS` dari halaman **Releases**.
2. Di PC: tulis ke flashdisk dengan balenaEtcher, Rufus (mode DD), atau `dd`. Di VM: pasang sebagai CD.
3. Boot, pilih disk (minimal 16 GB, **seluruh isinya dihapus**), lalu buat sandi root konsol.
4. Setelah restart, layar konsol menampilkan alamat web dan token setup.

Diuji otomatis di QEMU/KVM: BIOS dan UEFI untuk disk VirtIO, VirtIO-SCSI, SATA, NVMe; BIOS saja untuk
PVSCSI. VMware, VirtualBox, Hyper-V, kontroler LSI SAS dan MegaRAID, RAID hardware lain, dan PC fisik belum diuji.

Belum mendukung Secure Boot: matikan di firmware atau pengaturan VM.

## Pasang di Debian/Ubuntu yang sudah ada
    make build && sudo sh install.sh

## Di VPS
- Jangan buka MonolithOS ke internet. Pakai VPN (WireGuard/Tailscale).
- Di firewall penyedia VPS, tutup port 8443, 139, 445 dan port aplikasi dari publik.
- "Buka ke jaringan" pada aplikasi berarti terbuka ke semua antarmuka, dan Docker melewati UFW.
- Samba hanya menerima alamat privat/VPN, tetapi port tetap mendengarkan.

## Keamanan yang diterapkan
HTTPS wajib; sandi PBKDF2-SHA256 600 ribu iterasi; token setup; batas percobaan login;
perlindungan CSRF; CSP; file manager dikurung dengan `os.Root`; perintah sistem tanpa shell;
katalog aplikasi tertutup; port aplikasi default hanya 127.0.0.1.

## Batasan
- Kode Recycle Bin, salin, cari, pratinjau, ganti sandi, dan antarmuka baru belum ditinjau keamanannya secara terpisah.
- Item di disk eksternal dihapus permanen (tanpa Recycle Bin). Recycle Bin tidak dikosongkan otomatis.
- Pemasangan Griya 0.1 tidak dimigrasikan otomatis (nama layanan dan folder berubah).
- Berjalan sebagai **root** (perlu untuk mount, Samba, Docker). Celah di MonolithOS = akses penuh ke server.
- Belum diuji dengan Docker, Samba, disk fisik, installer, atau perangkat ARM asli.
- Belum ada: update otomatis, 2FA, banyak pengguna, compose kustom, backup.
- Tag image mengikuti versi mayor; perbarui dengan Hapus lalu Pasang (data tetap ada di /srv/monolithos/apps).
- Disk ext4 yang sudah berisi file milik root: subfolder lamanya tidak bisa ditulis lewat MonolithOS/Samba tanpa `chown`.
  Saat mount, pemilik folder teratas disk diubah ke `monolithos-files`.
- Share bawaan Samba di smb.conf (homes, printer) tidak diubah.
- Sesi login hilang saat layanan di-restart.

## Lupa sandi
    sudo monolithos -reset-admin && sudo systemctl restart monolithos && sudo cat /var/lib/monolithos/setup-token

## Membangun dan menguji (Go 1.26+)
    make test
    make build
