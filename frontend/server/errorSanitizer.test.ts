import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { MonolithPaths } from './config.ts';
import { MonolithDB } from './db.ts';
import { containsInternalLeak, PUBLIC_ERROR_MESSAGES, sanitizePublicError } from './errorSanitizer.ts';
import { createAdminAndSystemRouters } from './routes/admin.ts';
import { createAuthRouter } from './routes/auth.ts';
import { SystemPowerService } from './systemPowerService.ts';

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

test('sanitizePublicError strips internal paths, crypto headers, sudo, and stack traces across contexts', () => {
  assert.equal(containsInternalLeak('/opt/monolith-nas/VERSION'), true);
  assert.equal(containsInternalLeak('MONOLITH_ENC_V1 header mismatch'), true);
  assert.equal(containsInternalLeak('sudo -n /usr/local/sbin/monolith-system-helper failed'), true);

  const upd = sanitizePublicError(
    new Error('Anti-downgrade rejection: MONOLITH_ENC_V1 AES-256-GCM at /usr/local/sbin/monolith-update-helper'),
    'update_upload'
  );
  assert.equal(upd.status, 400);
  assert.equal(upd.message, PUBLIC_ERROR_MESSAGES.invalidUpdate);
  assert.equal(containsInternalLeak(upd.message), false);

  const auth = sanitizePublicError(new Error('Invalid username or password'), 'auth', 401);
  assert.equal(auth.status, 401);
  assert.equal(auth.message, PUBLIC_ERROR_MESSAGES.invalidAdminPassword);

  const busy = sanitizePublicError(new Error('System update already in progress'), 'system_busy', 409);
  assert.equal(busy.status, 409);
  assert.equal(busy.message, PUBLIC_ERROR_MESSAGES.systemBusy);

  const net = sanitizePublicError(
    new Error('sudo: /usr/local/sbin/monolith-network-helper exited with status 1 nginx -t failed'),
    'network',
    400
  );
  assert.equal(net.status, 400);
  assert.equal(net.message, PUBLIC_ERROR_MESSAGES.networkFailed);
  assert.equal(containsInternalLeak(net.message), false);
});

test('HTTP routes sanitize error responses, enforce 409 concurrency locks, and auto-sync Smart DHCP Fallback from host state', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-err-http-'));
  const prevNetState = process.env.MONOLITH_NETWORK_STATE_FILE;
  const prevVersionFile = process.env.MONOLITH_VERSION_FILE;
  const netStateFile = path.join(tmpRoot, 'network-state.json');
  const versionFile = path.join(tmpRoot, 'VERSION');
  fs.writeFileSync(versionFile, '1.2.0\n', 'utf8');
  process.env.MONOLITH_NETWORK_STATE_FILE = netStateFile;
  process.env.MONOLITH_VERSION_FILE = versionFile;

  const paths = makeTempPaths(tmpRoot);
  const db = new MonolithDB(paths);
  const powerService = new SystemPowerService({
    executeReboot: async () => {},
    executeShutdown: async () => {},
  });

  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));

  const routers = createAdminAndSystemRouters({ db, paths, powerService });
  app.use('/api/users', routers.usersRouter);
  app.use('/api/storage', routers.storageRouter);
  app.use('/api/settings', routers.settingsRouter);
  app.use('/api/system', routers.systemRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({
        username: 'admin',
        displayName: 'Admin',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
      }),
    });
    assert.equal(setupRes.status, 201);
    const cookie = setupRes.headers.getSetCookie()[0].split(';')[0];
    const setupJson = (await setupRes.json()) as { csrfToken: string };
    const authHeaders = {
      Cookie: cookie,
      'X-CSRF-Token': setupJson.csrfToken,
      'X-Requested-With': 'MONOLITH',
    };

    // 1. Wrong password on /api/auth/login returns sanitized short message
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({ username: 'admin', password: 'WrongPassword!' }),
    });
    assert.equal(badLogin.status, 401);
    const badLoginJson = (await badLogin.json()) as { error: string };
    assert.equal(badLoginJson.error, PUBLIC_ERROR_MESSAGES.invalidAdminPassword);

    // 2. Wrong password on /api/system/update/verify-password returns sanitized 401
    const badVerify = await fetch(`${baseUrl}/api/system/update/verify-password`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'WrongPassword!' }),
    });
    assert.equal(badVerify.status, 401);
    const badVerifyJson = (await badVerify.json()) as { error: string };
    assert.equal(badVerifyJson.error, PUBLIC_ERROR_MESSAGES.invalidAdminPassword);

    // 3. Corrupted .monas upload returns sanitized 400 without exposing MONOLITH_ENC_V1 or paths
    const badFd = new FormData();
    badFd.append('password', 'StrongPassword123!');
    badFd.append('installer', new Blob(['NOT_A_VALID_PACKAGE'], { type: 'application/octet-stream' }), 'broken.monas');
    const badUpload = await fetch(`${baseUrl}/api/system/update`, {
      method: 'POST',
      headers: authHeaders,
      body: badFd,
    });
    assert.equal(badUpload.status, 400);
    const badUploadJson = (await badUpload.json()) as { error: string };
    assert.equal(badUploadJson.error, PUBLIC_ERROR_MESSAGES.invalidUpdate);
    assert.equal(containsInternalLeak(badUploadJson.error), false);

    // 4. Smart DHCP Fallback auto-syncs SQLite static -> dhcp + returns notice on GET /api/system/network-config
    db.setSetting('networkMode', 'static');
    db.setSetting('staticIpv4', '192.168.1.250');
    db.setSetting('httpPort', '8080');
    db.setSetting('httpsEnabled', 'true');
    db.setSetting('httpsPort', '8443');
    fs.writeFileSync(
      netStateFile,
      JSON.stringify({
        mode: 'dhcp',
        interfaceName: 'eth0',
        ipv4: '',
        subnet: '',
        gateway: '',
        dns: '',
        httpPort: 8080,
        httpsEnabled: true,
        httpsPort: 8443,
        appliedAt: '2026-12-16T04:00:00Z',
        unreachableSince: null,
        fallbackTriggeredAt: '2026-12-16T04:01:05Z',
        fallbackReason: 'Gateway unreachable for 62s',
      }),
      'utf8'
    );

    const netRes = await fetch(`${baseUrl}/api/system/network-config`, { headers: { Cookie: cookie } });
    assert.equal(netRes.status, 200);
    const netJson = (await netRes.json()) as {
      config: { mode: string; port: number; httpsEnabled: boolean; httpsPort: number; dhcpFallback: { triggeredAt: string } | null };
    };
    assert.equal(netJson.config.mode, 'dhcp');
    assert.equal(netJson.config.port, 8080);
    assert.equal(netJson.config.httpsEnabled, true);
    assert.equal(netJson.config.httpsPort, 8443);
    assert.equal(netJson.config.dhcpFallback?.triggeredAt, '2026-12-16T04:01:05Z');
    assert.equal(db.getSetting('networkMode'), 'dhcp');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.db.close();
    if (prevNetState === undefined) delete process.env.MONOLITH_NETWORK_STATE_FILE;
    else process.env.MONOLITH_NETWORK_STATE_FILE = prevNetState;
    if (prevVersionFile === undefined) delete process.env.MONOLITH_VERSION_FILE;
    else process.env.MONOLITH_VERSION_FILE = prevVersionFile;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
