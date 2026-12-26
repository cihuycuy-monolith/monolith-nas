#!/bin/sh
# Pasang MonolithOS di Debian/Ubuntu/Raspberry Pi OS. Jalankan dari folder ini: sudo ./install.sh
set -eu
[ "$(id -u)" = 0 ] || { echo "Jalankan dengan sudo." >&2; exit 1; }
cd "$(dirname "$0")"
case "$(uname -m)" in
  x86_64) bin=dist/monolithos-linux-amd64 ;;
  aarch64) bin=dist/monolithos-linux-arm64 ;;
  armv7l) bin=dist/monolithos-linux-armv7 ;;
  *) echo "Arsitektur tidak didukung: $(uname -m)" >&2; exit 1 ;;
esac
(cd dist && sha256sum -c --ignore-missing SHA256SUMS)

apt-get update
apt-get install -y samba
command -v docker >/dev/null || apt-get install -y docker.io
systemctl enable --now docker

id monolithos-files >/dev/null 2>&1 || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin monolithos-files
id monolithos-smb >/dev/null 2>&1 || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin monolithos-smb

touch /etc/samba/monolithos.conf
if ! grep -qF 'include = /etc/samba/monolithos.conf' /etc/samba/smb.conf; then
  cp /etc/samba/smb.conf /etc/samba/smb.conf.sebelum-monolithos
  printf '\n[global]\n   include = /etc/samba/monolithos.conf\n' >> /etc/samba/smb.conf
fi
testparm -s >/dev/null

install -m 0755 "$bin" /usr/local/bin/monolithos
install -m 0644 monolithos.service /etc/systemd/system/monolithos.service
systemctl daemon-reload
systemctl enable monolithos smbd
# MonolithOS dulu: ia menulis pembatasan jaringan Samba sebelum smbd dibuka.
systemctl restart monolithos
sleep 2
systemctl restart smbd

sleep 2
systemctl is-active --quiet monolithos || { journalctl -u monolithos -n 30 --no-pager; exit 1; }
echo "Buka https://$(hostname -I | awk '{print $1}'):8443"
if [ -f /var/lib/monolithos/setup-token ]; then
  echo "Token setup: $(cat /var/lib/monolithos/setup-token)"
fi
echo "Sidik jari sertifikat (cocokkan dengan browser):"
journalctl -u monolithos --no-pager | grep 'sidik jari' | tail -1
