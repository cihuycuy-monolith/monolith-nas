import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { MonolithPaths } from './config.ts';
import { MonolithDB, toSafeUser, type UserRecord } from './db.ts';
import { ensureUserHomeDir } from './fsService.ts';
import { extractMediaCaptureDate } from './mediaDate.ts';
import { createAdminAndSystemRouters } from './routes/admin.ts';
import { createAuthRouter } from './routes/auth.ts';
import { createFilesRouter } from './routes/files.ts';
import {
  buildDrivesOverviewPayload,
  scanStorageInventory,
  StorageManagerService,
  type StorageCapabilities,
  type StorageCommandRunner,
} from './storageManagerService.ts';
import { assertHelperBinaryReady, getPowerHelperStatus, SystemPowerService } from './systemPowerService.ts';

function makeTempPaths(root: string): MonolithPaths {
  const paths: MonolithPaths = {
    storageRoot: path.join(root, 'storage'),
    usersDir: path.join(root, 'storage', 'users'),
    avatarsDir: path.join(root, 'storage', 'avatars'),
    trashDir: path.join(root, 'storage', 'trash'),
    wallpapersDir: path.join(root, 'storage', 'wallpapers'),
    dbPath: path.join(root, 'database', 'monolith.db'),
    logsDir: path.join(root, 'logs'),
  };
  for (const dir of [
    paths.storageRoot,
    paths.usersDir,
    paths.avatarsDir,
    paths.trashDir,
    paths.wallpapersDir,
    path.dirname(paths.dbPath),
    paths.logsDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return paths;
}

function buildSyntheticJpegWithExif(dateString: string): Buffer {
  // Build little-endian TIFF header + IFD0 pointing to ExifIFD + DateTimeOriginal (0x9003)
  const dateBytes = Buffer.from(`${dateString}\0`, 'ascii');
  // TIFF layout:
  // 0..7:   "II", 42, ifd0Offset = 8
  // 8..21:  IFD0: count=1 (2B), tag 0x8769 LONG (4) count=1 value=26 (12B), next=0 (4B) => ends at 26
  // 26..43: ExifIFD: count=1 (2B), tag 0x9003 ASCII (2) count=dateBytes.length offset=44 (12B), next=0 (4B) => ends at 44
  // 44..:   dateBytes
  const tiff = Buffer.alloc(44 + dateBytes.length);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);

  // IFD0 at 8
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x8769, 10);
  tiff.writeUInt16LE(4, 12); // LONG
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt32LE(26, 18); // ExifIFD offset
  tiff.writeUInt32LE(0, 22);

  // ExifIFD at 26
  tiff.writeUInt16LE(1, 26);
  tiff.writeUInt16LE(0x9003, 28); // DateTimeOriginal
  tiff.writeUInt16LE(2, 30); // ASCII
  tiff.writeUInt32LE(dateBytes.length, 32);
  tiff.writeUInt32LE(44, 36);
  tiff.writeUInt32LE(0, 40);

  dateBytes.copy(tiff, 44);

  const exifHeader = Buffer.from('Exif\0\0', 'ascii');
  const app1Payload = Buffer.concat([exifHeader, tiff]);
  const app1Header = Buffer.alloc(4);
  app1Header[0] = 0xff;
  app1Header[1] = 0xe1;
  app1Header.writeUInt16BE(app1Payload.length + 2, 2);

  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app1Header,
    app1Payload,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function buildSyntheticPngWithCreationTime(isoDate: string): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(1, 0);
  ihdrData.writeUInt32BE(1, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const makeChunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, crc]);
  };
  const textPayload = Buffer.from(`Creation Time\0${isoDate}`, 'utf8');
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdrData),
    makeChunk('tEXt', textPayload),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildSyntheticWebpWithExif(dateString: string): Buffer {
  const jpegWithExif = buildSyntheticJpegWithExif(dateString);
  const tiff = jpegWithExif.subarray(12, jpegWithExif.length - 2);
  const exifChunkPayload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const pad = exifChunkPayload.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
  const chunkHdr = Buffer.alloc(8);
  chunkHdr.write('EXIF', 0, 'ascii');
  chunkHdr.writeUInt32LE(exifChunkPayload.length, 4);
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunkHdr, exifChunkPayload, pad]);
  const riffHdr = Buffer.alloc(8);
  riffHdr.write('RIFF', 0, 'ascii');
  riffHdr.writeUInt32LE(body.length, 4);
  return Buffer.concat([riffHdr, body]);
}

function buildSyntheticMp4WithCreationIso(isoDate: string): Buffer {
  const mp4EpochMs = Date.UTC(1904, 0, 1, 0, 0, 0);
  const secondsSince1904 = Math.floor((Date.parse(isoDate) - mp4EpochMs) / 1000);

  const mvhdPayload = Buffer.alloc(16);
  mvhdPayload[0] = 0; // version 0
  mvhdPayload.writeUInt32BE(secondsSince1904, 4);
  const mvhd = Buffer.alloc(8 + mvhdPayload.length);
  mvhd.writeUInt32BE(mvhd.length, 0);
  mvhd.write('mvhd', 4, 'ascii');
  mvhdPayload.copy(mvhd, 8);

  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write('moov', 4, 'ascii');
  mvhd.copy(moov, 8);

  const ftyp = Buffer.alloc(16);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('isom', 8, 'ascii');

  return Buffer.concat([ftyp, moov]);
}

