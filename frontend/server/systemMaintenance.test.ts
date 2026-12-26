import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
import {
  SystemMaintenanceService,
  type SystemMaintenanceStatus,
  validateMaintenanceConfirmation,
} from './systemMaintenanceService.ts';
import { MONAS_ENC_MAGIC_BYTES, monasPackageDriver } from './updates/index.ts';

function createTempPaths(tmpRoot: string): MonolithPaths {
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
  return paths;
}

test('validateMaintenanceConfirmation enforces password and uppercase UNINSTALL confirmation', () => {
  assert.throws(() => validateMaintenanceConfirmation({ action: 'reset', password: '' }), /password is required/i);
  assert.throws(
    () => validateMaintenanceConfirmation({ action: 'reset', password: 'bad\npass' }),
    /Invalid characters in password/i
  );
  assert.deepEqual(validateMaintenanceConfirmation({ action: 'reset', password: 'ValidPassword123!' }), {
    password: 'ValidPassword123!',
  });

  assert.throws(
    () =>
      validateMaintenanceConfirmation({
        action: 'uninstall',
        password: 'ValidPassword123!',
        confirmText: 'uninstall',
      }),
    /type UNINSTALL in uppercase/i
  );
  assert.throws(
    () =>
      validateMaintenanceConfirmation({
        action: 'uninstall',
        password: 'ValidPassword123!',
        confirmText: '',
      }),
    /type UNINSTALL in uppercase/i
  );
  assert.deepEqual(
    validateMaintenanceConfirmation({
      action: 'uninstall',
      password: 'ValidPassword123!',
      confirmText: ' UNINSTALL ',
    }),
    { password: 'ValidPassword123!' }
  );
});

