import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MONOLITH_VERSION, type MonolithPaths } from './config.ts';
import { MonolithDB } from './db.ts';
import { createAdminAndSystemRouters } from './routes/admin.ts';
import { createAuthRouter } from './routes/auth.ts';
import { createFilesRouter } from './routes/files.ts';
import { buildSelfExtractingInstaller } from './installerBuilder.ts';
import { applyExtractedUpdate, parseAndVerifyInstallerScript } from './systemUpdater.ts';
import {
  assertValidModes,
  createDefaultCommandRunner,
  detectStorageCapabilities,
  parseFstabContent,
  renderFstabEntryLine,
  scanStorageInventory,
  StorageManagerService,
  validateVolumeLabelForFs,
  type LsblkRawNode,
  type StorageCapabilities,
  type StorageCommandRunner,
} from './storageManagerService.ts';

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

function makeCapabilities(overrides: Partial<StorageCapabilities> = {}): StorageCapabilities {
  return {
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
    filesystems: [
      { id: 'ext4', label: 'EXT4', mkfsTool: 'mkfs.ext4', labelTool: 'e2label', supported: true, canRenameLabel: true, supportsUnixPermissions: true, maxLabelLength: 16, packageHint: 'e2fsprogs' },
      { id: 'btrfs', label: 'BTRFS', mkfsTool: 'mkfs.btrfs', labelTool: 'btrfs', supported: true, canRenameLabel: true, supportsUnixPermissions: true, maxLabelLength: 128, packageHint: 'btrfs-progs' },
      { id: 'xfs', label: 'XFS', mkfsTool: 'mkfs.xfs', labelTool: 'xfs_admin', supported: false, canRenameLabel: false, supportsUnixPermissions: true, maxLabelLength: 12, packageHint: 'xfsprogs' },
      { id: 'vfat', label: 'FAT32', mkfsTool: 'mkfs.vfat', labelTool: 'fatlabel', supported: true, canRenameLabel: true, supportsUnixPermissions: false, maxLabelLength: 11, packageHint: 'dosfstools' },
      { id: 'exfat', label: 'exFAT', mkfsTool: 'mkfs.exfat', labelTool: 'exfatlabel', supported: true, canRenameLabel: true, supportsUnixPermissions: false, maxLabelLength: 15, packageHint: 'exfatprogs' },
      { id: 'ntfs', label: 'NTFS', mkfsTool: 'mkfs.ntfs', labelTool: 'ntfslabel', supported: true, canRenameLabel: true, supportsUnixPermissions: false, maxLabelLength: 32, packageHint: 'ntfs-3g' },
    ],
    ...overrides,
  };
}

