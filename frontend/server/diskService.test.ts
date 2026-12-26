import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { MonolithPaths } from './config.ts';
import { MonolithDB } from './db.ts';
import {
  PERMANENT_HOME_FOLDERS,
  detectMountedDisks,
  isEligibleUserDiskMount,
  isPermanentHomeFolder,
  parseProcMounts,
  resolveDiskMountById,
  unescapeMountPath,
} from './diskService.ts';
import { ensureUserHomeDir, listDirectoryEntries, movePathCrossDeviceSafe } from './fsService.ts';

function createTempPaths(): { tmpRoot: string; paths: MonolithPaths } {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-disk-test-'));
  const paths: MonolithPaths = {
    storageRoot: path.join(tmpRoot, 'storage'),
    usersDir: path.join(tmpRoot, 'storage', 'users'),
    avatarsDir: path.join(tmpRoot, 'storage', 'avatars'),
    trashDir: path.join(tmpRoot, 'storage', 'trash'),
    wallpapersDir: path.join(tmpRoot, 'storage', 'wallpapers'),
    dbPath: path.join(tmpRoot, 'monolith.db'),
    logsDir: path.join(tmpRoot, 'logs'),
  };
  for (const dir of [
    paths.storageRoot,
    paths.usersDir,
    paths.avatarsDir,
    paths.trashDir,
    paths.wallpapersDir,
    paths.logsDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return { tmpRoot, paths };
}

test('unescapeMountPath and parseProcMounts handle escaped mount paths and fs types', () => {
  assert.equal(unescapeMountPath('/media/USB\\040Backup'), '/media/USB Backup');
  const raw = [
    '/dev/sda1 / ext4 rw,relatime 0 1',
    'tmpfs /run tmpfs rw,nosuid 0 0',
    '/dev/sdb1 /media/My\\040Disk ntfs3 rw,uid=1000 0 0',
    '/dev/sdc1 /mnt/Archive exfat ro,noatime 0 0',
  ].join('\n');

  const parsed = parseProcMounts(raw);
  assert.equal(parsed.length, 4);
  assert.equal(parsed[2].mountPoint, '/media/My Disk');
  assert.equal(parsed[2].fsType, 'ntfs3');
  assert.deepEqual(parsed[3].options, ['ro', 'noatime']);
});

test('isEligibleUserDiskMount excludes OS/virtual mounts and allows real disks across any format', () => {
  const { tmpRoot, paths } = createTempPaths();
  try {
    assert.equal(
      isEligibleUserDiskMount({ device: '/dev/sda1', mountPoint: '/', fsType: 'ext4', options: ['rw'] }, paths),
      false
    );
    assert.equal(
      isEligibleUserDiskMount({ device: '/dev/sda2', mountPoint: '/home', fsType: 'ext4', options: ['rw'] }, paths),
      false
    );
    assert.equal(
      isEligibleUserDiskMount({ device: 'tmpfs', mountPoint: '/mnt/tmp', fsType: 'tmpfs', options: ['rw'] }, paths),
      false
    );
    assert.equal(
      isEligibleUserDiskMount({ device: '/dev/loop0', mountPoint: '/snap/core', fsType: 'squashfs', options: ['ro'] }, paths),
      false
    );
    assert.equal(
      isEligibleUserDiskMount({ device: '/dev/sdb1', mountPoint: paths.storageRoot, fsType: 'ext4', options: ['rw'] }, paths),
      false
    );

    for (const fsType of ['ext4', 'ntfs', 'ntfs3', 'fuseblk', 'exfat', 'vfat', 'btrfs', 'xfs', 'zfs', 'cifs', 'nfs4']) {
      assert.equal(
        isEligibleUserDiskMount({ device: '/dev/sdb1', mountPoint: `/mnt/${fsType}_vol`, fsType, options: ['rw'] }, paths),
        true
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('detectMountedDisks & resolveDiskMountById discover real readable/writable and read-only partitions', () => {
  const { tmpRoot, paths } = createTempPaths();
  const prevEnv = process.env.MONOLITH_DISK_MOUNTS_FILE;
  try {
    const ntfsDir = path.join(tmpRoot, 'mounts', 'DataDrive');
    const roDir = path.join(tmpRoot, 'mounts', 'IsoArchive');
    fs.mkdirSync(ntfsDir, { recursive: true });
    fs.mkdirSync(roDir, { recursive: true });
    fs.writeFileSync(path.join(ntfsDir, 'movie.mp4'), 'video-bytes');

    const mountsFile = path.join(tmpRoot, 'proc_mounts');
    fs.writeFileSync(
      mountsFile,
      [
        '/dev/nvme0n1p2 / ext4 rw,relatime 0 1',
        `/dev/sda1 ${ntfsDir} ntfs3 rw,relatime 0 0`,
        `/dev/sr0 ${roDir} iso9660 ro,nosuid 0 0`,
      ].join('\n'),
      'utf8'
    );
    process.env.MONOLITH_DISK_MOUNTS_FILE = mountsFile;

    const disks = detectMountedDisks(paths);
    assert.equal(disks.length, 2);

    const dataDisk = disks.find((d) => d.label === 'DataDrive');
    assert.ok(dataDisk);
    assert.equal(dataDisk.fsType, 'NTFS');
    assert.equal(dataDisk.readOnly, false);

    const roDisk = disks.find((d) => d.label === 'IsoArchive');
    assert.ok(roDisk);
    assert.equal(roDisk.readOnly, true);

    assert.equal(resolveDiskMountById(paths, dataDisk.id, true).mountPoint, ntfsDir);
    assert.throws(() => resolveDiskMountById(paths, roDisk.id, true), /read-only/i);
    assert.throws(() => resolveDiskMountById(paths, 'disk-nonexistent', false), /not available/i);
  } finally {
    if (prevEnv === undefined) delete process.env.MONOLITH_DISK_MOUNTS_FILE;
    else process.env.MONOLITH_DISK_MOUNTS_FILE = prevEnv;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ensureUserHomeDir provisions native Home root with permanent Download/Document/Photo/Video folders', () => {
  const { tmpRoot, paths } = createTempPaths();
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  try {
    const fakeLinuxHome = path.join(tmpRoot, 'linux-home');
    fs.mkdirSync(fakeLinuxHome, { recursive: true });
    process.env.MONOLITH_SYSTEM_HOME_ROOT = fakeLinuxHome;

    const homeDir = ensureUserHomeDir(paths, 'budi');
    assert.equal(homeDir, path.join(fakeLinuxHome, 'budi'));

    for (const folder of PERMANENT_HOME_FOLDERS) {
      assert.equal(fs.existsSync(path.join(homeDir, folder)), true);
      assert.equal(isPermanentHomeFolder('personal', folder), true);
    }

    assert.equal(isPermanentHomeFolder('personal', 'Download/Subfolder'), false);
    assert.equal(isPermanentHomeFolder('disk', 'Download'), false);

    const listing = listDirectoryEntries({
      baseDir: homeDir,
      relPath: '',
      scope: 'personal',
    });
    const names = listing.items.map((i) => i.name).sort();
    assert.deepEqual(names, ['Document', 'Download', 'Photo', 'Video']);
    assert.equal(listing.items.every((i) => i.isPermanent === true), true);
  } finally {
    if (prevHomeRoot === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('MonolithDB migrates legacy trash_items CHECK constraint to allow disk Trash records', () => {
  const { tmpRoot, paths } = createTempPaths();
  try {
    // Seed a legacy database with original_scope CHECK(IN ('personal', 'shared'))
    const legacy = new DatabaseSync(paths.dbPath);
    legacy.exec(`
      CREATE TABLE trash_items (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        original_scope TEXT NOT NULL CHECK(original_scope IN ('personal', 'shared')),
        original_share TEXT,
        original_rel_path TEXT NOT NULL,
        filename TEXT NOT NULL,
        is_dir INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        trash_rel_name TEXT NOT NULL,
        deleted_at TEXT NOT NULL
      );
      INSERT INTO trash_items VALUES ('t1', 'u1', 'personal', NULL, 'old.txt', 'old.txt', 0, 12, 'text/plain', 't1__old.txt', '2026-01-01T00:00:00Z');
    `);
    legacy.close();

    const db = new MonolithDB(paths);
    db.db
      .prepare(
        `INSERT INTO trash_items (id, user_id, original_scope, original_share, original_rel_path, filename, is_dir, size_bytes, mime_type, trash_rel_name, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('t2', 'u1', 'disk', 'disk-abc123', 'report.pdf', 'report.pdf', 0, 42, 'application/pdf', 't2__report.pdf', '2026-02-01T00:00:00Z');

    const rows = (
      db.db.prepare('SELECT id, original_scope FROM trash_items ORDER BY id ASC').all() as Array<{
        id: string;
        original_scope: string;
      }>
    ).map((r) => ({ id: r.id, original_scope: r.original_scope }));
    assert.deepEqual(rows, [
      { id: 't1', original_scope: 'personal' },
      { id: 't2', original_scope: 'disk' },
    ]);

    // Also verify cross-device-safe trash move helper preserves content
    const src = path.join(tmpRoot, 'from_disk.txt');
    const dst = path.join(paths.trashDir, 't2__report.pdf');
    fs.writeFileSync(src, 'hello partition');
    movePathCrossDeviceSafe(src, dst);
    assert.equal(fs.existsSync(src), false);
    assert.equal(fs.readFileSync(dst, 'utf8'), 'hello partition');
    db.db.close();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('HTTP files routes guard permanent Home folders and support full partition CRUD + Trash restore', async () => {
  const express = (await import('express')).default;
  const http = await import('node:http');
  const { createAuthRouter } = await import('./routes/auth.ts');
  const { createFilesRouter } = await import('./routes/files.ts');

  const { tmpRoot, paths } = createTempPaths();
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  const prevMountsFile = process.env.MONOLITH_DISK_MOUNTS_FILE;

  const fakeHomeRoot = path.join(tmpRoot, 'linux-home');
  const diskMountDir = path.join(tmpRoot, 'mounts', 'BackupEXFAT');
  fs.mkdirSync(fakeHomeRoot, { recursive: true });
  fs.mkdirSync(diskMountDir, { recursive: true });
  const mountsFile = path.join(tmpRoot, 'mounts.txt');
  fs.writeFileSync(mountsFile, `/dev/sdc1 ${diskMountDir} exfat rw,noatime 0 0\n`, 'utf8');

  process.env.MONOLITH_SYSTEM_HOME_ROOT = fakeHomeRoot;
  process.env.MONOLITH_DISK_MOUNTS_FILE = mountsFile;

  const db = new MonolithDB(paths);
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));
  app.use('/api/files', createFilesRouter({ db, paths }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const regRes = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({
        username: 'admin',
        displayName: 'Admin',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
        systemName: 'MONOLITH',
      }),
    });
    assert.equal(regRes.status, 201);
    const cookie = (regRes.headers.get('set-cookie') || '').split(';')[0];
    const regData = (await regRes.json()) as { csrfToken: string };
    const authHeaders = {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': regData.csrfToken,
      'X-Requested-With': 'MONOLITH',
    };

    // 1. Permanent folders exist inside native /home/admin root
    const homeListRes = await fetch(`${baseUrl}/api/files/list?scope=personal&path=`, { headers: authHeaders });
    assert.equal(homeListRes.status, 200);
    const homeList = (await homeListRes.json()) as { items: Array<{ name: string; isPermanent?: boolean }> };
    const names = homeList.items.map((i) => i.name).sort();
    assert.deepEqual(names, ['Document', 'Download', 'Photo', 'Video']);
    assert.equal(homeList.items.every((i) => i.isPermanent === true), true);

    // 2. Reject delete, rename, move on permanent folders
    const delPermRes = await fetch(`${baseUrl}/api/files/delete`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ scope: 'personal', items: ['Download'] }),
    });
    assert.equal(delPermRes.status, 403);

    const renPermRes = await fetch(`${baseUrl}/api/files/rename`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ scope: 'personal', relPath: 'Photo', newName: 'Pics' }),
    });
    assert.equal(renPermRes.status, 403);

    const movePermRes = await fetch(`${baseUrl}/api/files/transfer`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        mode: 'move',
        items: ['Video'],
        srcScope: 'personal',
        destScope: 'personal',
        destPath: 'Document',
      }),
    });
    assert.equal(movePermRes.status, 403);

    // 3. Detect partition, create folder + file, delete -> Trash, then restore back to partition
    const disksRes = await fetch(`${baseUrl}/api/files/disks`, { headers: authHeaders });
    assert.equal(disksRes.status, 200);
    const disksPayload = (await disksRes.json()) as { disks: Array<{ id: string; label: string; fsType: string }> };
    assert.equal(disksPayload.disks.length, 1);
    const disk = disksPayload.disks[0];
    assert.equal(disk.label, 'BackupEXFAT');
    assert.equal(disk.fsType, 'EXFAT');

    const mkDiskDir = await fetch(`${baseUrl}/api/files/folder`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ scope: 'disk', diskId: disk.id, parentPath: '', name: 'Photos2026' }),
    });
    assert.equal(mkDiskDir.status, 201);

    const mkDiskFile = await fetch(`${baseUrl}/api/files/create-text`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        scope: 'disk',
        diskId: disk.id,
        parentPath: 'Photos2026',
        name: 'readme.txt',
        content: 'partition ok',
      }),
    });
    assert.equal(mkDiskFile.status, 201);
    assert.equal(fs.existsSync(path.join(diskMountDir, 'Photos2026', 'readme.txt')), true);

    const delDiskFile = await fetch(`${baseUrl}/api/files/delete`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ scope: 'disk', diskId: disk.id, items: ['Photos2026/readme.txt'] }),
    });
    assert.equal(delDiskFile.status, 200);
    assert.equal(fs.existsSync(path.join(diskMountDir, 'Photos2026', 'readme.txt')), false);

    const trashRes = await fetch(`${baseUrl}/api/files/trash`, { headers: authHeaders });
    const trashData = (await trashRes.json()) as { items: Array<{ id: string; original_scope: string }> };
    assert.equal(trashData.items.length, 1);
    assert.equal(trashData.items[0].original_scope, 'disk');

    const restoreRes = await fetch(`${baseUrl}/api/files/trash/restore`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: trashData.items[0].id }),
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(fs.readFileSync(path.join(diskMountDir, 'Photos2026', 'readme.txt'), 'utf8'), 'partition ok');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.db.close();
    if (prevHomeRoot === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
    if (prevMountsFile === undefined) delete process.env.MONOLITH_DISK_MOUNTS_FILE;
    else process.env.MONOLITH_DISK_MOUNTS_FILE = prevMountsFile;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