test('extractMediaCaptureDate extracts JPEG EXIF, PNG tEXt, WebP EXIF, MP4 mvhd, and falls back to min(birthtime, mtime)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-mediadate-'));
  try {
    const jpgPath = path.join(tmpDir, 'exif.jpg');
    fs.writeFileSync(jpgPath, buildSyntheticJpegWithExif('2021:07:14 09:30:00'));
    const newerTime = new Date('2026-01-05T00:00:00.000Z');
    fs.utimesSync(jpgPath, newerTime, newerTime);
    const jpgMeta = extractMediaCaptureDate(jpgPath, '.jpg', fs.statSync(jpgPath));
    assert.equal(jpgMeta.takenAt, '2021-07-14T09:30:00.000Z');

    const pngPath = path.join(tmpDir, 'created.png');
    fs.writeFileSync(pngPath, buildSyntheticPngWithCreationTime('2022-03-04T12:15:30Z'));
    const pngMeta = extractMediaCaptureDate(pngPath, '.png', fs.statSync(pngPath));
    assert.equal(pngMeta.takenAt, '2022-03-04T12:15:30.000Z');

    const webpPath = path.join(tmpDir, 'shot.webp');
    fs.writeFileSync(webpPath, buildSyntheticWebpWithExif('2020:11:02 06:05:04'));
    const webpMeta = extractMediaCaptureDate(webpPath, '.webp', fs.statSync(webpPath));
    assert.equal(webpMeta.takenAt, '2020-11-02T06:05:04.000Z');

    const mp4Path = path.join(tmpDir, 'clip.mp4');
    fs.writeFileSync(mp4Path, buildSyntheticMp4WithCreationIso('2023-08-20T18:00:00.000Z'));
    const mp4Meta = extractMediaCaptureDate(mp4Path, '.mp4', fs.statSync(mp4Path));
    assert.equal(mp4Meta.takenAt, '2023-08-20T18:00:00.000Z');

    const plainJpg = path.join(tmpDir, 'plain.jpg');
    fs.writeFileSync(plainJpg, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const oldMtime = new Date('2019-05-10T10:00:00.000Z');
    fs.utimesSync(plainJpg, oldMtime, oldMtime);
    const plainMeta = extractMediaCaptureDate(plainJpg, '.jpg', fs.statSync(plainJpg));
    assert.equal(plainMeta.takenAt, '2019-05-10T10:00:00.000Z');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('media RBAC scanning isolates standard users, surfaces standard user media to master admin newest-first, and enforces ownerUserId authorization', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-media-rbac-'));
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  const fakeHomeRoot = path.join(tmpRoot, 'linux-home');
  fs.mkdirSync(fakeHomeRoot, { recursive: true });
  process.env.MONOLITH_SYSTEM_HOME_ROOT = fakeHomeRoot;

  const paths = makeTempPaths(tmpRoot);
  const db = new MonolithDB(paths);
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));
  const adminRouters = createAdminAndSystemRouters({ db, paths });
  app.use('/api/users', adminRouters.usersRouter);
  app.use('/api/files', createFilesRouter({ db, paths }));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({
        username: 'admin',
        displayName: 'Master Admin',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
        systemName: 'MONOLITH',
      }),
    });
    assert.equal(setupRes.status, 201);
    const adminCookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];
    const setupJson = (await setupRes.json()) as { csrfToken: string; user: { id: string } };
    const adminHeaders = {
      Cookie: adminCookie,
      'X-CSRF-Token': setupJson.csrfToken,
      'X-Requested-With': 'MONOLITH',
      'Content-Type': 'application/json',
    };

    const createAliceRes = await fetch(`${baseUrl}/api/users/create`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'alice',
        displayName: 'Alice',
        password: 'StrongPassword123!',
        role: 'standard',
      }),
    });
    assert.equal(createAliceRes.status, 201);
    const aliceJson = (await createAliceRes.json()) as { user: { id: string } };

    const aliceLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({ username: 'alice', password: 'StrongPassword123!' }),
    });
    assert.equal(aliceLoginRes.status, 200);
    const aliceCookie = (aliceLoginRes.headers.get('set-cookie') || '').split(';')[0];

    const aliceRow = db.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(aliceJson.user.id) as unknown as UserRecord;
    const adminRow = db.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(setupJson.user.id) as unknown as UserRecord;
    const aliceUser = toSafeUser(aliceRow);
    const adminUser = toSafeUser(adminRow);
    const aliceHome = ensureUserHomeDir(paths, aliceUser);
    const adminHome = ensureUserHomeDir(paths, adminUser);

    fs.writeFileSync(path.join(aliceHome, 'Photo', 'alice-old.jpg'), buildSyntheticJpegWithExif('2020:01:15 08:00:00'));
    fs.writeFileSync(path.join(aliceHome, 'Photo', 'alice-new.jpg'), buildSyntheticJpegWithExif('2024:11:20 14:15:00'));
    fs.writeFileSync(path.join(adminHome, 'Photo', 'admin-mid.jpg'), buildSyntheticJpegWithExif('2022:06:01 10:00:00'));

    // Standard user sees ONLY Alice's photos sorted newest -> oldest
    const aliceMediaRes = await fetch(`${baseUrl}/api/files/media?category=image`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(aliceMediaRes.status, 200);
    const aliceMedia = (await aliceMediaRes.json()) as { items: Array<{ name: string; takenAt?: string }> };
    assert.deepEqual(
      aliceMedia.items.map((i) => i.name),
      ['alice-new.jpg', 'alice-old.jpg']
    );

    // Master Admin sees all 3 photos sorted newest -> oldest with ownerUserId set for Alice's files
    const adminMediaRes = await fetch(`${baseUrl}/api/files/media?category=image`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(adminMediaRes.status, 200);
    const adminMedia = (await adminMediaRes.json()) as {
      items: Array<{ name: string; relPath: string; ownerUserId?: string; ownerDisplayName?: string }>;
    };
    assert.deepEqual(
      adminMedia.items.map((i) => i.name),
      ['alice-new.jpg', 'admin-mid.jpg', 'alice-old.jpg']
    );
    const aliceItem = adminMedia.items.find((i) => i.name === 'alice-new.jpg')!;
    assert.equal(aliceItem.ownerUserId, aliceUser.id);
    assert.equal(aliceItem.ownerDisplayName, 'Alice');

    // Admin can stream/download Alice's photo via ownerUserId
    const adminDownloadAlice = await fetch(
      `${baseUrl}/api/files/download?scope=personal&ownerUserId=${encodeURIComponent(aliceUser.id)}&path=${encodeURIComponent(aliceItem.relPath)}`,
      { headers: { Cookie: adminCookie } }
    );
    assert.equal(adminDownloadAlice.status, 200);

    // Standard user CANNOT download another user's file via ownerUserId
    const aliceDownloadAdmin = await fetch(
      `${baseUrl}/api/files/download?scope=personal&ownerUserId=${encodeURIComponent(adminUser.id)}&path=${encodeURIComponent('Photo/admin-mid.jpg')}`,
      { headers: { Cookie: aliceCookie } }
    );
    assert.equal(aliceDownloadAdmin.status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.db.close();
    if (prevHomeRoot === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('buildDrivesOverviewPayload aggregates strictly formatted drives and excludes unformatted drives', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-drives-overview-'));
  try {
    const paths = makeTempPaths(tmpRoot);
    const GiB = 1024 ** 3;
    const cap: StorageCapabilities = {
      helperInstalled: true,
      sudoConfigured: true,
      privilegedActionsReady: true,
      tools: {
        lsblk: true,
        parted: true,
        blkid: true,
        findmnt: true,
        udevadm: true,
        eject: true,
        setfacl: true,
        sudo: true,
      },
      filesystems: [],
    };
    const runner: StorageCommandRunner = {
      getCapabilities: () => cap,
      readLsblk: () => [
        {
          name: '/dev/nvme0n1',
          kname: 'nvme0n1',
          path: '/dev/nvme0n1',
          type: 'disk',
          size: 120 * GiB,
          model: 'OS SSD',
          tran: 'nvme',
          rota: false,
          pttype: 'gpt',
          children: [
            {
              name: '/dev/nvme0n1p1',
              kname: 'nvme0n1p1',
              path: '/dev/nvme0n1p1',
              type: 'part',
              size: 100 * GiB,
              fstype: 'ext4',
              mountpoint: '/',
              mountpoints: ['/'],
            },
            {
              name: '/dev/nvme0n1p2',
              kname: 'nvme0n1p2',
              path: '/dev/nvme0n1p2',
              type: 'part',
              size: 16 * GiB,
              fstype: 'swap',
              mountpoint: '[SWAP]',
              mountpoints: ['[SWAP]'],
            },
          ],
        },
        {
          name: '/dev/sda',
          kname: 'sda',
          path: '/dev/sda',
          type: 'disk',
          size: 200 * GiB,
          model: 'Unformatted Partition Disk',
          tran: 'usb',
          rm: true,
          rota: true,
          pttype: 'gpt',
          children: [
            {
              name: '/dev/sda1',
              kname: 'sda1',
              path: '/dev/sda1',
              type: 'part',
              size: 200 * GiB,
              fstype: null,
              mountpoint: null,
              mountpoints: [],
            },
          ],
        },
        {
          name: '/dev/sdb',
          kname: 'sdb',
          path: '/dev/sdb',
          type: 'disk',
          size: 500 * GiB,
          model: 'Blank Unpartitioned HDD',
          tran: 'sata',
          rm: false,
          rota: true,
          pttype: '',
          children: [],
        },
      ],
      readMounts: () => [{ device: '/dev/nvme0n1p1', mountPoint: '/', fsType: 'ext4', options: ['rw'] }],
      readSwaps: () => ['/dev/nvme0n1p2'],
      readFstab: () => [],
      statFs: () => ({
        totalBytes: 100 * GiB,
        usedBytes: 40 * GiB,
        freeBytes: 60 * GiB,
      }),
      runHelper: async () => ({ stdout: '', stderr: '' }),
    };

    const inventory = scanStorageInventory(paths, runner);
    const overview = buildDrivesOverviewPayload(inventory, {
      storageRoot: paths.storageRoot,
      totalBytes: 10 * GiB,
      usedBytes: 2 * GiB,
      freeBytes: 8 * GiB,
    });

    assert.equal(overview.formattedTotalBytes, 100 * GiB);
    assert.equal(overview.formattedUsedBytes, 40 * GiB);
    assert.equal(overview.formattedFreeBytes, 60 * GiB);
    assert.equal(overview.usagePercent, 40);

    const formatted = overview.items.filter((d) => d.isFormatted);
    const unformatted = overview.items.filter((d) => !d.isFormatted);
    assert.equal(formatted.length, 1);
    assert.equal(unformatted.length, 2);
    assert.ok(unformatted.some((d) => d.kind === 'partition' && d.partPath === '/dev/sda1' && d.usedBytes === 0));
    assert.ok(unformatted.some((d) => d.kind === 'disk' && d.diskPath === '/dev/sdb' && d.usedBytes === 0));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('System power endpoints enforce master_admin RBAC, block root shutdown confirmation, and run non-root shutdown/reboot', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-power-test-'));
  const paths = makeTempPaths(tmpRoot);
  const db = new MonolithDB(paths);

  let rebootCount = 0;
  const shutdownCalls: Array<{ username: string; password: string }> = [];
  const powerService = new SystemPowerService({
    executeReboot: async () => {
      rebootCount += 1;
    },
    executeShutdown: async (username, password) => {
      shutdownCalls.push({ username, password });
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));
  const adminRouters = createAdminAndSystemRouters({
    db,
    paths,
    storageManager: new StorageManagerService(paths),
    powerService,
  });
  app.use('/api/users', adminRouters.usersRouter);
  app.use('/api/system', adminRouters.systemRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({
        username: 'admin',
        displayName: 'Master Admin',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
        systemName: 'MONOLITH',
      }),
    });
    const adminCookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];
    const setupJson = (await setupRes.json()) as { csrfToken: string };
    const adminHeaders = {
      Cookie: adminCookie,
      'X-CSRF-Token': setupJson.csrfToken,
      'X-Requested-With': 'MONOLITH',
      'Content-Type': 'application/json',
    };

    await fetch(`${baseUrl}/api/users/create`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'viewer',
        displayName: 'Viewer',
        password: 'StrongPassword123!',
        role: 'standard',
      }),
    });
    const stdLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({ username: 'viewer', password: 'StrongPassword123!' }),
    });
    const stdCookie = (stdLogin.headers.get('set-cookie') || '').split(';')[0];
    const stdJson = (await stdLogin.json()) as { csrfToken: string };
    const stdHeaders = {
      Cookie: stdCookie,
      'X-CSRF-Token': stdJson.csrfToken,
      'X-Requested-With': 'MONOLITH',
      'Content-Type': 'application/json',
    };

    // Standard user blocked
    const stdReboot = await fetch(`${baseUrl}/api/system/reboot`, { method: 'POST', headers: stdHeaders, body: '{}' });
    assert.equal(stdReboot.status, 403);
    const stdShutdown = await fetch(`${baseUrl}/api/system/shutdown`, {
      method: 'POST',
      headers: stdHeaders,
      body: JSON.stringify({ username: 'nasuser', password: 'pw' }),
    });
    assert.equal(stdShutdown.status, 403);

    // Root account strictly blocked on shutdown
    const rootShutdown = await fetch(`${baseUrl}/api/system/shutdown`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ username: 'root', password: 'rootpassword' }),
    });
    assert.equal(rootShutdown.status, 403);

    // Missing password rejected
    const missingPw = await fetch(`${baseUrl}/api/system/shutdown`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ username: 'nasuser', password: '' }),
    });
    assert.equal(missingPw.status, 400);

    // Valid non-root shutdown succeeds and forwards credentials safely
    const validShutdown = await fetch(`${baseUrl}/api/system/shutdown`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ username: 'nasuser', password: 'secret-linux-password' }),
    });
    assert.equal(validShutdown.status, 200);
    assert.deepEqual(shutdownCalls, [{ username: 'nasuser', password: 'secret-linux-password' }]);

    // Valid reboot succeeds
    const validReboot = await fetch(`${baseUrl}/api/system/reboot`, {
      method: 'POST',
      headers: adminHeaders,
      body: '{}',
    });
    assert.equal(validReboot.status, 200);
    assert.equal(rebootCount, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('deploy/monolith-system-helper is non-empty, passes bash -n, rejects root/UID<1000/wrong password, and verifies SHA-512 + yescrypt hashes via stdin', async () => {
  const helperPath = path.resolve(process.cwd(), 'deploy', 'monolith-system-helper');
  assert.ok(fs.existsSync(helperPath));
  assert.ok(fs.statSync(helperPath).size > 500, 'monolith-system-helper must not be empty');
  execFileSync('bash', ['-n', helperPath]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-syshelper-'));
  const prevHelperEnv = process.env.MONOLITH_SYSTEM_HELPER_PATH;
  try {
    // Reject 0-byte helper binary in default runner
    const emptyHelper = path.join(tmpDir, 'empty-helper');
    fs.writeFileSync(emptyHelper, '');
    process.env.MONOLITH_SYSTEM_HELPER_PATH = emptyHelper;
    const emptySvc = new SystemPowerService();
    await assert.rejects(() => emptySvc.rebootHost(), /empty|sync-storage-privileges/i);

    // Generate genuine libcrypt hashes via perl (SHA-512 + Debian 12/13 yescrypt $y$)
    const sha512Hash = execFileSync('perl', ['-e', 'print crypt("RightPass!1", q($6$rounds=5000$testsalt123$))'], { encoding: 'utf8' }).trim();
    const yescryptHash = execFileSync('perl', ['-e', 'print crypt("DebianYes!2", q($y$j9T$pShXlbOIDi9roD2GEBEuA1))'], { encoding: 'utf8' }).trim();
    assert.ok(sha512Hash.startsWith('$6$'), 'expected SHA-512 hash');
    assert.ok(yescryptHash.startsWith('$y$'), 'expected yescrypt hash');

    const passwdDb = path.join(tmpDir, 'test-passwd-shadow');
    fs.writeFileSync(
      passwdDb,
      [
        `root:0:${sha512Hash}`,
        `monolith:999:${sha512Hash}`,
        `nasuser:1000:${sha512Hash}`,
        `yesuser:1001:${yescryptHash}`,
      ].join('\n'),
      'utf8'
    );
    const actionLog = path.join(tmpDir, 'power-actions.log');
    fs.chmodSync(tmpDir, 0o777);
    fs.chmodSync(passwdDb, 0o644);

    const testEnv = {
      ...process.env,
      MONOLITH_POWER_DRY_RUN: '1',
      MONOLITH_POWER_DRY_RUN_LOG: actionLog,
      MONOLITH_TEST_PASSWD_DB: passwdDb,
    };
    const spawnUid = typeof process.getuid === 'function' && process.getuid() === 0 ? 65534 : undefined;
    const helperSpawnOpts = spawnUid !== undefined ? { env: testEnv, encoding: 'utf8' as const, uid: spawnUid } : { env: testEnv, encoding: 'utf8' as const };

    const rebootRes = spawnSync('bash', [helperPath, 'reboot'], helperSpawnOpts);
    assert.equal(rebootRes.status, 0, rebootRes.stderr);

    const rootRes = spawnSync('bash', [helperPath, 'shutdown', 'root'], { ...helperSpawnOpts, input: 'RightPass!1\n' });
    assert.notEqual(rootRes.status, 0);

    const sysRes = spawnSync('bash', [helperPath, 'shutdown', 'monolith'], { ...helperSpawnOpts, input: 'RightPass!1\n' });
    assert.notEqual(sysRes.status, 0);

    const wrongPw = spawnSync('bash', [helperPath, 'shutdown', 'nasuser'], { ...helperSpawnOpts, input: 'WrongPass\n' });
    assert.notEqual(wrongPw.status, 0);

    const okSha = spawnSync('bash', [helperPath, 'shutdown', 'nasuser'], { ...helperSpawnOpts, input: 'RightPass!1\n' });
    assert.equal(okSha.status, 0, okSha.stderr);

    const okYescrypt = spawnSync('bash', [helperPath, 'shutdown', 'yesuser'], { ...helperSpawnOpts, input: 'DebianYes!2\n' });
    assert.equal(okYescrypt.status, 0, okYescrypt.stderr);

    const checkRes = spawnSync('bash', [helperPath, 'check'], helperSpawnOpts);
    assert.equal(checkRes.status, 0, checkRes.stderr);
    assert.match(checkRes.stdout, /MONOLITH_SYSTEM_HELPER_OK/);

    const logged = fs.readFileSync(actionLog, 'utf8').trim().split('\n');
    assert.deepEqual(logged, ['reboot', 'poweroff', 'poweroff']);
  } finally {
    if (prevHelperEnv === undefined) delete process.env.MONOLITH_SYSTEM_HELPER_PATH;
    else process.env.MONOLITH_SYSTEM_HELPER_PATH = prevHelperEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sync-storage-privileges.sh auto-installs, repairs deleted monolith-system-helper on --boot, and stays idempotent', () => {
  const syncScript = path.resolve(process.cwd(), 'deploy', 'sync-storage-privileges.sh');
  execFileSync('bash', ['-n', syncScript]);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-sync-boot-'));
  try {
    const testRootfs = path.join(tmpRoot, 'rootfs');
    const backendCopy = path.join(testRootfs, 'opt', 'monolith-nas', 'backend');
    fs.mkdirSync(path.join(backendCopy, 'deploy'), { recursive: true });
    fs.mkdirSync(path.join(testRootfs, 'srv', 'monolith-storage'), { recursive: true });
    fs.cpSync(path.resolve(process.cwd(), 'deploy'), path.join(backendCopy, 'deploy'), { recursive: true });
    fs.chmodSync(tmpRoot, 0o777);
    // Ensure non-root test user can traverse and write inside testRootfs
    execFileSync('chmod', ['-R', 'a+rwX', testRootfs]);

    const spawnUid = typeof process.getuid === 'function' && process.getuid() === 0 ? 65534 : undefined;
    const syncEnv = {
      ...process.env,
      MONOLITH_TEST_ROOTFS: testRootfs,
      MONOLITH_APP_DIR: path.join(testRootfs, 'opt', 'monolith-nas'),
      MONOLITH_STORAGE_ROOT: path.join(testRootfs, 'srv', 'monolith-storage'),
    };
    const spawnOpts = spawnUid !== undefined ? { env: syncEnv, encoding: 'utf8' as const, uid: spawnUid } : { env: syncEnv, encoding: 'utf8' as const };

    // 1. Fresh run (--no-restart) installs helpers, sudoers, and systemd unit
    const first = spawnSync('bash', [path.join(backendCopy, 'deploy', 'sync-storage-privileges.sh'), '--no-restart'], spawnOpts);
    assert.equal(first.status, 0, first.stderr || first.stdout);

    const sysHelper = path.join(testRootfs, 'usr', 'local', 'sbin', 'monolith-system-helper');
    const stoHelper = path.join(testRootfs, 'usr', 'local', 'sbin', 'monolith-storage-helper');
    const updHelper = path.join(testRootfs, 'usr', 'local', 'sbin', 'monolith-update-helper');
    const sudoers = path.join(testRootfs, 'etc', 'sudoers.d', 'monolith-storage');
    const unit = path.join(testRootfs, 'etc', 'systemd', 'system', 'monolith-nas.service');

    assert.ok(fs.existsSync(sysHelper));
    assert.ok(fs.existsSync(stoHelper));
    assert.ok(fs.existsSync(updHelper));
    assert.ok(fs.existsSync(sudoers));
    assert.ok(fs.existsSync(unit));
    assert.equal(fs.statSync(sysHelper).mode & 0o777, 0o750);
    assert.equal(fs.statSync(stoHelper).mode & 0o777, 0o750);
    assert.equal(fs.statSync(updHelper).mode & 0o777, 0o750);
    assert.equal(fs.statSync(sudoers).mode & 0o777, 0o440);
    const sudoersContent = fs.readFileSync(sudoers, 'utf8');
    assert.equal(/NOPASSWD:\s*ALL\b/.test(sudoersContent), false);
    assert.ok(sudoersContent.includes('/usr/local/sbin/monolith-storage-helper'));
    assert.ok(sudoersContent.includes('/usr/local/sbin/monolith-system-helper'));
    assert.ok(sudoersContent.includes('/usr/local/sbin/monolith-update-helper'));
    assert.ok(fs.readFileSync(unit, 'utf8').includes('ExecStartPre=+/bin/bash'));

    // 2. Simulate missing monolith-system-helper and monolith-update-helper and run --boot repair
    fs.unlinkSync(sysHelper);
    fs.unlinkSync(updHelper);
    assert.equal(fs.existsSync(sysHelper), false);
    assert.equal(fs.existsSync(updHelper), false);
    const bootRepair = spawnSync('bash', [path.join(backendCopy, 'deploy', 'sync-storage-privileges.sh'), '--boot'], spawnOpts);
    assert.equal(bootRepair.status, 0, bootRepair.stderr || bootRepair.stdout);
    assert.equal(fs.existsSync(sysHelper), true);
    assert.equal(fs.existsSync(updHelper), true);
    assert.ok(fs.statSync(sysHelper).size > 500);
    assert.ok(fs.statSync(updHelper).size > 500);

    // 3. Idempotent second run succeeds cleanly
    const second = spawnSync('bash', [path.join(backendCopy, 'deploy', 'sync-storage-privileges.sh'), '--boot'], spawnOpts);
    assert.equal(second.status, 0, second.stderr || second.stdout);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('SystemPowerService ALWAYS executes absolute helper via sudo -n, validates via sudo -n -l without X_OK, and rejects unsafe states', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-sudo-power-'));
  const prevSudoEnv = process.env.MONOLITH_SUDO_PATH;
  const prevHelperEnv = process.env.MONOLITH_SYSTEM_HELPER_PATH;
  const prevSudoersEnv = process.env.MONOLITH_SUDOERS_PATH;
  const prevDryRun = process.env.MONOLITH_POWER_DRY_RUN;
  const prevDryLog = process.env.MONOLITH_POWER_DRY_RUN_LOG;
  const prevPasswdDb = process.env.MONOLITH_TEST_PASSWD_DB;

  try {
    const sysHelperSrc = path.resolve(process.cwd(), 'deploy', 'monolith-system-helper');
    const mockHelper = path.join(tmpDir, 'monolith-system-helper');
    fs.copyFileSync(sysHelperSrc, mockHelper);
    fs.chmodSync(mockHelper, 0o755);

    const sudoersFile = path.join(tmpDir, 'sudoers-monolith');
    fs.writeFileSync(
      sudoersFile,
      'monolith ALL=(root) NOPASSWD: /usr/local/sbin/monolith-storage-helper, /usr/local/sbin/monolith-system-helper, /usr/local/sbin/monolith-update-helper\n',
      'utf8'
    );

    const sudoLog = path.join(tmpDir, 'sudo-calls.log');
    const sudoListDenyFlag = path.join(tmpDir, 'deny-sudo-l');
    const sudoListAllFlag = path.join(tmpDir, 'all-sudo-l');
    const mockSudo = path.join(tmpDir, 'mock-sudo');
    fs.writeFileSync(
      mockSudo,
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" != "-n" ]]; then
  echo "missing -n flag" >&2
  exit 99
fi
shift
if [[ "\${1:-}" == "-l" ]]; then
  shift
  if [[ -f "${sudoListDenyFlag}" ]]; then
    echo "sudo: a password is required" >&2
    exit 1
  fi
  if [[ -f "${sudoListAllFlag}" ]]; then
    echo "User monolith may run the following commands:"
    echo "    (root) NOPASSWD: ALL"
    exit 0
  fi
  printf '%s\\n' "\${1:-}"
  exit 0
fi
printf '%s\\n' "$*" >> "${sudoLog}"
if [[ "$(id -u)" == "0" ]]; then
  exec perl -e '$(=$)=65534; $<=$>=65534; exec @ARGV' -- "$@"
fi
exec "$@"
`,
      'utf8'
    );
    fs.chmodSync(mockSudo, 0o755);

    const sha512Hash = execFileSync('perl', ['-e', 'print crypt("RightPass!1", q($6$rounds=5000$testsalt123$))'], { encoding: 'utf8' }).trim();
    const passwdDb = path.join(tmpDir, 'passwd-shadow');
    fs.writeFileSync(passwdDb, `nasuser:1000:${sha512Hash}\n`, 'utf8');
    const powerLog = path.join(tmpDir, 'power-dry.log');
    fs.chmodSync(tmpDir, 0o777);
    fs.chmodSync(passwdDb, 0o644);
    fs.chmodSync(mockHelper, 0o755);

    process.env.MONOLITH_SYSTEM_HELPER_PATH = mockHelper;
    process.env.MONOLITH_SUDOERS_PATH = sudoersFile;
    process.env.MONOLITH_POWER_DRY_RUN = '1';
    process.env.MONOLITH_POWER_DRY_RUN_LOG = powerLog;
    process.env.MONOLITH_TEST_PASSWD_DB = passwdDb;

    // 1. Without sudo binary, both status and assertHelperBinaryReady reject direct execution
    process.env.MONOLITH_SUDO_PATH = path.join(tmpDir, 'missing-sudo');
    const missingStatus = getPowerHelperStatus(mockHelper, sudoersFile);
    assert.equal(missingStatus.sudoAvailable, false);
    assert.equal(missingStatus.systemPowerReady, false);
    assert.throws(() => assertHelperBinaryReady(mockHelper, 'reboot host', sudoersFile), /sudo binary/i);

    const noSudoSvc = new SystemPowerService();
    await assert.rejects(() => noSudoSvc.rebootHost(), /sudo binary|direct non-sudo execution/i);
    await assert.rejects(() => noSudoSvc.shutdownHost('nasuser', 'RightPass!1'), /sudo binary|direct non-sudo execution/i);

    // 2. Relative helper path rejected even when sudo exists
    process.env.MONOLITH_SUDO_PATH = mockSudo;
    process.env.MONOLITH_SYSTEM_HELPER_PATH = 'deploy/monolith-system-helper';
    assert.equal(getPowerHelperStatus('deploy/monolith-system-helper', sudoersFile).systemPowerReady, false);
    assert.throws(() => assertHelperBinaryReady('deploy/monolith-system-helper', 'reboot host', sudoersFile), /must be absolute/i);
    await assert.rejects(() => noSudoSvc.rebootHost(), /must be absolute/i);

    // 3. Missing or empty helper rejected consistently
    const nonexistentHelper = path.join(tmpDir, 'nonexistent-helper');
    assert.equal(getPowerHelperStatus(nonexistentHelper, sudoersFile).helperInstalled, false);
    assert.throws(() => assertHelperBinaryReady(nonexistentHelper, 'reboot host', sudoersFile), /unavailable/i);

    const emptyHelper = path.join(tmpDir, 'empty-helper');
    fs.writeFileSync(emptyHelper, '', 'utf8');
    assert.equal(getPowerHelperStatus(emptyHelper, sudoersFile).helperSizeOk, false);
    assert.throws(() => assertHelperBinaryReady(emptyHelper, 'reboot host', sudoersFile), /incomplete|empty/i);

    // 4. Reject sudoers file containing forbidden NOPASSWD: ALL
    process.env.MONOLITH_SYSTEM_HELPER_PATH = mockHelper;
    const unsafeSudoers = path.join(tmpDir, 'unsafe-sudoers');
    fs.writeFileSync(unsafeSudoers, 'monolith ALL=(root) NOPASSWD: ALL\n', 'utf8');
    const unsafeStatus = getPowerHelperStatus(mockHelper, unsafeSudoers);
    assert.equal(unsafeStatus.sudoConfigured, false);
    assert.equal(unsafeStatus.systemPowerReady, false);
    assert.throws(() => assertHelperBinaryReady(mockHelper, 'reboot host', unsafeSudoers), /NOPASSWD: ALL/i);

    // 5. Reject when sudo -n -l denies permission or reveals NOPASSWD: ALL
    fs.writeFileSync(sudoListDenyFlag, '1');
    const denyStatus = getPowerHelperStatus(mockHelper, sudoersFile);
    assert.equal(denyStatus.sudoConfigured, false);
    assert.equal(denyStatus.systemPowerReady, false);
    assert.throws(() => assertHelperBinaryReady(mockHelper, 'reboot host', sudoersFile), /password is required|sudo -n -l/i);
    fs.unlinkSync(sudoListDenyFlag);

    fs.writeFileSync(sudoListAllFlag, '1');
    const allProbeStatus = getPowerHelperStatus(mockHelper, sudoersFile);
    assert.equal(allProbeStatus.sudoConfigured, false);
    assert.equal(allProbeStatus.systemPowerReady, false);
    assert.throws(() => assertHelperBinaryReady(mockHelper, 'reboot host', sudoersFile), /NOPASSWD: ALL/i);
    fs.unlinkSync(sudoListAllFlag);

    // 6. Real-world Debian non-root scenario: 0750 root:root helper inside 0750 root:root sudoers.d
    //    Direct fs.accessSync(X_OK) fails with EACCES under uid 65534, while sudo -n -l succeeds!
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const restrictedHelper = path.join(tmpDir, 'root-0750-helper');
      fs.copyFileSync(sysHelperSrc, restrictedHelper);
      fs.chownSync(restrictedHelper, 0, 0);
      fs.chmodSync(restrictedHelper, 0o750);

      const restrictedSudoersDir = path.join(tmpDir, 'restricted-sudoers-d');
      fs.mkdirSync(restrictedSudoersDir, { recursive: true });
      fs.chownSync(restrictedSudoersDir, 0, 0);
      fs.chmodSync(restrictedSudoersDir, 0o750);
      const restrictedSudoersFile = path.join(restrictedSudoersDir, 'monolith-storage');
      fs.writeFileSync(restrictedSudoersFile, 'monolith ALL=(root) NOPASSWD: /usr/local/sbin/monolith-system-helper\n', 'utf8');
      fs.chownSync(restrictedSudoersFile, 0, 0);
      fs.chmodSync(restrictedSudoersFile, 0o440);

      const probeScript = path.join(tmpDir, 'probe-uid65534.ts');
      fs.writeFileSync(
        probeScript,
        `import assert from 'node:assert/strict';
import fs from 'node:fs';
import { assertHelperBinaryReady, getPowerHelperStatus } from ${JSON.stringify(path.resolve(process.cwd(), 'server', 'systemPowerService.ts'))};

assert.throws(() => fs.accessSync(${JSON.stringify(restrictedHelper)}, fs.constants.X_OK));
const status = getPowerHelperStatus(${JSON.stringify(restrictedHelper)}, ${JSON.stringify(restrictedSudoersFile)});
assert.equal(status.helperInstalled, true);
assert.equal(status.helperSizeOk, true);
assert.equal(status.helperExecutable, true);
assert.equal(status.sudoConfigured, true);
assert.equal(status.systemPowerReady, true);
const sudoBin = assertHelperBinaryReady(${JSON.stringify(restrictedHelper)}, 'reboot host', ${JSON.stringify(restrictedSudoersFile)});
assert.equal(sudoBin, ${JSON.stringify(mockSudo)});
`,
        'utf8'
      );
      const tsxBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'tsx');
      const nonRootProbe = spawnSync(tsxBin, [probeScript], {
        uid: 65534,
        gid: 65534,
        encoding: 'utf8',
        env: {
          ...process.env,
          MONOLITH_SUDO_PATH: mockSudo,
          MONOLITH_SYSTEM_HELPER_PATH: restrictedHelper,
          MONOLITH_SUDOERS_PATH: restrictedSudoersFile,
        },
      });
      assert.equal(nonRootProbe.status, 0, nonRootProbe.stderr || nonRootProbe.stdout);
    }

    // 7. Valid mock sudo + absolute helper executes strictly through sudo -n
    const readyStatus = getPowerHelperStatus(mockHelper, sudoersFile);
    assert.equal(readyStatus.sudoAvailable, true);
    assert.equal(readyStatus.sudoConfigured, true);
    assert.equal(readyStatus.systemPowerReady, true);
    assert.equal(assertHelperBinaryReady(mockHelper, 'reboot host', sudoersFile), mockSudo);

    const readySvc = new SystemPowerService();
    await readySvc.rebootHost();
    await readySvc.shutdownHost('nasuser', 'RightPass!1');

    const recordedSudoCalls = fs.readFileSync(sudoLog, 'utf8').trim().split('\n');
    assert.deepEqual(recordedSudoCalls, [
      `${mockHelper} reboot`,
      `${mockHelper} shutdown nasuser`,
    ]);
    const recordedPowerOps = fs.readFileSync(powerLog, 'utf8').trim().split('\n');
    assert.deepEqual(recordedPowerOps, ['reboot', 'poweroff']);
  } finally {
    if (prevSudoEnv === undefined) delete process.env.MONOLITH_SUDO_PATH;
    else process.env.MONOLITH_SUDO_PATH = prevSudoEnv;
    if (prevHelperEnv === undefined) delete process.env.MONOLITH_SYSTEM_HELPER_PATH;
    else process.env.MONOLITH_SYSTEM_HELPER_PATH = prevHelperEnv;
    if (prevSudoersEnv === undefined) delete process.env.MONOLITH_SUDOERS_PATH;
    else process.env.MONOLITH_SUDOERS_PATH = prevSudoersEnv;
    if (prevDryRun === undefined) delete process.env.MONOLITH_POWER_DRY_RUN;
    else process.env.MONOLITH_POWER_DRY_RUN = prevDryRun;
    if (prevDryLog === undefined) delete process.env.MONOLITH_POWER_DRY_RUN_LOG;
    else process.env.MONOLITH_POWER_DRY_RUN_LOG = prevDryLog;
    if (prevPasswdDb === undefined) delete process.env.MONOLITH_TEST_PASSWD_DB;
    else process.env.MONOLITH_TEST_PASSWD_DB = prevPasswdDb;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/system/update with MONOLITH_UPDATE_APPLY=1 & MONOLITH_UPDATE_STRICT_REBOOT=1 triggers dry-run host reboot at 100%', async () => {
  const { buildEncryptedMonasPackage } = await import('./updates/index.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-strict-reboot-'));
  const prevApply = process.env.MONOLITH_UPDATE_APPLY;
  const prevStrict = process.env.MONOLITH_UPDATE_STRICT_REBOOT;
  const prevSkipBuild = process.env.MONOLITH_UPDATE_SKIP_BUILD;
  const prevStatus = process.env.MONOLITH_UPDATE_STATUS_FILE;
  const prevVersionFile = process.env.MONOLITH_VERSION_FILE;
  const prevSudoPath = process.env.MONOLITH_SUDO_PATH;
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  const origCwd = process.cwd();

  const paths = makeTempPaths(tmpDir);
  const versionFile = path.join(tmpDir, 'opt-VERSION');
  const statusFile = path.join(tmpDir, 'update-status.json');
  const fakeHomeRoot = path.join(tmpDir, 'linux-home');
  const mockBackend = path.join(tmpDir, 'backend');
  const fixtureRepo = path.join(tmpDir, 'repo-120');
  fs.mkdirSync(fakeHomeRoot, { recursive: true });
  fs.mkdirSync(mockBackend, { recursive: true });
  fs.writeFileSync(versionFile, '1.1.9\n', 'utf8');

  fs.mkdirSync(path.join(fixtureRepo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(fixtureRepo, 'server'), { recursive: true });
  fs.mkdirSync(path.join(fixtureRepo, 'public'), { recursive: true });
  fs.mkdirSync(path.join(fixtureRepo, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRepo, 'VERSION'), '1.2.0\n');
  fs.writeFileSync(path.join(fixtureRepo, 'package.json'), JSON.stringify({ name: 'monolith-nas', version: '1.2.0' }));
  fs.writeFileSync(path.join(fixtureRepo, 'server.ts'), '// 1.2.0\n');
  fs.writeFileSync(path.join(fixtureRepo, 'install.sh'), '#!/usr/bin/env bash\n');
  fs.writeFileSync(path.join(fixtureRepo, 'index.html'), '<title>MONOLITH NAS</title>\n');
  fs.writeFileSync(path.join(fixtureRepo, 'tsconfig.json'), '{}');
  fs.writeFileSync(path.join(fixtureRepo, 'vite.config.ts'), 'export default {};\n');
  fs.writeFileSync(path.join(fixtureRepo, 'metadata.json'), '{}');
  fs.writeFileSync(path.join(fixtureRepo, '.env.example'), '');
  fs.writeFileSync(path.join(fixtureRepo, 'src', 'App.tsx'), 'export default function App() { return null; }\n');
  fs.writeFileSync(path.join(fixtureRepo, 'server', 'config.ts'), "export const MONOLITH_VERSION = '1.2.0';\n");
  fs.writeFileSync(path.join(fixtureRepo, 'scripts', 'build-monas.ts'), '// packager\n');
  fs.cpSync(path.resolve(origCwd, 'deploy'), path.join(fixtureRepo, 'deploy'), { recursive: true });

  const mockSudo = path.join(tmpDir, 'mock-sudo');
  fs.writeFileSync(
    mockSudo,
    `#!/usr/bin/env bash
set -euo pipefail
[[ "\${1:-}" == "-n" ]] || exit 99
shift
if [[ "\${1:-}" == "-l" ]]; then
  shift
  printf '%s\\n' "\${1:-}"
  exit 0
fi
exit 0
`,
    'utf8'
  );
  fs.chmodSync(mockSudo, 0o755);

  process.env.MONOLITH_UPDATE_APPLY = '1';
  process.env.MONOLITH_UPDATE_STRICT_REBOOT = '1';
  process.env.MONOLITH_UPDATE_SKIP_BUILD = '1';
  process.env.MONOLITH_UPDATE_STATUS_FILE = statusFile;
  process.env.MONOLITH_VERSION_FILE = versionFile;
  process.env.MONOLITH_SUDO_PATH = mockSudo;
  process.env.MONOLITH_SYSTEM_HOME_ROOT = fakeHomeRoot;

  let rebootCalls = 0;
  const powerService = new SystemPowerService({
    executeReboot: async () => {
      rebootCalls += 1;
    },
    executeShutdown: async () => {},
  });

  const db = new MonolithDB(paths);
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));
  const adminRouters = createAdminAndSystemRouters({ db, paths, powerService });
  app.use('/api/system', adminRouters.systemRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const built = await buildEncryptedMonasPackage(fixtureRepo, { targetVersion: '1.2.0' });
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({
        username: 'admin',
        displayName: 'Master Admin',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
        systemName: 'MONOLITH',
      }),
    });
    assert.equal(setupRes.status, 201);
    const cookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];
    const setupJson = (await setupRes.json()) as { csrfToken: string };

    process.chdir(mockBackend);
    const fd = new FormData();
    fd.append('password', 'StrongPassword123!');
    fd.append('installer', new Blob([new Uint8Array(built.buffer)], { type: 'application/octet-stream' }), 'Monolith-v1.2.0.monas');
    const updRes = await fetch(`${baseUrl}/api/system/update`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': setupJson.csrfToken, 'X-Requested-With': 'MONOLITH' },
      body: fd,
    });
    process.chdir(origCwd);

    assert.equal(updRes.status, 200);
    const updJson = (await updRes.json()) as { ok: boolean; applied: boolean; restarting: boolean; progress: number; version: string };
    assert.equal(updJson.ok, true);
    assert.equal(updJson.applied, true);
    assert.equal(updJson.restarting, true);
    assert.equal(updJson.progress, 100);
    assert.equal(updJson.version, '1.2.0');

    await new Promise((r) => setTimeout(r, 750));
    assert.equal(rebootCalls, 1);
  } finally {
    process.chdir(origCwd);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.db.close();
    if (prevApply === undefined) delete process.env.MONOLITH_UPDATE_APPLY;
    else process.env.MONOLITH_UPDATE_APPLY = prevApply;
    if (prevStrict === undefined) delete process.env.MONOLITH_UPDATE_STRICT_REBOOT;
    else process.env.MONOLITH_UPDATE_STRICT_REBOOT = prevStrict;
    if (prevSkipBuild === undefined) delete process.env.MONOLITH_UPDATE_SKIP_BUILD;
    else process.env.MONOLITH_UPDATE_SKIP_BUILD = prevSkipBuild;
    if (prevStatus === undefined) delete process.env.MONOLITH_UPDATE_STATUS_FILE;
    else process.env.MONOLITH_UPDATE_STATUS_FILE = prevStatus;
    if (prevVersionFile === undefined) delete process.env.MONOLITH_VERSION_FILE;
    else process.env.MONOLITH_VERSION_FILE = prevVersionFile;
    if (prevSudoPath === undefined) delete process.env.MONOLITH_SUDO_PATH;
    else process.env.MONOLITH_SUDO_PATH = prevSudoPath;
    if (prevHomeRoot === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('deploy/monolith-update-helper enforces allowlisted commands, rejects unsafe helper files, and syncs helpers & sudoers safely', () => {
  const updHelperPath = path.resolve(process.cwd(), 'deploy', 'monolith-update-helper');
  assert.ok(fs.existsSync(updHelperPath));
  execFileSync('bash', ['-n', updHelperPath]);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-updhelper-'));
  try {
    const testRootfs = path.join(tmpRoot, 'rootfs');
    const stagedDeploy = path.join(tmpRoot, 'staged-deploy');
    fs.mkdirSync(stagedDeploy, { recursive: true });
    fs.mkdirSync(path.join(testRootfs, 'opt', 'monolith-nas', 'backend', 'deploy'), { recursive: true });
    fs.mkdirSync(path.join(testRootfs, 'srv', 'monolith-storage'), { recursive: true });
    fs.cpSync(path.resolve(process.cwd(), 'deploy'), stagedDeploy, { recursive: true });
    fs.cpSync(path.resolve(process.cwd(), 'deploy'), path.join(testRootfs, 'opt', 'monolith-nas', 'backend', 'deploy'), {
      recursive: true,
    });
    fs.chmodSync(tmpRoot, 0o777);
    execFileSync('chmod', ['-R', 'a+rwX', testRootfs]);

    const spawnUid = typeof process.getuid === 'function' && process.getuid() === 0 ? 65534 : undefined;
    const baseEnv = {
      ...process.env,
      MONOLITH_UPDATE_DRY_RUN: '1',
      MONOLITH_TEST_ROOTFS: testRootfs,
      MONOLITH_APP_DIR: path.join(testRootfs, 'opt', 'monolith-nas'),
      MONOLITH_STORAGE_ROOT: path.join(testRootfs, 'srv', 'monolith-storage'),
    };
    const spawnOpts =
      spawnUid !== undefined
        ? { env: baseEnv, encoding: 'utf8' as const, uid: spawnUid }
        : { env: baseEnv, encoding: 'utf8' as const };

    // Unknown/arbitrary commands strictly rejected
    const badCmd = spawnSync('bash', [updHelperPath, 'run-script', '/tmp/evil.sh'], spawnOpts);
    assert.notEqual(badCmd.status, 0);

    // Install helpers from staged deploy directory
    const instRes = spawnSync('bash', [updHelperPath, 'install-helpers', stagedDeploy], spawnOpts);
    assert.equal(instRes.status, 0, instRes.stderr || instRes.stdout);

    // Sync sudoers & check
    const sudoersRes = spawnSync('bash', [updHelperPath, 'sync-sudoers'], spawnOpts);
    assert.equal(sudoersRes.status, 0, sudoersRes.stderr || sudoersRes.stdout);

    const systemdRes = spawnSync('bash', [updHelperPath, 'update-systemd-unit'], spawnOpts);
    assert.equal(systemdRes.status, 0, systemdRes.stderr || systemdRes.stdout);

    const restartRes = spawnSync('bash', [updHelperPath, 'restart-service'], spawnOpts);
    assert.equal(restartRes.status, 0, restartRes.stderr || restartRes.stdout);

    const checkRes = spawnSync('bash', [updHelperPath, 'check'], spawnOpts);
    assert.equal(checkRes.status, 0, checkRes.stderr || checkRes.stdout);
    assert.match(checkRes.stdout, /MONOLITH_UPDATE_HELPER_OK/);

    // Traversal staged path rejected
    const traversalRes = spawnSync('bash', [updHelperPath, 'install-helpers', '/tmp/../etc'], spawnOpts);
    assert.notEqual(traversalRes.status, 0);

    // Symlink or non-bash helper in staged dir rejected
    const evilStaged = path.join(tmpRoot, 'evil-staged');
    fs.mkdirSync(evilStaged, { recursive: true });
    fs.writeFileSync(path.join(evilStaged, 'monolith-system-helper'), 'not-a-bash-header-' + 'x'.repeat(250));
    const badHelperRes = spawnSync('bash', [updHelperPath, 'install-system-helper', evilStaged], spawnOpts);
    assert.notEqual(badHelperRes.status, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


