#!/usr/bin/env python3
"""Susun paket pembaruan .monas: tar berisi manifest.json lalu rootfs.squashfs.

Pemakaian: make-monas.py rootfs.squashfs VERSI KELUARAN.monas
"""
import hashlib
import io
import json
import os
import sys
import tarfile


def build(image, version, target):
    digest = hashlib.sha256()
    with open(image, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    manifest = json.dumps({"product": "monolithos", "arch": "x86_64", "version": version,
                           "size": os.path.getsize(image), "sha256": digest.hexdigest()}).encode()
    with tarfile.open(target, "w", format=tarfile.USTAR_FORMAT) as archive:
        info = tarfile.TarInfo("manifest.json")
        info.size = len(manifest)
        archive.addfile(info, io.BytesIO(manifest))
        archive.add(image, "rootfs.squashfs")


if __name__ == "__main__":
    build(*sys.argv[1:4])
