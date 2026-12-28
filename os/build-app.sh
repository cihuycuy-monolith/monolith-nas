#!/bin/sh
# Bangun antarmuka web dan layanan monolithd ke os/app, untuk disalin ke ISO.
# Perlu Node.js dan Go.
set -eu
root=$(dirname "$(dirname "$(readlink -f "$0")")")
app=$root/os/app
rm -rf "$app"
mkdir -p "$app/usr/bin" "$app/usr/share/monolithos"
(cd "$root/frontend" && npm install --legacy-peer-deps --no-audit --no-fund && npm run build)
cp -R "$root/frontend/dist" "$app/usr/share/monolithos/web"
(cd "$root/backend" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o "$app/usr/bin/monolithd" .)
