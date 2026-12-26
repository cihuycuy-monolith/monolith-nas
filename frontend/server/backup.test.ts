import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  BackupService,
  buildCronSpecForSchedule,
  buildRsyncArgs,
  parseRsyncProgress2Line,
  resolveAndValidateBackupDir,
  validateBackupPair,
  validateBackupTaskInput,
} from './backupService.ts';
import { MonolithDB } from './db.ts';
import { createAdminAndSystemRouters } from './routes/admin.ts';
import { createAuthRouter } from './routes/auth.ts';
import { createBackupRouter } from './routes/backup.ts';
import { SystemPowerService } from './systemPowerService.ts';

function makeTestPaths(tmpRoot: string) {
  const storageRoot = path.join(tmpRoot, 'srv', 'monolith-storage');
  const mntRoot = path.join(tmpRoot, 'mnt', 'monolith');
  const paths = {
    storageRoot,
    usersDir: path.join(storageRoot, 'users'),
    avatarsDir: path.join(storageRoot, 'avatars'),
    trashDir: path.join(storageRoot, 'trash'),
    wallpapersDir: path.join(storageRoot, 'wallpapers'),
    dbPath: path.join(tmpRoot, 'monolith.db'),
    logsDir: path.join(tmpRoot, 'logs'),
  };
  for (const d of [
    paths.storageRoot,
    paths.usersDir,
    paths.avatarsDir,
    paths.trashDir,
    paths.wallpapersDir,
    paths.logsDir,
    mntRoot,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return { paths, mntRoot };
}

test('Backup path validation enforces NAS/disk boundaries, blocks traversal/OS dirs/symlinks, and prevents recursive destination', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-bkp-val-'));
  try {
    const storageRoot = path.join(tmpRoot, 'srv', 'monolith-storage');
    const diskRoot = path.join(tmpRoot, 'mnt', 'monolith', 'usb1');
    const srcPhotos = path.join(storageRoot, 'Photos');
    const nestedInPhotos = path.join(srcPhotos, 'NestedBackup');
    const extDest = path.join(diskRoot, 'BackupPhotos');
    const outsideDir = path.join(tmpRoot, 'outside-secret');
    const escapeLink = path.join(storageRoot, 'escape-link');

    fs.mkdirSync(srcPhotos, { recursive: true });
    fs.mkdirSync(nestedInPhotos, { recursive: true });
    fs.mkdirSync(extDest, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, escapeLink);

    const allowedRoots = [fs.realpathSync(storageRoot), fs.realpathSync(diskRoot)];

    const validPair = validateBackupPair(srcPhotos, extDest, allowedRoots);
    assert.equal(validPair.sourcePath, fs.realpathSync(srcPhotos));
    assert.equal(validPair.destPath, fs.realpathSync(extDest));

    // Reject same directory
    assert.throws(() => validateBackupPair(srcPhotos, srcPhotos, allowedRoots), /same as Source/i);

    // Reject destination inside source directory
    assert.throws(() => validateBackupPair(srcPhotos, nestedInPhotos, allowedRoots), /inside the Source/i);

    // Reject traversal, null bytes, relative paths, OS paths, outside paths, escaping symlinks
    assert.throws(() => resolveAndValidateBackupDir(`${srcPhotos}/../outside-secret`, allowedRoots), /traversal/i);
    assert.throws(() => resolveAndValidateBackupDir(`${srcPhotos}\0`, allowedRoots), /null byte/i);
    assert.throws(() => resolveAndValidateBackupDir('relative/path', allowedRoots), /absolute/i);
    assert.throws(() => resolveAndValidateBackupDir('/etc', allowedRoots), /operating system/i);
    assert.throws(() => resolveAndValidateBackupDir('/var/log', allowedRoots), /operating system/i);
    assert.throws(() => resolveAndValidateBackupDir(outsideDir, allowedRoots), /NAS storage/i);
    assert.throws(() => resolveAndValidateBackupDir(escapeLink, allowedRoots), /NAS storage/i);

    // Task input validation
    assert.throws(
      () => validateBackupTaskInput({ name: '  ', sourcePath: srcPhotos, destPath: extDest, schedule: 'daily' }, allowedRoots),
      /name/i
    );
    assert.throws(
      () => validateBackupTaskInput({ name: 'BadSched', sourcePath: srcPhotos, destPath: extDest, schedule: 'hourly' }, allowedRoots),
      /schedule/i
    );

    const taskValid = validateBackupTaskInput(
      { name: 'Photos Backup', sourcePath: srcPhotos, destPath: extDest, schedule: 'weekly', enabled: true },
      allowedRoots
    );
    assert.equal(taskValid.schedule, 'weekly');
    assert.equal(taskValid.enabled, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('buildRsyncArgs enforces additive incremental flags without --delete and parseRsyncProgress2Line parses live telemetry', () => {
  const args = buildRsyncArgs('/srv/monolith-storage/Photos/', '/mnt/monolith/usb1/Backup/');
  assert.deepEqual(args, [
    '-avh',
    '--partial',
    '--info=progress2',
    '/srv/monolith-storage/Photos/',
    '/mnt/monolith/usb1/Backup/',
  ]);
  assert.equal(args.some((flag) => flag.includes('--delete')), false);

  assert.equal(buildCronSpecForSchedule('manual'), null);
  assert.equal(buildCronSpecForSchedule('daily'), '0 2 * * *');
  assert.equal(buildCronSpecForSchedule('weekly'), '0 3 * * 0');

  const p1 = parseRsyncProgress2Line('  1,048,576  42%   12.34MB/s    0:00:05 (xfr#3, to-chk=4/10)');
  assert.ok(p1);
  assert.equal(p1.percent, 42);
  assert.equal(p1.speed, '12.34MB/s');
  assert.equal(p1.bytesTransferred, 1048576);
  assert.equal(p1.filesTransferred, 3);

  const p2 = parseRsyncProgress2Line('  2.50M 100%  48.10kB/s    0:00:01');
  assert.ok(p2);
  assert.equal(p2.percent, 100);
  assert.equal(p2.bytesTransferred, Math.round(2.5 * 1024 * 1024));
});

test('monolith-backup-helper runs check, additive run-sync, and cron scheduling inside isolated test rootfs', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-bkp-helper-'));
  const helperScript = path.resolve(process.cwd(), 'deploy', 'monolith-backup-helper');
  const dryUid = typeof process.getuid === 'function' && process.getuid() === 0 ? 65534 : undefined;

  try {
    fs.chmodSync(tmpRoot, 0o777);
    const srcDir = path.join(tmpRoot, 'srv', 'monolith-storage', 'Media Files');
    const dstDir = path.join(tmpRoot, 'mnt', 'monolith', 'usb1', 'Archive');
    const nestedDir = path.join(srcDir, 'Sub');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(dstDir, { recursive: true });
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'tmp'), { recursive: true });
    fs.chmodSync(path.join(tmpRoot, 'tmp'), 0o777);
    fs.chmodSync(path.join(tmpRoot, 'mnt'), 0o777);
    fs.chmodSync(path.join(tmpRoot, 'mnt', 'monolith'), 0o777);

    // Mock rsync script recording exact argv without needing host /usr/bin/rsync
    const rsyncLog = path.join(tmpRoot, 'rsync-args.log');
    const mockRsync = path.join(tmpRoot, 'mock-rsync');
    fs.writeFileSync(
      mockRsync,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" > "${rsyncLog}"
printf '  4096 100%%  10.00MB/s    0:00:00 (xfr#1, to-chk=0/1)\\n'
`,
      'utf8'
    );
    fs.chmodSync(mockRsync, 0o755);

    const env = {
      ...process.env,
      MONOLITH_BACKUP_DRY_RUN: '1',
      MONOLITH_TEST_ROOTFS: tmpRoot,
      MONOLITH_RSYNC_PATH: mockRsync,
    };

    const checkOut = execFileSync(helperScript, ['check'], {
      env,
      ...(dryUid ? { uid: dryUid } : {}),
    }).toString('utf8');
    assert.match(checkOut, /MONOLITH_BACKUP_HELPER_OK/);

    // run-sync executes exact -avh --partial --info=progress2 without --delete
    const syncOut = execFileSync(helperScript, ['run-sync', srcDir, dstDir], {
      env,
      ...(dryUid ? { uid: dryUid } : {}),
    }).toString('utf8');
    assert.match(syncOut, /100%/);
    const recordedArgs = fs.readFileSync(rsyncLog, 'utf8').trim();
    assert.ok(recordedArgs.startsWith('-avh --partial --info=progress2 '));
    assert.equal(recordedArgs.includes('--delete'), false);

    // Reject same or nested destination inside helper
    assert.throws(() =>
      execFileSync(helperScript, ['run-sync', srcDir, nestedDir], {
        env,
        stdio: 'pipe',
        ...(dryUid ? { uid: dryUid } : {}),
      })
    );
    assert.throws(() =>
      execFileSync(helperScript, ['run-sync', '/etc', dstDir], {
        env,
        stdio: 'pipe',
        ...(dryUid ? { uid: dryUid } : {}),
      })
    );

    // sync-cron writes 0644 /etc/cron.d/monolith-backup
    execFileSync(helperScript, ['sync-cron'], {
      env,
      input: `bkp-1001|daily|${srcDir}|${dstDir}\nbkp-1002|weekly|${srcDir}|${dstDir}\n`,
      ...(dryUid ? { uid: dryUid } : {}),
    });
    const cronFile = path.join(tmpRoot, 'etc', 'cron.d', 'monolith-backup');
    assert.ok(fs.existsSync(cronFile));
    assert.equal(fs.statSync(cronFile).mode & 0o777, 0o644);
    const cronText = fs.readFileSync(cronFile, 'utf8');
    assert.match(cronText, /0 2 \* \* \* root \/usr\/local\/sbin\/monolith-backup-helper run-sync/);
    assert.match(cronText, /0 3 \* \* 0 root \/usr\/local\/sbin\/monolith-backup-helper run-sync/);
    assert.equal(cronText.includes('--delete'), false);

    // Empty sync-cron clears cron file cleanly
    execFileSync(helperScript, ['sync-cron'], {
      env,
      input: '',
      ...(dryUid ? { uid: dryUid } : {}),
    });
    assert.equal(fs.existsSync(cronFile), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Backup HTTP API enforces Master Admin RBAC, executes strictly additive incremental sync preserving deleted source files, and verify-password validates admin password', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-bkp-api-'));
  const prevHome = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  const prevMntBase = process.env.MONOLITH_MNT_BASE;
  const prevMountsFile = process.env.MONOLITH_DISK_MOUNTS_FILE;
  const prevRsyncPath = process.env.MONOLITH_RSYNC_PATH;

  const fakeHomeRoot = path.join(tmpRoot, 'linux-home');
  fs.mkdirSync(fakeHomeRoot, { recursive: true });
  process.env.MONOLITH_SYSTEM_HOME_ROOT = fakeHomeRoot;

  const { paths, mntRoot } = makeTestPaths(tmpRoot);
  process.env.MONOLITH_MNT_BASE = mntRoot;
  process.env.MONOLITH_DISK_MOUNTS_FILE = path.join(tmpRoot, 'empty-mounts');
  fs.writeFileSync(process.env.MONOLITH_DISK_MOUNTS_FILE, '', 'utf8');
  delete process.env.MONOLITH_RSYNC_PATH;

  const usbMount = path.join(mntRoot, 'USB_Backup');
  const srcFolder = path.join(paths.storageRoot, 'Documents');
  fs.mkdirSync(usbMount, { recursive: true });
  fs.mkdirSync(srcFolder, { recursive: true });

  const db = new MonolithDB(paths);
  const backupService = new BackupService(paths, db);
  const powerService = new SystemPowerService({
    executeReboot: async () => {},
    executeShutdown: async () => {},
  });

  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));
  const adminRouters = createAdminAndSystemRouters({ db, paths, powerService });
  app.use('/api/users', adminRouters.usersRouter);
  app.use('/api/system', adminRouters.systemRouter);
  app.use('/api/backup', createBackupRouter({ db, paths, backupService }));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Setup Master Admin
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
    const adminJson = (await setupRes.json()) as { csrfToken: string };

    // Create Standard user
    const createStdRes = await fetch(`${baseUrl}/api/users/create`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': adminJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        username: 'alice',
        displayName: 'Alice',
        password: 'AlicePassword123!',
        role: 'standard',
      }),
    });
    assert.equal(createStdRes.status, 201);
    const aliceLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!' }),
    });
    const aliceCookie = (aliceLogin.headers.get('set-cookie') || '').split(';')[0];
    const aliceJson = (await aliceLogin.json()) as { csrfToken: string };

    // 1. Standard user blocked from all Backup endpoints and verify-password
    assert.equal((await fetch(`${baseUrl}/api/backup/roots`, { headers: { Cookie: aliceCookie } })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/backup/tasks`, { headers: { Cookie: aliceCookie } })).status, 403);
    assert.equal(
      (
        await fetch(`${baseUrl}/api/system/update/verify-password`, {
          method: 'POST',
          headers: {
            Cookie: aliceCookie,
            'X-CSRF-Token': aliceJson.csrfToken,
            'X-Requested-With': 'MONOLITH',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ password: 'AlicePassword123!' }),
        })
      ).status,
      403
    );

    // 2. Verify-password endpoint behavior for Master Admin
    const badVerify = await fetch(`${baseUrl}/api/system/update/verify-password`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': adminJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ password: 'WrongPassword!' }),
    });
    assert.equal(badVerify.status, 401);

    const okVerify = await fetch(`${baseUrl}/api/system/update/verify-password`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': adminJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ password: 'StrongPassword123!' }),
    });
    assert.equal(okVerify.status, 200);
    assert.deepEqual(await okVerify.json(), { ok: true });

    // 3. Admin browses NAS roots & creates destination folder via API
    const rootsRes = await fetch(`${baseUrl}/api/backup/roots`, { headers: { Cookie: adminCookie } });
    assert.equal(rootsRes.status, 200);
    const rootsJson = (await rootsRes.json()) as { roots: Array<{ path: string }> };
    assert.ok(rootsJson.roots.some((r) => r.path === '/home'));
    assert.ok(rootsJson.roots.some((r) => r.path === fs.realpathSync(usbMount)));

    const mkdirRes = await fetch(`${baseUrl}/api/backup/mkdir`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': adminJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ parentPath: usbMount, name: 'DocsMirror' }),
    });
    assert.equal(mkdirRes.status, 201);
    const { directory: destDir } = (await mkdirRes.json()) as { directory: { path: string } };

    // 4. Reject conflict task (dest === source)
    const conflictRes = await fetch(`${baseUrl}/api/backup/tasks`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': adminJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Conflict Task',
        sourcePath: srcFolder,
        destPath: srcFolder,
        schedule: 'manual',
      }),
    });
    assert.equal(conflictRes.status, 400);

    // 5. Create valid task and perform two additive runs
    fs.writeFileSync(path.join(srcFolder, 'keep.txt'), 'kept-content-v1', 'utf8');
    fs.writeFileSync(path.join(srcFolder, 'deleted-from-source.txt'), 'must-remain-in-backup', 'utf8');

    const createTaskRes = await fetch(`${baseUrl}/api/backup/tasks`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': adminJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Documents Backup',
        sourcePath: srcFolder,
        destPath: destDir.path,
        schedule: 'daily',
        enabled: true,
      }),
    });
    assert.equal(createTaskRes.status, 201);
    const { task: createdTask } = (await createTaskRes.json()) as { task: { id: string; schedule: string } };
    assert.equal(createdTask.schedule, 'daily');

    // Run Pass 1
    const run1Res = await fetch(`${baseUrl}/api/backup/tasks/${createdTask.id}/run`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': adminJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(run1Res.status, 202);

    let pass1Done = false;
    for (let i = 0; i < 40; i++) {
      const checkRes = await fetch(`${baseUrl}/api/backup/tasks/${createdTask.id}`, {
        headers: { Cookie: adminCookie },
      });
      const { task } = (await checkRes.json()) as {
        task: { lastStatus: string; lastBytesTransferred: number; liveProgress: { percent: number; running: boolean } };
      };
      if (!task.liveProgress.running && task.lastStatus === 'completed') {
        assert.equal(task.liveProgress.percent, 100);
        assert.ok(task.lastBytesTransferred > 0);
        pass1Done = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(pass1Done, true, 'Expected Pass 1 additive backup to complete');
    assert.equal(fs.readFileSync(path.join(destDir.path, 'keep.txt'), 'utf8'), 'kept-content-v1');
    assert.equal(fs.readFileSync(path.join(destDir.path, 'deleted-from-source.txt'), 'utf8'), 'must-remain-in-backup');

    // Delete a file on Source & add a new file on Source -> Run Pass 2
    fs.unlinkSync(path.join(srcFolder, 'deleted-from-source.txt'));
    fs.writeFileSync(path.join(srcFolder, 'new-addition.txt'), 'second-pass-file', 'utf8');

    const run2Res = await fetch(`${baseUrl}/api/backup/tasks/${createdTask.id}/run`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': adminJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(run2Res.status, 202);

    let pass2Done = false;
    for (let i = 0; i < 40; i++) {
      const checkRes = await fetch(`${baseUrl}/api/backup/tasks/${createdTask.id}`, {
        headers: { Cookie: adminCookie },
      });
      const { task } = (await checkRes.json()) as {
        task: { lastStatus: string; liveProgress: { running: boolean } };
      };
      if (!task.liveProgress.running && task.lastStatus === 'completed') {
        pass2Done = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(pass2Done, true, 'Expected Pass 2 additive backup to complete');

    // Additive guarantee: newly added file exists AND previously deleted source file is STILL intact on destination!
    assert.equal(fs.readFileSync(path.join(destDir.path, 'new-addition.txt'), 'utf8'), 'second-pass-file');
    assert.equal(
      fs.readFileSync(path.join(destDir.path, 'deleted-from-source.txt'), 'utf8'),
      'must-remain-in-backup',
      'Deleted source files must NEVER be deleted on destination'
    );

    // Edit & Delete task via API
    const patchRes = await fetch(`${baseUrl}/api/backup/tasks/${createdTask.id}`, {
      method: 'PATCH',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': adminJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ enabled: false, schedule: 'weekly', name: 'Renamed Docs Backup' }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as { task: { name: string; schedule: string; enabled: boolean } };
    assert.equal(patched.task.name, 'Renamed Docs Backup');
    assert.equal(patched.task.schedule, 'weekly');
    assert.equal(patched.task.enabled, false);

    const delRes = await fetch(`${baseUrl}/api/backup/tasks/${createdTask.id}`, {
      method: 'DELETE',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': adminJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
      },
    });
    assert.equal(delRes.status, 200);
    const listAfterDel = (await (
      await fetch(`${baseUrl}/api/backup/tasks`, { headers: { Cookie: adminCookie } })
    ).json()) as { tasks: unknown[] };
    assert.equal(listAfterDel.tasks.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.db.close();
    if (prevHome === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHome;
    if (prevMntBase === undefined) delete process.env.MONOLITH_MNT_BASE;
    else process.env.MONOLITH_MNT_BASE = prevMntBase;
    if (prevMountsFile === undefined) delete process.env.MONOLITH_DISK_MOUNTS_FILE;
    else process.env.MONOLITH_DISK_MOUNTS_FILE = prevMountsFile;
    if (prevRsyncPath === undefined) delete process.env.MONOLITH_RSYNC_PATH;
    else process.env.MONOLITH_RSYNC_PATH = prevRsyncPath;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