test('detects HDD, SSD, NVMe, USB Flash, USB HDD, unpartitioned disk, and enforces non-name-based system disk protection', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-sm-unit-'));
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  process.env.MONOLITH_SYSTEM_HOME_ROOT = path.join(tmpRoot, 'linux-home');
  fs.mkdirSync(process.env.MONOLITH_SYSTEM_HOME_ROOT, { recursive: true });

  try {
    const paths = makeTempPaths(tmpRoot);
    const helperCalls: string[][] = [];

    // Deliberately put Debian root OS + EFI + SWAP on /dev/sdb (NOT /dev/sda!)
    // and make /dev/sda a free unused external USB HDD to prove protection is mount-based, NOT device-name-based.
    let lsblkNodes: LsblkRawNode[] = [
      {
        name: '/dev/sdb',
        kname: 'sdb',
        path: '/dev/sdb',
        type: 'disk',
        size: 512 * 1024 ** 3,
        model: 'Samsung NVMe OS',
        tran: 'nvme',
        rm: false,
        rota: false,
        pttype: 'gpt',
        children: [
          {
            name: '/dev/sdb1',
            kname: 'sdb1',
            path: '/dev/sdb1',
            type: 'part',
            partn: 1,
            size: 512 * 1024 ** 2,
            fstype: 'vfat',
            uuid: 'EFI-1111',
            mountpoint: '/boot/efi',
            mountpoints: ['/boot/efi'],
          },
          {
            name: '/dev/sdb2',
            kname: 'sdb2',
            path: '/dev/sdb2',
            type: 'part',
            partn: 2,
            size: 480 * 1024 ** 3,
            fstype: 'ext4',
            uuid: 'ROOT-2222',
            mountpoint: '/',
            mountpoints: ['/'],
          },
          {
            name: '/dev/sdb3',
            kname: 'sdb3',
            path: '/dev/sdb3',
            type: 'part',
            partn: 3,
            size: 8 * 1024 ** 3,
            fstype: 'swap',
            uuid: 'SWAP-3333',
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
        size: 2000 * 1024 ** 3,
        model: 'WD Elements USB HDD',
        serial: 'WD998877',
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
            partn: 1,
            size: 1000 * 1024 ** 3,
            fstype: null,
            label: null,
            uuid: null,
            mountpoint: null,
            mountpoints: [],
          },
        ],
      },
      {
        name: '/dev/sdc',
        kname: 'sdc',
        path: '/dev/sdc',
        type: 'disk',
        size: 64 * 1024 ** 3,
        model: 'SanDisk Ultra Flash',
        tran: 'usb',
        rm: true,
        rota: true,
        pttype: '',
        children: [],
      },
      {
        name: '/dev/sdd',
        kname: 'sdd',
        path: '/dev/sdd',
        type: 'disk',
        size: 1000 * 1024 ** 3,
        model: 'Crucial MX500',
        tran: 'sata',
        rm: false,
        rota: false,
        pttype: 'gpt',
        children: [],
      },
      {
        name: '/dev/sde',
        kname: 'sde',
        path: '/dev/sde',
        type: 'disk',
        size: 4000 * 1024 ** 3,
        model: 'Seagate IronWolf',
        tran: 'sata',
        rm: false,
        rota: true,
        pttype: 'gpt',
        children: [],
      },
    ];

    let fstabEntries = parseFstabContent('');

    const runner: StorageCommandRunner = {
      getCapabilities: () => makeCapabilities(),
      readLsblk: () => lsblkNodes,
      readMounts: () => [
        { device: '/dev/sdb1', mountPoint: '/boot/efi', fsType: 'vfat', options: ['rw'] },
        { device: '/dev/sdb2', mountPoint: '/', fsType: 'ext4', options: ['rw'] },
      ],
      readSwaps: () => ['/dev/sdb3'],
      readFstab: () => fstabEntries,
      statFs: () => ({ totalBytes: 1000 * 1024 ** 3, usedBytes: 10 * 1024 ** 3, freeBytes: 990 * 1024 ** 3 }),
      runHelper: async (args: string[]) => {
        helperCalls.push(args);
        const [cmd, ...rest] = args;
        if (cmd === 'gpt-init') {
          const disk = lsblkNodes.find((d) => d.path === rest[0])!;
          disk.pttype = 'gpt';
          disk.children = [];
        } else if (cmd === 'part-create') {
          const disk = lsblkNodes.find((d) => d.path === rest[0])!;
          const num = (disk.children?.length || 0) + 1;
          disk.children = disk.children || [];
          disk.children.push({
            name: `${disk.path}${num}`,
            kname: `${disk.kname}${num}`,
            path: `${disk.path}${num}`,
            type: 'part',
            partn: num,
            size: 10 * 1024 ** 3,
            fstype: null,
            mountpoint: null,
            mountpoints: [],
          });
        } else if (cmd === 'format') {
          const [partPath, fsType, label] = rest;
          for (const d of lsblkNodes) {
            const p = d.children?.find((c) => c.path === partPath);
            if (p) {
              p.fstype = fsType;
              p.label = label || '';
              p.uuid = 'UUID-NEW-1234';
            }
          }
        } else if (cmd === 'mount') {
          const [partPath, folder, , accessMode] = rest;
          for (const d of lsblkNodes) {
            const p = d.children?.find((c) => c.path === partPath);
            if (p) {
              const mp = `/mnt/monolith/${folder}`;
              p.mountpoint = mp;
              p.mountpoints = [mp];
              p.ro = accessMode === 'ro';
            }
          }
          return { stdout: `/mnt/monolith/${folder}\n`, stderr: '' };
        } else if (cmd === 'unmount') {
          const [partPath] = rest;
          for (const d of lsblkNodes) {
            const p = d.children?.find((c) => c.path === partPath);
            if (p) {
              p.mountpoint = null;
              p.mountpoints = [];
            }
          }
        } else if (cmd === 'set-label') {
          const [partPath, , label] = rest;
          for (const d of lsblkNodes) {
            const p = d.children?.find((c) => c.path === partPath);
            if (p) p.label = label;
          }
        } else if (cmd === 'fstab-set') {
          const [uuid, mp, fsType, mode] = rest;
          fstabEntries = parseFstabContent(renderFstabEntryLine({ uuid, mountPoint: mp, fsType, accessMode: mode === 'ro' ? 'ro' : 'rw' }));
        } else if (cmd === 'fstab-remove') {
          fstabEntries = [];
        } else if (cmd === 'part-delete') {
          const [partPath] = rest;
          for (const d of lsblkNodes) {
            d.children = (d.children || []).filter((c) => c.path !== partPath);
          }
        } else if (cmd === 'eject') {
          lsblkNodes = lsblkNodes.filter((d) => d.path !== rest[0]);
        }
        return { stdout: '', stderr: '' };
      },
    };

    const inv = scanStorageInventory(paths, runner);
    const byName = new Map(inv.disks.map((d) => [d.name, d]));

    assert.equal(byName.get('sdb')?.isSystemDisk, true);
    assert.equal(byName.get('sdb')?.deviceType, 'nvme');
    assert.ok(byName.get('sdb')?.systemReasons.some((r) => r.includes('/')));
    assert.ok(byName.get('sdb')?.systemReasons.some((r) => r.includes('EFI')));
    assert.ok(byName.get('sdb')?.systemReasons.some((r) => r.includes('swap')));

    assert.equal(byName.get('sda')?.isSystemDisk, false);
    assert.equal(byName.get('sda')?.deviceType, 'usb_hdd');
    assert.equal(byName.get('sda')?.partitions[0].fsType, 'Unformatted');

    assert.equal(byName.get('sdc')?.deviceType, 'usb_flash');
    assert.equal(byName.get('sdc')?.isUnpartitioned, true);
    assert.equal(byName.get('sdd')?.deviceType, 'ssd');
    assert.equal(byName.get('sde')?.deviceType, 'hdd');

    const svc = new StorageManagerService(paths, runner);

    // Every destructive action on /dev/sdb MUST be blocked with statusCode 403
    await assert.rejects(() => svc.initializeGpt('sdb'), (err: Error & { statusCode?: number }) => err.statusCode === 403);
    await assert.rejects(() => svc.createPartitions({ diskName: 'sdb', mode: 'full', fsType: 'ext4' }), (err: Error & { statusCode?: number }) => err.statusCode === 403);
    await assert.rejects(() => svc.formatPartition({ partName: 'sdb2', fsType: 'ext4' }), (err: Error & { statusCode?: number }) => err.statusCode === 403);
    await assert.rejects(() => svc.deletePartition('sdb2'), (err: Error & { statusCode?: number }) => err.statusCode === 403);
    await assert.rejects(() => svc.unmountPartition('sdb2'), (err: Error & { statusCode?: number }) => err.statusCode === 403);

    // Formatting using missing XFS binary must report the exact package hint cleanly
    await assert.rejects(
      () => svc.formatPartition({ partName: 'sda1', fsType: 'xfs' }),
      /xfsprogs/
    );

    // Reject 0777 mode and invalid labels
    assert.throws(() => assertValidModes('0777', '0644'), /0777/);
    assert.throws(() => validateVolumeLabelForFs('TOO_LONG_FAT_LABEL', 'vfat'), /11 characters/);

    // Format sda1 -> mount -> rename label -> enable UUID auto-mount -> permissions -> unmount -> delete
    await svc.formatPartition({ partName: 'sda1', fsType: 'ext4', label: 'MEDIA', mountAfter: true, mountFolder: 'media', accessMode: 'rw' });
    let afterMount = svc.getInventory().disks.find((d) => d.name === 'sda')!.partitions[0];
    assert.equal(afterMount.mounted, true);
    assert.equal(afterMount.label, 'MEDIA');

    await svc.setPartitionLabel('sda1', 'BACKUP');
    await svc.setAutoMount({ partName: 'sda1', enabled: true, accessMode: 'rw' });
    afterMount = svc.getInventory().disks.find((d) => d.name === 'sda')!.partitions[0];
    assert.equal(afterMount.label, 'BACKUP');
    assert.equal(afterMount.autoMount, true);

    await svc.setPartitionPermissions({ partName: 'sda1', accessMode: 'ro', ownerUser: 'monolith', dirMode: '0750', fileMode: '0640' });
    assert.ok(helperCalls.some((c) => c[0] === 'remount-perms' && c[2] === 'ro' && c[4] === '0750' && c[5] === '0640'));

    await svc.unmountPartition('sda1');
    await svc.setAutoMount({ partName: 'sda1', enabled: false });
    await svc.deletePartition('sda1');

    // Create 2 split partitions on unpartitioned USB flash sdc
    await svc.createPartitions({
      diskName: 'sdc',
      mode: 'split',
      initGptIfNeeded: true,
      partitions: [
        { percent: 50, fsType: 'exfat', label: 'SHARE' },
        { percent: 50, fsType: 'ext4', label: 'VAULT' },
      ],
    });
    const sdcAfter = svc.getInventory().disks.find((d) => d.name === 'sdc')!;
    assert.equal(sdcAfter.partitions.length, 2);
    assert.equal(sdcAfter.partitions[0].rawFsType, 'exfat');
    assert.equal(sdcAfter.partitions[1].rawFsType, 'ext4');

    // Safe eject USB sdc
    await svc.ejectDisk('sdc');
    assert.equal(svc.getInventory().disks.some((d) => d.name === 'sdc'), false);
  } finally {
    if (prevHomeRoot === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('storage API routes enforce Master Admin RBAC, confirmation guards, and integrate seamlessly with File Manager & RO/disconnect errors', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-sm-api-'));
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  const prevMountsFile = process.env.MONOLITH_DISK_MOUNTS_FILE;
  process.env.MONOLITH_SYSTEM_HOME_ROOT = path.join(tmpRoot, 'linux-home');
  fs.mkdirSync(process.env.MONOLITH_SYSTEM_HOME_ROOT, { recursive: true });

  const extMountRw = path.join(tmpRoot, 'mnt', 'usb-rw');
  const extMountRo = path.join(tmpRoot, 'mnt', 'usb-ro');
  fs.mkdirSync(extMountRw, { recursive: true });
  fs.mkdirSync(extMountRo, { recursive: true });
  fs.writeFileSync(path.join(extMountRo, 'readonly-note.txt'), 'sealed content');

  const mountsFile = path.join(tmpRoot, 'proc-mounts');
  fs.writeFileSync(
    mountsFile,
    `/dev/sda1 ${extMountRw} ext4 rw,relatime 0 0\n/dev/sdb1 ${extMountRo} vfat ro,relatime 0 0\n`,
    'utf8'
  );
  process.env.MONOLITH_DISK_MOUNTS_FILE = mountsFile;

  const paths = makeTempPaths(tmpRoot);
  const db = new MonolithDB(paths);

  const runner: StorageCommandRunner = {
    getCapabilities: () => makeCapabilities(),
    readLsblk: () => [
      {
        name: '/dev/nvme0n1',
        kname: 'nvme0n1',
        path: '/dev/nvme0n1',
        type: 'disk',
        size: 512 * 1024 ** 3,
        model: 'System NVMe',
        tran: 'nvme',
        rota: false,
        pttype: 'gpt',
        children: [{ name: '/dev/nvme0n1p1', kname: 'nvme0n1p1', path: '/dev/nvme0n1p1', type: 'part', size: 500 * 1024 ** 3, fstype: 'ext4', mountpoint: '/', mountpoints: ['/'] }],
      },
      {
        name: '/dev/sda',
        kname: 'sda',
        path: '/dev/sda',
        type: 'disk',
        size: 128 * 1024 ** 3,
        model: 'External USB Drive',
        tran: 'usb',
        rm: true,
        rota: false,
        pttype: 'gpt',
        children: [{ name: '/dev/sda1', kname: 'sda1', path: '/dev/sda1', type: 'part', size: 128 * 1024 ** 3, fstype: 'ext4', label: 'USB_RW', uuid: 'USB-UUID-1', mountpoint: extMountRw, mountpoints: [extMountRw] }],
      },
    ],
    readMounts: () => [{ device: '/dev/nvme0n1p1', mountPoint: '/', fsType: 'ext4', options: ['rw'] }],
    readSwaps: () => [],
    readFstab: () => [],
    runHelper: async (args) => {
      if (args[0] === 'unmount') {
        throw new Error('Cannot unmount /dev/sda1 because a file or process is still using it.');
      }
      return { stdout: '', stderr: '' };
    },
  };

  const storageManager = new StorageManagerService(paths, runner);
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));
  const adminRouters = createAdminAndSystemRouters({ db, paths, storageManager });
  app.use('/api/users', adminRouters.usersRouter);
  app.use('/api/storage', adminRouters.storageRouter);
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
    const setupJson = (await setupRes.json()) as { csrfToken: string };
    const adminHeaders = {
      Cookie: adminCookie,
      'X-CSRF-Token': setupJson.csrfToken,
      'X-Requested-With': 'MONOLITH',
      'Content-Type': 'application/json',
    };

    // Create standard user and verify 403 on storage endpoints
    const stdCreate = await fetch(`${baseUrl}/api/users/create`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ username: 'viewer', displayName: 'Viewer', password: 'StrongPassword123!', role: 'standard' }),
    });
    assert.equal(stdCreate.status, 201);
    const stdLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({ username: 'viewer', password: 'StrongPassword123!' }),
    });
    const stdCookie = (stdLogin.headers.get('set-cookie') || '').split(';')[0];
    const stdStorageRes = await fetch(`${baseUrl}/api/storage/devices`, { headers: { Cookie: stdCookie } });
    assert.equal(stdStorageRes.status, 403);

    // Admin fetches devices
    const devRes = await fetch(`${baseUrl}/api/storage/devices`, { headers: { Cookie: adminCookie } });
    assert.equal(devRes.status, 200);
    const devJson = (await devRes.json()) as { disks: Array<{ name: string; isSystemDisk: boolean }> };
    assert.equal(devJson.disks.some((d) => d.name === 'nvme0n1' && d.isSystemDisk), true);

    // Format without confirm:true is rejected with 400
    const noConfirmRes = await fetch(`${baseUrl}/api/storage/partitions/sda1/format`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ fsType: 'ext4' }),
    });
    assert.equal(noConfirmRes.status, 400);

    // System disk action rejected with 403
    const sysBlockRes = await fetch(`${baseUrl}/api/storage/devices/nvme0n1/partition-table`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(sysBlockRes.status, 403);

    // Busy unmount returns 409 Conflict cleanly
    const busyRes = await fetch(`${baseUrl}/api/storage/partitions/sda1/unmount`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(busyRes.status, 409);

    // Seamless File Manager integration: RW & RO external mounts appear in /api/files/disks
    const disksRes = await fetch(`${baseUrl}/api/files/disks`, { headers: { Cookie: adminCookie } });
    assert.equal(disksRes.status, 200);
    const disksJson = (await disksRes.json()) as { disks: Array<{ id: string; mountPoint: string; readOnly: boolean }> };
    const rwDisk = disksJson.disks.find((d) => d.mountPoint === extMountRw);
    const roDisk = disksJson.disks.find((d) => d.mountPoint === extMountRo);
    assert.ok(rwDisk);
    assert.ok(roDisk);
    assert.equal(rwDisk.readOnly, false);
    assert.equal(roDisk.readOnly, true);

    // Create folder + write/upload file + download + delete on RW external drive
    const mkdirRes = await fetch(`${baseUrl}/api/files/folder`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ scope: 'disk', diskId: rwDisk.id, parentPath: '', name: 'Backups' }),
    });
    assert.equal(mkdirRes.status, 201);

    const fd = new FormData();
    fd.append('files', new Blob(['hello-nas-114'], { type: 'text/plain' }), 'hello.txt');
    const upRes = await fetch(
      `${baseUrl}/api/files/upload?scope=disk&diskId=${encodeURIComponent(rwDisk.id)}&path=${encodeURIComponent('Backups')}`,
      {
        method: 'POST',
        headers: { Cookie: adminCookie, 'X-CSRF-Token': setupJson.csrfToken, 'X-Requested-With': 'MONOLITH' },
        body: fd,
      }
    );
    assert.equal(upRes.status, 201);

    const dlRes = await fetch(
      `${baseUrl}/api/files/download?scope=disk&diskId=${encodeURIComponent(rwDisk.id)}&path=${encodeURIComponent('Backups/hello.txt')}`,
      { headers: { Cookie: adminCookie } }
    );
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), 'hello-nas-114');

    // RO drive rejects write cleanly with 503 (EROFS)
    const roMkdirRes = await fetch(`${baseUrl}/api/files/folder`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ scope: 'disk', diskId: roDisk.id, parentPath: '', name: 'ShouldFail' }),
    });
    assert.equal(roMkdirRes.status, 503);

    // Simulate sudden USB disconnect while user stays in File Manager -> returns graceful 404/400 without crashing server
    fs.rmSync(extMountRw, { recursive: true, force: true });
    const listAfterDisconnect = await fetch(
      `${baseUrl}/api/files/list?scope=disk&diskId=${encodeURIComponent(rwDisk.id)}&path=Backups`,
      { headers: { Cookie: adminCookie } }
    );
    assert.ok(listAfterDisconnect.status === 404 || listAfterDisconnect.status === 400);
    const dlAfterDisconnect = await fetch(
      `${baseUrl}/api/files/download?scope=disk&diskId=${encodeURIComponent(rwDisk.id)}&path=${encodeURIComponent('Backups/hello.txt')}`,
      { headers: { Cookie: adminCookie } }
    );
    assert.ok(dlAfterDisconnect.status === 404 || dlAfterDisconnect.status === 400);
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

