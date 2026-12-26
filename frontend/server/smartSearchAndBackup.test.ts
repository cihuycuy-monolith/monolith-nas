import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BackupService } from './backupService.ts';
import type { MonolithPaths } from './config.ts';
import { MonolithDB } from './db.ts';
import { ensureUserHomeDir } from './fsService.ts';
import { createAdminAndSystemRouters } from './routes/admin.ts';
import { createAuthRouter } from './routes/auth.ts';
import { createBackupRouter } from './routes/backup.ts';
import { createFilesRouter } from './routes/files.ts';

test('Smart Search & Backup share exact /home File Manager paths and enforce RBAC isolation', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-search-backup-'));
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  const prevMountsFile = process.env.MONOLITH_DISK_MOUNTS_FILE;
  const prevBackupDryRun = process.env.MONOLITH_BACKUP_DRY_RUN;
  const prevBackupDryLog = process.env.MONOLITH_BACKUP_DRY_LOG;
  const prevBackupHelper = process.env.MONOLITH_BACKUP_HELPER_PATH;
  const prevSudo = process.env.MONOLITH_SUDO_PATH;

  const fakeHomeRoot = path.join(tmpRoot, 'linux-home');
  const usbMount = path.join(tmpRoot, 'usb-backup');
  const mountsFile = path.join(tmpRoot, 'mounts');
  const dryLog = path.join(tmpRoot, 'backup-helper.log');
  const helperScript = path.resolve(process.cwd(), 'deploy', 'monolith-backup-helper');
  fs.mkdirSync(fakeHomeRoot, { recursive: true });
  fs.mkdirSync(usbMount, { recursive: true });
  fs.writeFileSync(mountsFile, `/dev/sdb1 ${usbMount.replace(/ /g, '\\040')} ext4 rw,relatime 0 0\n`);

  const mockSudo = path.join(tmpRoot, 'mock-sudo');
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
exec "$@"
`,
    'utf8'
  );
  fs.chmodSync(mockSudo, 0o755);

  process.env.MONOLITH_SYSTEM_HOME_ROOT = fakeHomeRoot;
  process.env.MONOLITH_DISK_MOUNTS_FILE = mountsFile;
  process.env.MONOLITH_BACKUP_DRY_RUN = '1';
  process.env.MONOLITH_BACKUP_DRY_LOG = dryLog;
  process.env.MONOLITH_BACKUP_HELPER_PATH = helperScript;
  process.env.MONOLITH_SUDO_PATH = mockSudo;

  const paths: MonolithPaths = {
    storageRoot: path.join(tmpRoot, 'storage'),
    usersDir: path.join(tmpRoot, 'storage', 'users'),
    avatarsDir: path.join(tmpRoot, 'storage', 'avatars'),
    trashDir: path.join(tmpRoot, 'storage', 'trash'),
    wallpapersDir: path.join(tmpRoot, 'storage', 'wallpapers'),
    dbPath: path.join(tmpRoot, 'monolith.db'),
    logsDir: path.join(tmpRoot, 'logs'),
  };
  for (const d of [paths.storageRoot, paths.usersDir, paths.avatarsDir, paths.trashDir, paths.wallpapersDir, paths.logsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const db = new MonolithDB(paths);
  const backupService = new BackupService(paths, db);
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));
  const adminRouters = createAdminAndSystemRouters({ db, paths });
  app.use('/api/users', adminRouters.usersRouter);
  app.use('/api/files', createFilesRouter({ db, paths }));
  app.use('/api/backup', createBackupRouter({ db, paths, backupService }));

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
    const adminJson = (await setupRes.json()) as {
      csrfToken: string;
      user: { id: string; role: 'master_admin'; username: string; displayName: string };
    };

    // Create admin files in Document/Invoices and on external USB disk
    const adminHome = ensureUserHomeDir(paths, adminJson.user);
    fs.mkdirSync(path.join(adminHome, 'Document', 'Invoices'), { recursive: true });
    fs.writeFileSync(path.join(adminHome, 'Document', 'Invoices', 'tax-report-2026.pdf'), 'PDF');
    fs.writeFileSync(path.join(usbMount, 'usb-archive-2026.txt'), 'ARCHIVE');

    // Create standard user + personal file
    const createAlice = await fetch(`${baseUrl}/api/users/create`, {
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
    assert.equal(createAlice.status, 201);
    const aliceLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!' }),
    });
    const aliceCookie = (aliceLogin.headers.get('set-cookie') || '').split(';')[0];
    const aliceAuth = (await aliceLogin.json()) as {
      user: { id: string; username: string; displayName: string; role: 'standard' };
    };
    const aliceHome = ensureUserHomeDir(paths, aliceAuth.user);
    fs.writeFileSync(path.join(aliceHome, 'Document', 'alice-secret-2026.txt'), 'SECRET');

    // 1. Admin Smart Search matches admin /home file & external disk, never leaks Alice's private file
    const adminSearch = await fetch(`${baseUrl}/api/files/search?q=2026`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(adminSearch.status, 200);
    const adminHits = (await adminSearch.json()) as {
      items: Array<{
        name: string;
        scope: 'personal' | 'disk';
        relPath: string;
        parentRelPath: string;
        virtualPath: string;
      }>;
    };
    const pdfHit = adminHits.items.find((i) => i.name === 'tax-report-2026.pdf');
    assert.ok(pdfHit);
    assert.equal(pdfHit.scope, 'personal');
    assert.equal(pdfHit.parentRelPath, 'Document/Invoices');
    assert.equal(pdfHit.relPath, 'Document/Invoices/tax-report-2026.pdf');
    assert.equal(pdfHit.virtualPath, '/home/Document/Invoices/tax-report-2026.pdf');
    assert.ok(adminHits.items.some((i) => i.scope === 'disk' && i.name === 'usb-archive-2026.txt'));
    assert.equal(adminHits.items.some((i) => i.name === 'alice-secret-2026.txt'), false);

    // 2. Standard user Smart Search finds only Alice's /home files, never admin or external disk
    const aliceSearch = await fetch(`${baseUrl}/api/files/search?q=2026`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(aliceSearch.status, 200);
    const aliceHits = (await aliceSearch.json()) as {
      items: Array<{ name: string; scope: string; virtualPath: string }>;
    };
    assert.equal(aliceHits.items.length, 1);
    assert.equal(aliceHits.items[0].name, 'alice-secret-2026.txt');
    assert.equal(aliceHits.items[0].virtualPath, '/home/Document/alice-secret-2026.txt');

    // 3. Backup /home virtual root & browse match File Manager exactly
    const rootsRes = await fetch(`${baseUrl}/api/backup/roots`, { headers: { Cookie: adminCookie } });
    assert.equal(rootsRes.status, 200);
    const rootsJson = (await rootsRes.json()) as { roots: Array<{ id: string; label: string; path: string }> };
    assert.ok(rootsJson.roots.some((r) => r.id === 'nas-home' && r.path === '/home'));

    const browseHome = await fetch(`${baseUrl}/api/backup/browse?path=${encodeURIComponent('/home')}`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(browseHome.status, 200);
    const browseHomeJson = (await browseHome.json()) as {
      currentPath: string;
      rootPath: string;
      directories: Array<{ name: string; path: string }>;
    };
    assert.equal(browseHomeJson.currentPath, '/home');
    assert.equal(browseHomeJson.rootPath, '/home');
    assert.ok(browseHomeJson.directories.some((d) => d.name === 'Document' && d.path === '/home/Document'));

    // 4. Create and run backup task targeting /home/Document -> external USB mirror
    const destDir = path.join(usbMount, 'HomeBackupMirror');
    fs.mkdirSync(destDir, { recursive: true });
    const createTaskRes = await fetch(`${baseUrl}/api/backup/tasks`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': adminJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Home Documents Mirror',
        sourcePath: '/home/Document',
        destPath: destDir,
        schedule: 'manual',
      }),
    });
    assert.equal(createTaskRes.status, 201);
    const taskJson = (await createTaskRes.json()) as { task: { id: string; sourcePath: string } };
    assert.equal(taskJson.task.sourcePath, '/home/Document');

    const runRes = await fetch(`${baseUrl}/api/backup/tasks/${taskJson.task.id}/run`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': adminJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
      },
    });
    assert.equal(runRes.status, 202);

    let lastStatus = '';
    for (let i = 0; i < 40; i++) {
      const checkRes = await fetch(`${baseUrl}/api/backup/tasks/${taskJson.task.id}`, {
        headers: { Cookie: adminCookie },
      });
      const checkJson = (await checkRes.json()) as { task: { lastStatus: string } };
      lastStatus = checkJson.task.lastStatus;
      if (lastStatus === 'completed' || lastStatus === 'failed') {
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(lastStatus, 'completed');
    assert.ok(fs.existsSync(path.join(destDir, 'Invoices', 'tax-report-2026.pdf')));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.db.close();
    if (prevHomeRoot === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
    if (prevMountsFile === undefined) delete process.env.MONOLITH_DISK_MOUNTS_FILE;
    else process.env.MONOLITH_DISK_MOUNTS_FILE = prevMountsFile;
    if (prevBackupDryRun === undefined) delete process.env.MONOLITH_BACKUP_DRY_RUN;
    else process.env.MONOLITH_BACKUP_DRY_RUN = prevBackupDryRun;
    if (prevBackupDryLog === undefined) delete process.env.MONOLITH_BACKUP_DRY_LOG;
    else process.env.MONOLITH_BACKUP_DRY_LOG = prevBackupDryLog;
    if (prevBackupHelper === undefined) delete process.env.MONOLITH_BACKUP_HELPER_PATH;
    else process.env.MONOLITH_BACKUP_HELPER_PATH = prevBackupHelper;
    if (prevSudo === undefined) delete process.env.MONOLITH_SUDO_PATH;
    else process.env.MONOLITH_SUDO_PATH = prevSudo;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