test('POST /api/system/reset and /api/system/uninstall enforce Master Admin RBAC, password verification, concurrency lock, and live 0-100% progress without logging passwords', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-maint-http-'));
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  const prevStatusFile = process.env.MONOLITH_MAINTENANCE_STATUS_FILE;
  const prevFast = process.env.MONOLITH_MAINTENANCE_FAST;

  const fakeHomeRoot = path.join(tmpRoot, 'linux-home');
  const statusFile = path.join(tmpRoot, 'maintenance-status.json');
  fs.mkdirSync(fakeHomeRoot, { recursive: true });
  process.env.MONOLITH_SYSTEM_HOME_ROOT = fakeHomeRoot;
  process.env.MONOLITH_MAINTENANCE_STATUS_FILE = statusFile;
  process.env.MONOLITH_MAINTENANCE_FAST = '1';

  const paths = createTempPaths(tmpRoot);
  const db = new MonolithDB(paths);
  const maintenanceService = new SystemMaintenanceService(paths);
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));
  const adminRouters = createAdminAndSystemRouters({ db, paths, maintenanceService });
  app.use('/api/users', adminRouters.usersRouter);
  app.use('/api/system', adminRouters.systemRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const adminPassword = 'MasterAdminSecret!2026';

    const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({
        username: 'admin',
        displayName: 'Master Admin',
        password: adminPassword,
        confirmPassword: adminPassword,
        systemName: 'MONOLITH',
      }),
    });
    assert.equal(setupRes.status, 201);
    const adminCookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];
    const adminSetup = (await setupRes.json()) as { csrfToken: string };
    const adminHeaders = {
      Cookie: adminCookie,
      'X-CSRF-Token': adminSetup.csrfToken,
      'X-Requested-With': 'MONOLITH',
      'Content-Type': 'application/json',
    };

    const createStd = await fetch(`${baseUrl}/api/users/create`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'member',
        displayName: 'Member',
        password: 'MemberSecret!2026',
        role: 'standard',
      }),
    });
    assert.equal(createStd.status, 201);

    const stdLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({ username: 'member', password: 'MemberSecret!2026' }),
    });
    assert.equal(stdLogin.status, 200);
    const stdCookie = (stdLogin.headers.get('set-cookie') || '').split(';')[0];
    const stdJson = (await stdLogin.json()) as { csrfToken: string };
    const stdHeaders = {
      Cookie: stdCookie,
      'X-CSRF-Token': stdJson.csrfToken,
      'X-Requested-With': 'MONOLITH',
      'Content-Type': 'application/json',
    };

    // 1. Standard user strictly forbidden (403)
    const stdStatusRes = await fetch(`${baseUrl}/api/system/maintenance-status`, { headers: { Cookie: stdCookie } });
    assert.equal(stdStatusRes.status, 403);
    const stdResetRes = await fetch(`${baseUrl}/api/system/reset`, {
      method: 'POST',
      headers: stdHeaders,
      body: JSON.stringify({ password: 'MemberSecret!2026' }),
    });
    assert.equal(stdResetRes.status, 403);
    const stdUninstallRes = await fetch(`${baseUrl}/api/system/uninstall`, {
      method: 'POST',
      headers: stdHeaders,
      body: JSON.stringify({ password: 'MemberSecret!2026', confirmText: 'UNINSTALL' }),
    });
    assert.equal(stdUninstallRes.status, 403);

    // 2. Wrong password rejected (401)
    const wrongPwRes = await fetch(`${baseUrl}/api/system/reset`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ password: 'WrongPassword!2026' }),
    });
    assert.equal(wrongPwRes.status, 401);

    // 3. Uninstall missing uppercase UNINSTALL rejected (400)
    const badConfirmRes = await fetch(`${baseUrl}/api/system/uninstall`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ password: adminPassword, confirmText: 'uninstall' }),
    });
    assert.equal(badConfirmRes.status, 400);

    // 4. Valid Reset returns 202, enforces 409 single-flight guard while running, and streams to 100%
    const startResetRes = await fetch(`${baseUrl}/api/system/reset`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ password: adminPassword }),
    });
    assert.equal(startResetRes.status, 202);
    const resetInitial = (await startResetRes.json()) as {
      ok: boolean;
      started: boolean;
      action: string;
      status: SystemMaintenanceStatus;
    };
    assert.equal(resetInitial.ok, true);
    assert.equal(resetInitial.action, 'reset');
    assert.equal(resetInitial.status.status, 'running');

    const concurrentRes = await fetch(`${baseUrl}/api/system/uninstall`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ password: adminPassword, confirmText: 'UNINSTALL' }),
    });
    assert.equal(concurrentRes.status, 409);

    let finalReset: SystemMaintenanceStatus = resetInitial.status;
    for (let i = 0; i < 40; i++) {
      const pollRes = await fetch(`${baseUrl}/api/system/maintenance-status`, { headers: { Cookie: adminCookie } });
      assert.equal(pollRes.status, 200);
      finalReset = (await pollRes.json()) as SystemMaintenanceStatus;
      if (finalReset.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(finalReset.status, 'completed');
    assert.equal(finalReset.progress, 100);
    assert.equal(finalReset.rebooting, true);
    assert.ok(finalReset.logs.length >= 4);
    assert.equal(finalReset.logs.join('\n').includes(adminPassword), false);

    // 5. Valid Uninstall after completion succeeds and reaches 100%
    const startUninstallRes = await fetch(`${baseUrl}/api/system/uninstall`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ password: adminPassword, confirmText: 'UNINSTALL' }),
    });
    assert.equal(startUninstallRes.status, 202);

    const uninstallInitial = (await startUninstallRes.json()) as {
      ok: boolean;
      started: boolean;
      action: string;
      status: SystemMaintenanceStatus;
    };
    let finalUninstall: SystemMaintenanceStatus = uninstallInitial.status;
    for (let i = 0; i < 40; i++) {
      const pollRes = await fetch(`${baseUrl}/api/system/maintenance-status`, { headers: { Cookie: adminCookie } });
      assert.equal(pollRes.status, 200);
      finalUninstall = (await pollRes.json()) as SystemMaintenanceStatus;
      if (finalUninstall.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(finalUninstall.action, 'uninstall');
    assert.equal(finalUninstall.status, 'completed');
    assert.equal(finalUninstall.progress, 100);
    assert.equal(finalUninstall.rebooting, true);
    assert.match(finalUninstall.logs.join('\n'), /systemd-run/i);
    assert.equal(finalUninstall.logs.join('\n').includes(adminPassword), false);

    // Ensure admin password was never written into audit/activity logs
    const activityRows = db.db.prepare('SELECT action, details FROM activity_logs').all() as Array<{
      action: string;
      details: string;
    }>;
    assert.ok(activityRows.some((r) => r.action === 'system.reset'));
    assert.ok(activityRows.some((r) => r.action === 'system.uninstall'));
    for (const row of activityRows) {
      assert.equal(row.details.includes(adminPassword), false);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.db.close();
    if (prevHomeRoot === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
    if (prevStatusFile === undefined) delete process.env.MONOLITH_MAINTENANCE_STATUS_FILE;
    else process.env.MONOLITH_MAINTENANCE_STATUS_FILE = prevStatusFile;
    if (prevFast === undefined) delete process.env.MONOLITH_MAINTENANCE_FAST;
    else process.env.MONOLITH_MAINTENANCE_FAST = prevFast;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('deploy/monolith-system-helper reset-system and clean-uninstall preserve user storage & external disks while cleaning MONOLITH targets in isolated rootfs', () => {
  const helperScript = path.resolve(process.cwd(), 'deploy', 'monolith-system-helper');
  const nginxTemplate = path.resolve(process.cwd(), 'deploy', 'nginx-monolith.conf');

  // A. reset-system dry-run in isolated rootfs
  const resetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-reset-rootfs-'));
  try {
    const dbDir = path.join(resetRoot, 'opt', 'monolith-nas', 'database');
    const cfgDir = path.join(resetRoot, 'opt', 'monolith-nas', 'config');
    const logsDir = path.join(resetRoot, 'opt', 'monolith-nas', 'logs');
    const deployDir = path.join(resetRoot, 'opt', 'monolith-nas', 'backend', 'deploy');
    const netDir = path.join(resetRoot, 'etc', 'network', 'interfaces.d');
    const nginxAvail = path.join(resetRoot, 'etc', 'nginx', 'sites-available');
    const userPhoto = path.join(resetRoot, 'srv', 'monolith-storage', 'users', 'alice', 'photo.jpg');
    const extDriveFile = path.join(resetRoot, 'mnt', 'monolith', 'disk1', 'backup.tar');

    for (const d of [dbDir, cfgDir, logsDir, deployDir, netDir, nginxAvail, path.dirname(userPhoto), path.dirname(extDriveFile)]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(dbDir, 'monolith.db'), 'sqlite-data');
    fs.writeFileSync(path.join(dbDir, 'monolith.db-wal'), 'wal-data');
    fs.writeFileSync(path.join(dbDir, 'monolith.db-shm'), 'shm-data');
    fs.writeFileSync(path.join(cfgDir, 'monolith.env'), 'NODE_ENV=production\nPORT=8080\n');
    fs.writeFileSync(path.join(logsDir, 'app.log'), 'old-log');
    fs.writeFileSync(path.join(netDir, 'monolith-lan'), 'auto eth0\n');
    fs.copyFileSync(nginxTemplate, path.join(deployDir, 'nginx-monolith.conf'));
    fs.writeFileSync(path.join(nginxAvail, 'monolith-nas.conf'), 'proxy_pass http://127.0.0.1:8080;\n');
    fs.writeFileSync(userPhoto, 'CRITICAL_USER_PHOTO');
    fs.writeFileSync(extDriveFile, 'CRITICAL_EXTERNAL_BACKUP');

    const dryLog = path.join(resetRoot, 'dry-run.log');
    execFileSync(helperScript, ['reset-system'], {
      env: {
        ...process.env,
        MONOLITH_SYSTEM_DRY_RUN: '1',
        MONOLITH_TEST_ROOTFS: resetRoot,
        MONOLITH_MAINTENANCE_NO_SLEEP: '1',
        MONOLITH_POWER_DRY_RUN_LOG: dryLog,
      },
    });

    // Wiped DB, LAN override, and old logs
    assert.equal(fs.existsSync(path.join(dbDir, 'monolith.db')), false);
    assert.equal(fs.existsSync(path.join(dbDir, 'monolith.db-wal')), false);
    assert.equal(fs.existsSync(path.join(dbDir, 'monolith.db-shm')), false);
    assert.equal(fs.existsSync(path.join(netDir, 'monolith-lan')), false);
    assert.equal(fs.existsSync(path.join(logsDir, 'app.log')), false);

    // Restored defaults (Unix Domain Socket, zero PORT=3000)
    const restoredEnv = fs.readFileSync(path.join(cfgDir, 'monolith.env'), 'utf8');
    assert.match(restoredEnv, /MONOLITH_SOCKET_PATH=\/run\/monolith\/monolith\.sock/);
    assert.doesNotMatch(restoredEnv, /PORT=3000/);
    const restoredNginx = fs.readFileSync(path.join(nginxAvail, 'monolith-nas.conf'), 'utf8');
    assert.match(restoredNginx, /proxy_pass http:\/\/unix:\/run\/monolith\/monolith\.sock:/);
    assert.doesNotMatch(restoredNginx, /127\.0\.0\.1:3000/);

    // Preserved user storage & external drive mount contents
    assert.equal(fs.readFileSync(userPhoto, 'utf8'), 'CRITICAL_USER_PHOTO');
    assert.equal(fs.readFileSync(extDriveFile, 'utf8'), 'CRITICAL_EXTERNAL_BACKUP');

    // Status reached 100% + dry-run scheduled stop & reboot
    const statusJson = JSON.parse(
      fs.readFileSync(path.join(resetRoot, 'tmp', 'monolith-maintenance', 'status.json'), 'utf8')
    ) as SystemMaintenanceStatus;
    assert.equal(statusJson.action, 'reset');
    assert.equal(statusJson.status, 'completed');
    assert.equal(statusJson.progress, 100);
    assert.equal(statusJson.rebooting, true);

    const ops = fs.readFileSync(dryLog, 'utf8').trim().split('\n');
    assert.deepEqual(ops, ['stop:monolith-nas', 'reboot']);
  } finally {
    fs.rmSync(resetRoot, { recursive: true, force: true });
  }

  // B. clean-uninstall dry-run in isolated rootfs
  const uninstallRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-uninstall-rootfs-'));
  try {
    const pathsToRemove = [
      path.join(uninstallRoot, 'etc', 'nginx', 'sites-enabled', 'monolith-nas.conf'),
      path.join(uninstallRoot, 'etc', 'nginx', 'sites-available', 'monolith-nas.conf'),
      path.join(uninstallRoot, 'etc', 'nginx', 'conf.d', 'monolith.conf'),
      path.join(uninstallRoot, 'etc', 'caddy', 'conf.d', 'monolith.caddy'),
      path.join(uninstallRoot, 'etc', 'caddy', 'Caddyfile'),
      path.join(uninstallRoot, 'etc', 'systemd', 'system', 'monolith-nas.service'),
      path.join(uninstallRoot, 'etc', 'systemd', 'system', 'monolith-dhcp-fallback.service'),
      path.join(uninstallRoot, 'etc', 'systemd', 'system', 'monolith-dhcp-fallback.timer'),
      path.join(uninstallRoot, 'etc', 'sudoers.d', 'monolith-storage'),
      path.join(uninstallRoot, 'usr', 'local', 'sbin', 'monolith-storage-helper'),
      path.join(uninstallRoot, 'usr', 'local', 'sbin', 'monolith-system-helper'),
      path.join(uninstallRoot, 'usr', 'local', 'sbin', 'monolith-update-helper'),
      path.join(uninstallRoot, 'usr', 'local', 'sbin', 'monolith-backup-helper'),
      path.join(uninstallRoot, 'usr', 'local', 'sbin', 'monolith-network-helper'),
      path.join(uninstallRoot, 'etc', 'cron.d', 'monolith-backup'),
      path.join(uninstallRoot, 'opt', 'monolith', 'VERSION'),
      path.join(uninstallRoot, 'etc', 'monolith', 'config.json'),
      path.join(uninstallRoot, 'etc', 'monolith-nas', 'network-state.json'),
      path.join(uninstallRoot, 'run', 'monolith', 'monolith.sock'),
      path.join(uninstallRoot, 'opt', 'monolith-nas', 'backend', 'server.ts'),
      path.join(uninstallRoot, 'etc', 'network', 'interfaces.d', 'monolith-lan'),
      path.join(uninstallRoot, 'var', 'log', 'monolith-nas-install.log'),
    ];
    for (const file of pathsToRemove) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, file.endsWith('Caddyfile') ? 'reverse_proxy 127.0.0.1:3000\n' : 'monolith\n');
    }

    const osNginxMain = path.join(uninstallRoot, 'etc', 'nginx', 'nginx.conf');
    const userPhoto = path.join(uninstallRoot, 'srv', 'monolith-storage', 'users', 'alice', 'photo.jpg');
    const extDriveFile = path.join(uninstallRoot, 'mnt', 'monolith', 'disk1', 'backup.tar');
    for (const keepFile of [osNginxMain, userPhoto, extDriveFile]) {
      fs.mkdirSync(path.dirname(keepFile), { recursive: true });
      fs.writeFileSync(keepFile, 'KEEP_INTACT');
    }

    const dryLog = path.join(uninstallRoot, 'dry-run.log');
    execFileSync(helperScript, ['clean-uninstall'], {
      env: {
        ...process.env,
        MONOLITH_SYSTEM_DRY_RUN: '1',
        MONOLITH_TEST_ROOTFS: uninstallRoot,
        MONOLITH_MAINTENANCE_NO_SLEEP: '1',
        MONOLITH_POWER_DRY_RUN_LOG: dryLog,
      },
    });

    for (const removed of pathsToRemove) {
      assert.equal(fs.existsSync(removed), false, `Expected removed: ${removed}`);
    }
    assert.equal(fs.existsSync(path.join(uninstallRoot, 'opt', 'monolith')), false);
    assert.equal(fs.existsSync(path.join(uninstallRoot, 'opt', 'monolith-nas')), false);
    assert.equal(fs.existsSync(path.join(uninstallRoot, 'etc', 'monolith')), false);
    assert.equal(fs.existsSync(path.join(uninstallRoot, 'etc', 'monolith-nas')), false);

    // Strictly preserved OS files & user data
    assert.equal(fs.readFileSync(osNginxMain, 'utf8'), 'KEEP_INTACT');
    assert.equal(fs.readFileSync(userPhoto, 'utf8'), 'KEEP_INTACT');
    assert.equal(fs.readFileSync(extDriveFile, 'utf8'), 'KEEP_INTACT');

    const statusJson = JSON.parse(
      fs.readFileSync(path.join(uninstallRoot, 'tmp', 'monolith-maintenance', 'status.json'), 'utf8')
    ) as SystemMaintenanceStatus;
    assert.equal(statusJson.action, 'uninstall');
    assert.equal(statusJson.status, 'completed');
    assert.equal(statusJson.progress, 100);
    assert.equal(statusJson.rebooting, true);

    const ops = fs.readFileSync(dryLog, 'utf8').trim().split('\n');
    assert.deepEqual(ops, [
      'disable:monolith-nas',
      'disable:nginx',
      'disable:caddy',
      'stop:nginx',
      'stop:caddy',
      'stop:monolith-nas',
      'userdel:monolith',
      'reboot',
    ]);
  } finally {
    fs.rmSync(uninstallRoot, { recursive: true, force: true });
  }
});

test('Prebuilt encrypted Monolith-v1.2.2.monas artifact uses MONOLITH_ENC_V1, upgrades v1.2.1 cleanly, includes dist/, and blocks downgrade against v1.2.2', async () => {
  const pkgPath = path.resolve(process.cwd(), 'Monolith-v1.2.2.monas');
  assert.equal(fs.existsSync(pkgPath), true, 'Expected Monolith-v1.2.2.monas in workspace root');

  const buf = fs.readFileSync(pkgPath);
  assert.equal(buf.subarray(0, 16).equals(MONAS_ENC_MAGIC_BYTES), true);
  assert.throws(() => execFileSync('tar', ['-tzf', pkgPath], { stdio: 'pipe' }));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-v122-pkg-test-'));
  const prevVersionFile = process.env.MONOLITH_VERSION_FILE;
  try {
    const versionFile = path.join(tmpRoot, 'opt-VERSION');
    process.env.MONOLITH_VERSION_FILE = versionFile;

    // 1. Verify v1.2.1 -> v1.2.2 transition succeeds
    fs.writeFileSync(versionFile, '1.2.1\n', 'utf8');
    const extractDir = path.join(tmpRoot, 'extracted');
    const verified = await monasPackageDriver.verifyPackage(pkgPath, extractDir);
    assert.equal(verified.containerFlavor, 'encrypted_v1');
    assert.equal(verified.version, MONOLITH_VERSION);
    assert.equal(verified.version, '1.2.2');
    assert.equal(fs.readFileSync(path.join(extractDir, 'VERSION'), 'utf8').trim(), '1.2.2');
    assert.ok(fs.existsSync(path.join(extractDir, 'dist', 'index.html')));
    assert.ok(fs.existsSync(path.join(extractDir, 'deploy', 'monolith-system-helper')));
    assert.ok(fs.existsSync(path.join(extractDir, 'deploy', 'monolith-backup-helper')));
    assert.ok(fs.existsSync(path.join(extractDir, 'deploy', 'monolith-network-helper')));
    assert.ok(fs.existsSync(path.join(extractDir, 'deploy', 'monolith-docker-helper')));
    const manifestJson = JSON.parse(
      fs.readFileSync(path.join(extractDir, 'manifest.json'), 'utf8')
    ) as { instructions?: string[] };
    const legacyCompatibleOps = new Set([
      'sync_application_tree',
      'install_system_helper',
      'install_storage_helper',
      'install_update_helper',
      'sync_sudoers_policy',
      'update_systemd_unit',
      'build_frontend',
      'restart_service',
    ]);
    assert.ok(Array.isArray(manifestJson.instructions) && manifestJson.instructions.length > 0);
    for (const op of manifestJson.instructions) {
      assert.equal(
        legacyCompatibleOps.has(op),
        true,
        `Unexpected non-backward-compatible manifest instruction: ${op}`
      );
    }

    // 2. Same-version reinstall rejected once host is on v1.2.2
    fs.writeFileSync(versionFile, '1.2.2\n', 'utf8');
    await assert.rejects(
      () => monasPackageDriver.verifyPackage(pkgPath, path.join(tmpRoot, 'reinstall-blocked')),
      /Anti-downgrade rejection/i
    );
  } finally {
    if (prevVersionFile === undefined) delete process.env.MONOLITH_VERSION_FILE;
    else process.env.MONOLITH_VERSION_FILE = prevVersionFile;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