test('self-extracting initial .sh installer packages cleanly and systemUpdater preserves database while repairing all 3 helpers via sudo -n', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-up-118-'));
  const prevSudoPath = process.env.MONOLITH_SUDO_PATH;
  try {
    const installerBuf = await buildSelfExtractingInstaller(process.cwd());
    const scriptPath = path.join(tmpRoot, `Monolith v${MONOLITH_VERSION}.sh`);
    fs.writeFileSync(scriptPath, installerBuf);

    const extractDir = path.join(tmpRoot, 'extracted');
    const verified = await parseAndVerifyInstallerScript(scriptPath, extractDir);
    assert.equal(verified.version, MONOLITH_VERSION);
    assert.equal(verified.version, '1.2.2');
    assert.ok(fs.existsSync(path.join(extractDir, 'deploy', 'monolith-storage-helper')));
    assert.ok(fs.existsSync(path.join(extractDir, 'deploy', 'monolith-system-helper')));
    assert.ok(fs.existsSync(path.join(extractDir, 'deploy', 'monolith-update-helper')));
    assert.ok(fs.existsSync(path.join(extractDir, 'deploy', 'monolith-backup-helper')));
    assert.ok(fs.existsSync(path.join(extractDir, 'deploy', 'monolith-docker-helper')));
    assert.ok(fs.existsSync(path.join(extractDir, 'deploy', 'sync-storage-privileges.sh')));
    assert.ok(fs.existsSync(path.join(extractDir, 'scripts', 'build-monas.ts')));

    // Simulate installed /opt/monolith-nas layout with existing database & missing helpers
    const testRootfs = path.join(tmpRoot, 'rootfs');
    const mockOptDir = path.join(testRootfs, 'opt', 'monolith-nas');
    const mockBackend = path.join(mockOptDir, 'backend');
    const mockDbFile = path.join(mockOptDir, 'database', 'monolith.db');
    const mockLogsDir = path.join(mockOptDir, 'logs');
    fs.mkdirSync(mockBackend, { recursive: true });
    fs.mkdirSync(path.dirname(mockDbFile), { recursive: true });
    fs.mkdirSync(mockLogsDir, { recursive: true });
    fs.mkdirSync(path.join(testRootfs, 'srv', 'monolith-storage'), { recursive: true });
    fs.writeFileSync(mockDbFile, 'EXISTING_SQLITE_DB_DATA');

    const sudoCallsLog = path.join(tmpRoot, 'sudo-calls.log');
    const mockSudo = path.join(tmpRoot, 'mock-sudo');
    fs.writeFileSync(
      mockSudo,
      `#!/usr/bin/env bash
set -euo pipefail
[[ "\${1:-}" == "-n" ]] || exit 98
shift
if [[ "\${1:-}" == "-l" ]]; then
  shift
  printf '%s\\n' "\${1:-}"
  exit 0
fi
printf '%s\\n' "$*" >> "${sudoCallsLog}"
exec "$@"
`,
      'utf8'
    );
    fs.chmodSync(tmpRoot, 0o777);
    fs.chmodSync(testRootfs, 0o777);
    fs.chmodSync(path.join(testRootfs, 'opt'), 0o777);
    fs.chmodSync(mockSudo, 0o755);
    process.env.MONOLITH_SUDO_PATH = mockSudo;

    const applyResult = await applyExtractedUpdate(extractDir, mockBackend, null, {
      skipNpmBuild: true,
      testRootfsDir: testRootfs,
    });

    assert.equal(applyResult.version, MONOLITH_VERSION);
    assert.equal(applyResult.helperSynced, true, applyResult.helperNote);
    assert.equal(applyResult.powerHelperReady, true);
    assert.equal(fs.readFileSync(mockDbFile, 'utf8'), 'EXISTING_SQLITE_DB_DATA');

    const installedSystemHelper = path.join(testRootfs, 'usr', 'local', 'sbin', 'monolith-system-helper');
    const installedStorageHelper = path.join(testRootfs, 'usr', 'local', 'sbin', 'monolith-storage-helper');
    const installedUpdateHelper = path.join(testRootfs, 'usr', 'local', 'sbin', 'monolith-update-helper');
    const installedBackupHelper = path.join(testRootfs, 'usr', 'local', 'sbin', 'monolith-backup-helper');
    const installedSudoers = path.join(testRootfs, 'etc', 'sudoers.d', 'monolith-storage');
    assert.ok(fs.existsSync(installedSystemHelper));
    assert.ok(fs.existsSync(installedStorageHelper));
    assert.ok(fs.existsSync(installedUpdateHelper));
    assert.ok(fs.existsSync(installedBackupHelper));
    assert.ok(fs.statSync(installedSystemHelper).size > 500);
    assert.ok(fs.statSync(installedUpdateHelper).size > 500);
    assert.equal(fs.statSync(installedSystemHelper).mode & 0o777, 0o750);
    assert.equal(fs.statSync(installedStorageHelper).mode & 0o777, 0o750);
    assert.equal(fs.statSync(installedUpdateHelper).mode & 0o777, 0o750);
    assert.equal(fs.statSync(installedBackupHelper).mode & 0o777, 0o750);
    assert.equal(fs.statSync(installedSudoers).mode & 0o777, 0o440);
    const sudoersBody = fs.readFileSync(installedSudoers, 'utf8');
    assert.equal(/NOPASSWD:\s*ALL\b/.test(sudoersBody), false);
    assert.ok(sudoersBody.includes('/usr/local/sbin/monolith-system-helper'));
    assert.ok(sudoersBody.includes('/usr/local/sbin/monolith-update-helper'));
    assert.ok(sudoersBody.includes('/usr/local/sbin/monolith-backup-helper'));

    const recordedSudoCalls = fs.readFileSync(sudoCallsLog, 'utf8');
    assert.match(recordedSudoCalls, /monolith-update-helper install-helpers/);
    assert.match(recordedSudoCalls, /monolith-update-helper update-systemd-unit/);

    const serviceTemplate = fs.readFileSync(path.join(mockBackend, 'deploy', 'monolith-nas.service'), 'utf8');
    assert.equal(serviceTemplate.includes('ProtectSystem=yes'), false);
    assert.ok(serviceTemplate.includes('local-fs.target'));
    assert.ok(serviceTemplate.includes('ExecStartPre=+/bin/bash'));
    assert.ok(fs.readFileSync(path.join(mockLogsDir, 'update.log'), 'utf8').includes(`v${MONOLITH_VERSION}`));
  } finally {
    if (prevSudoPath === undefined) delete process.env.MONOLITH_SUDO_PATH;
    else process.env.MONOLITH_SUDO_PATH = prevSudoPath;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('createDefaultCommandRunner and detectStorageCapabilities enforce sudo -n with absolute path and block direct root helper execution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-sto-sudo-'));
  const prevHelper = process.env.MONOLITH_STORAGE_HELPER_PATH;
  const prevSudoers = process.env.MONOLITH_SUDOERS_PATH;
  const prevSudo = process.env.MONOLITH_SUDO_PATH;
  try {
    const helper = path.join(tmpDir, 'monolith-storage-helper');
    fs.writeFileSync(helper, '#!/usr/bin/env bash\necho "HELPER_RAN:$*"\n', 'utf8');
    fs.chmodSync(helper, 0o755);

    const sudoers = path.join(tmpDir, 'sudoers');
    fs.writeFileSync(
      sudoers,
      'monolith ALL=(root) NOPASSWD: /usr/local/sbin/monolith-storage-helper, /usr/local/sbin/monolith-system-helper, /usr/local/sbin/monolith-update-helper\n',
      'utf8'
    );

    const runner = createDefaultCommandRunner();
    process.env.MONOLITH_STORAGE_HELPER_PATH = helper;
    process.env.MONOLITH_SUDOERS_PATH = sudoers;

    // Missing sudo binary must disable privilegedActionsReady & reject runHelper
    process.env.MONOLITH_SUDO_PATH = path.join(tmpDir, 'no-sudo');
    const capNoSudo = detectStorageCapabilities();
    assert.equal(capNoSudo.helperInstalled, true);
    assert.equal(capNoSudo.tools.sudo, false);
    assert.equal(capNoSudo.privilegedActionsReady, false);
    await assert.rejects(() => runner.runHelper(['blkid-info', '/dev/sdb1']), /sudo binary|direct non-sudo execution/i);

    // Relative helper path must be rejected
    const sudoLog = path.join(tmpDir, 'sudo.log');
    const mockSudo = path.join(tmpDir, 'sudo');
    fs.writeFileSync(
      mockSudo,
      `#!/usr/bin/env bash
set -euo pipefail
[[ "\${1:-}" == "-n" ]] || exit 97
shift
printf '%s\\n' "$*" >> "${sudoLog}"
exec "$@"
`,
      'utf8'
    );
    fs.chmodSync(mockSudo, 0o755);
    process.env.MONOLITH_SUDO_PATH = mockSudo;
    process.env.MONOLITH_STORAGE_HELPER_PATH = 'relative/monolith-storage-helper';
    await assert.rejects(() => runner.runHelper(['blkid-info', '/dev/sdb1']), /must be absolute/i);

    // Valid absolute helper + sudo invokes strictly sudo -n <helper> <args>
    process.env.MONOLITH_STORAGE_HELPER_PATH = helper;
    const capReady = detectStorageCapabilities();
    assert.equal(capReady.tools.sudo, true);
    assert.equal(capReady.sudoConfigured, true);
    assert.equal(capReady.privilegedActionsReady, true);

    const res = await runner.runHelper(['blkid-info', '/dev/sdb1']);
    assert.match(res.stdout, /HELPER_RAN:blkid-info \/dev\/sdb1/);
    assert.equal(fs.readFileSync(sudoLog, 'utf8').trim(), `${helper} blkid-info /dev/sdb1`);
  } finally {
    if (prevHelper === undefined) delete process.env.MONOLITH_STORAGE_HELPER_PATH;
    else process.env.MONOLITH_STORAGE_HELPER_PATH = prevHelper;
    if (prevSudoers === undefined) delete process.env.MONOLITH_SUDOERS_PATH;
    else process.env.MONOLITH_SUDOERS_PATH = prevSudoers;
    if (prevSudo === undefined) delete process.env.MONOLITH_SUDO_PATH;
    else process.env.MONOLITH_SUDO_PATH = prevSudo;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UUID auto-mount mounts unmounted partitions immediately, persists to DB, repairs legacy fstab timeout, and reconciles on boot/update while honoring manual unmount', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-automount-reconcile-'));
  try {
    const paths = makeTempPaths(tmpRoot);
    const db = new MonolithDB(paths);
    const helperCalls: string[][] = [];

    let mountedPath: string | null = null;
    let uuidVisible = true;
    let legacyHelperMode = false;
    let fstabRaw = 'UUID="EXT-UUID-777" /mnt/monolith/media ext4 rw,nofail,x-systemd.device-timeout=5s 0 0 # managed-by-monolith-nas\n';

    const makeNodes = (): LsblkRawNode[] => [
      {
        name: '/dev/nvme0n1',
        kname: 'nvme0n1',
        path: '/dev/nvme0n1',
        type: 'disk',
        size: 256 * 1024 ** 3,
        model: 'OS NVMe',
        tran: 'nvme',
        rota: false,
        pttype: 'gpt',
        children: [
          {
            name: '/dev/nvme0n1p1',
            kname: 'nvme0n1p1',
            path: '/dev/nvme0n1p1',
            type: 'part',
            size: 250 * 1024 ** 3,
            fstype: 'ext4',
            mountpoint: '/',
            mountpoints: ['/'],
          },
        ],
      },
      ...(uuidVisible
        ? [
            {
              name: '/dev/sda',
              kname: 'sda',
              path: '/dev/sda',
              type: 'disk',
              size: 1000 * 1024 ** 3,
              model: 'USB Media Vault',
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
                  size: 1000 * 1024 ** 3,
                  fstype: 'ext4',
                  label: 'MEDIA',
                  uuid: 'EXT-UUID-777',
                  mountpoint: mountedPath,
                  mountpoints: mountedPath ? [mountedPath] : [],
                },
              ],
            },
          ]
        : []),
    ];

    const runner: StorageCommandRunner = {
      getCapabilities: () => makeCapabilities(),
      readLsblk: makeNodes,
      readMounts: () => [
        { device: '/dev/nvme0n1p1', mountPoint: '/', fsType: 'ext4', options: ['rw'] },
        ...(mountedPath ? [{ device: '/dev/sda1', mountPoint: mountedPath, fsType: 'ext4', options: ['rw'] }] : []),
      ],
      readSwaps: () => [],
      readFstab: () => parseFstabContent(fstabRaw),
      runHelper: async (args) => {
        helperCalls.push(args);
        const [cmd, ...rest] = args;
        if (cmd === 'fstab-set') {
          const [uuid, mp, fsType, mode] = rest;
          fstabRaw = renderFstabEntryLine({ uuid, mountPoint: mp, fsType, accessMode: mode === 'ro' ? 'ro' : 'rw' }) + '\n';
        } else if (cmd === 'fstab-remove') {
          fstabRaw = '';
        } else if (cmd === 'mount') {
          mountedPath = `/mnt/monolith/${rest[1]}`;
          return { stdout: `${mountedPath}\n`, stderr: '' };
        } else if (cmd === 'unmount') {
          mountedPath = null;
        } else if (cmd === 'automount-reconcile') {
          if (legacyHelperMode) {
            throw new Error('Unknown storage helper command: automount-reconcile');
          }
          const parsed = parseFstabContent(fstabRaw);
          if (parsed[0] && !mountedPath) {
            mountedPath = parsed[0].mountPoint;
            return { stdout: `${mountedPath}\n`, stderr: '' };
          }
        }
        return { stdout: '', stderr: '' };
      },
    };

    // Verify quote-tolerant parsing and 30s timeout rendering
    const parsedInitial = parseFstabContent(fstabRaw);
    assert.equal(parsedInitial[0].uuid, 'EXT-UUID-777');
    assert.ok(renderFstabEntryLine({ uuid: 'ABC', mountPoint: '/mnt/monolith/usb', fsType: 'ext4', accessMode: 'rw' }).includes('x-systemd.device-timeout=30s'));

    // Cold boot reconcile: repairs legacy 5s timeout in fstab, seeds DB, and mounts unmounted drive automatically
    const svc = new StorageManagerService(paths, runner, db);
    const bootRes = await svc.reconcileAutoMounts();
    assert.deepEqual(bootRes.repaired, ['EXT-UUID-777']);
    assert.deepEqual(bootRes.mounted, ['/mnt/monolith/media']);
    assert.ok(fstabRaw.includes('x-systemd.device-timeout=30s'));
    assert.equal(db.listStorageAutoMounts().length, 1);

    // Manual unmount sets suppression so reconcile does NOT fight admin unmount
    await svc.unmountPartition('sda1');
    assert.equal(mountedPath, null);
    const afterManualUnmount = await svc.reconcileAutoMounts();
    assert.deepEqual(afterManualUnmount.mounted, []);
    assert.equal(mountedPath, null);

    // Physical unplug -> replug clears manual unmount flag and auto-mounts again (including v1.1.4 fallback helper!)
    uuidVisible = false;
    await svc.reconcileAutoMounts();
    uuidVisible = true;
    legacyHelperMode = true;
    const afterReplug = await svc.reconcileAutoMounts();
    assert.deepEqual(afterReplug.mounted, ['/mnt/monolith/media']);
    assert.equal(mountedPath, '/mnt/monolith/media');

    // Disabling clears DB + fstab; enabling on an unmounted partition mounts immediately
    await svc.unmountPartition('sda1');
    await svc.setAutoMount({ partName: 'sda1', enabled: false });
    assert.equal(db.listStorageAutoMounts().length, 0);
    assert.equal(fstabRaw, '');

    await svc.setAutoMount({ partName: 'sda1', enabled: true, mountFolder: 'media' });
    assert.equal(mountedPath, '/mnt/monolith/media');
    assert.equal(db.listStorageAutoMounts().length, 1);

    db.db.close();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
