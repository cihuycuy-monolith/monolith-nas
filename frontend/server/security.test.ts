import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  getInstallerFilename,
  getMonasPackageFilename,
  incrementMonolithVersion,
  isInstalledInstance,
  MONOLITH_VERSION,
  type MonolithPaths,
} from './config.ts';
import { MonolithDB } from './db.ts';
import { containsInternalLeak, PUBLIC_ERROR_MESSAGES } from './errorSanitizer.ts';
import { createAdminAndSystemRouters } from './routes/admin.ts';
import { createAuthRouter } from './routes/auth.ts';
import {
  checkRateLimit,
  hashPassword,
  parseHostAndPort,
  resetRateLimit,
  resolveSafePath,
  sanitizeFilename,
  sanitizeRelativeUploadPath,
  validatePasswordStrength,
  validateUsername,
  verifyPassword,
  verifyRequestOrigin,
} from './security.ts';

test('scrypt password hashing and verification', async () => {
  const hash = await hashPassword('Monolith!2026');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(await verifyPassword('Monolith!2026', hash), true);
  assert.equal(await verifyPassword('WrongPass!2026', hash), false);
});

test('username and password policy validation', () => {
  assert.equal(validateUsername('admin_01'), true);
  assert.equal(validateUsername('a'), false);
  assert.equal(validateUsername('bad/user'), false);
  assert.equal(validatePasswordStrength('short'), 'Password must be at least 8 characters long.');
  assert.equal(validatePasswordStrength('valid-strong-pass'), null);
});

test('sanitizeFilename blocks traversal and invalid separators', () => {
  assert.equal(sanitizeFilename('  report.pdf  '), 'report.pdf');
  assert.throws(() => sanitizeFilename('..'));
  assert.throws(() => sanitizeFilename('.'));
  assert.throws(() => sanitizeFilename('foo/bar'));
  assert.throws(() => sanitizeFilename('foo\\bar'));
});

test('sanitizeRelativeUploadPath preserves nested folder paths and rejects traversal', () => {
  assert.equal(sanitizeRelativeUploadPath('/Photos/2026/Summer/img.jpg'), 'Photos/2026/Summer/img.jpg');
  assert.equal(sanitizeRelativeUploadPath('Projects\\Docs\\notes.md'), 'Projects/Docs/notes.md');
  assert.throws(() => sanitizeRelativeUploadPath(''));
  assert.throws(() => sanitizeRelativeUploadPath('///'));
  assert.throws(() => sanitizeRelativeUploadPath('Photos/../secret.txt'));
  assert.throws(() => sanitizeRelativeUploadPath('Photos/./secret.txt'));
  assert.throws(() => sanitizeRelativeUploadPath('Photos/bad:name.txt'));
  assert.throws(() => sanitizeRelativeUploadPath('Photos/bad\0name.txt'));
});

test('resolveSafePath enforces strict storage root confinement', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-test-'));
  try {
    const inside = resolveSafePath(tmpBase, 'docs/2026/notes.md');
    assert.ok(inside.startsWith(tmpBase + path.sep));
    assert.throws(() => resolveSafePath(tmpBase, '../etc/passwd'));
    assert.throws(() => resolveSafePath(tmpBase, 'docs/../../etc/passwd'));
    assert.throws(() => resolveSafePath(tmpBase, 'bad\0path'));

    // Symlink escape test
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-outside-'));
    const linkPath = path.join(tmpBase, 'escape-link');
    fs.symlinkSync(outsideDir, linkPath);
    assert.throws(() => resolveSafePath(tmpBase, 'escape-link/secret.txt'));
    fs.rmSync(outsideDir, { recursive: true, force: true });
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('rate limiter blocks after threshold and resets cleanly', () => {
  const key = 'test-ip-1';
  resetRateLimit(key);
  assert.equal(checkRateLimit(key, 3, 60000).allowed, true);
  assert.equal(checkRateLimit(key, 3, 60000).allowed, true);
  assert.equal(checkRateLimit(key, 3, 60000).allowed, true);
  const blocked = checkRateLimit(key, 3, 60000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);
  resetRateLimit(key);
});

test('isInstalledInstance detects installed Debian host vs workspace', () => {
  const prev = process.env.MONOLITH_INSTALLED;
  try {
    delete process.env.MONOLITH_INSTALLED;
    const basePaths: MonolithPaths = {
      storageRoot: '/tmp/workspace/data/monolith-storage',
      usersDir: '/tmp/workspace/data/monolith-storage/users',
      avatarsDir: '/tmp/workspace/data/monolith-storage/avatars',
      trashDir: '/tmp/workspace/data/monolith-storage/trash',
      wallpapersDir: '/tmp/workspace/data/monolith-storage/wallpapers',
      dbPath: '/tmp/workspace/data/monolith.db',
      logsDir: '/tmp/workspace/data/logs',
    };
    assert.equal(isInstalledInstance(basePaths), false);
    assert.equal(isInstalledInstance({ ...basePaths, storageRoot: '/srv/monolith-storage' }), true);
    assert.equal(isInstalledInstance({ ...basePaths, dbPath: '/opt/monolith-nas/database/monolith.db' }), true);

    process.env.MONOLITH_INSTALLED = '1';
    assert.equal(isInstalledInstance(basePaths), true);
  } finally {
    if (prev === undefined) {
      delete process.env.MONOLITH_INSTALLED;
    } else {
      process.env.MONOLITH_INSTALLED = prev;
    }
  }
});

test('MONOLITH version increments from 1.1.0 -> ... -> 1.2.0 -> 1.2.1 -> 1.2.2, and formats installer filename', () => {
  assert.equal(MONOLITH_VERSION, '1.2.2');
  assert.equal(incrementMonolithVersion('1.1.0'), '1.1.1');
  assert.equal(incrementMonolithVersion('1.1.1'), '1.1.2');
  assert.equal(incrementMonolithVersion('1.1.2'), '1.1.3');
  assert.equal(incrementMonolithVersion('1.1.3'), '1.1.4');
  assert.equal(incrementMonolithVersion('1.1.4'), '1.1.5');
  assert.equal(incrementMonolithVersion('1.1.5'), '1.1.6');
  assert.equal(incrementMonolithVersion('1.1.6'), '1.1.7');
  assert.equal(incrementMonolithVersion('1.1.7'), '1.1.8');
  assert.equal(incrementMonolithVersion('1.1.8'), '1.1.9');
  assert.equal(incrementMonolithVersion('1.1.9'), '1.2.0');
  assert.equal(incrementMonolithVersion('1.2.0'), '1.2.1');
  assert.equal(incrementMonolithVersion('1.2.1'), '1.2.2');
  assert.equal(incrementMonolithVersion('1.9.9'), '2.0.0');
  assert.equal(getInstallerFilename('1.1.7'), 'Monolith v1.1.7.sh');
  assert.equal(getInstallerFilename('1.2.2'), 'Monolith v1.2.2.sh');
  assert.equal(getMonasPackageFilename('1.1.8'), 'Monolith-v1.1.8.monas');
  assert.equal(getMonasPackageFilename('1.2.2'), 'Monolith-v1.2.2.monas');
});

test('profile photo upload validates PNG/JPG/WEBP magic bytes, serves avatar, enforces admin RBAC, and deletes cleanly', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-avatar-test-'));
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  const fakeHomeRoot = path.join(tmpRoot, 'linux-home');
  fs.mkdirSync(fakeHomeRoot, { recursive: true });
  process.env.MONOLITH_SYSTEM_HOME_ROOT = fakeHomeRoot;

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
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));
  const adminRouters = createAdminAndSystemRouters({ db, paths });
  app.use('/api/users', adminRouters.usersRouter);
  app.use('/api/settings', adminRouters.settingsRouter);
  app.use('/api/system', adminRouters.systemRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Setup master admin
    const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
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
    assert.equal(setupRes.status, 201);
    const adminCookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];
    const setupJson = (await setupRes.json()) as { csrfToken: string; user: { id: string } };
    const adminHeaders = {
      Cookie: adminCookie,
      'X-CSRF-Token': setupJson.csrfToken,
      'X-Requested-With': 'MONOLITH',
    };

    // 1. Reject forged PNG (text bytes with .png extension)
    const fakeFd = new FormData();
    fakeFd.append('avatar', new Blob(['not-a-png'], { type: 'image/png' }), 'fake.png');
    const badRes = await fetch(`${baseUrl}/api/users/me/avatar`, {
      method: 'POST',
      headers: adminHeaders,
      body: fakeFd,
    });
    assert.equal(badRes.status, 400);

    // 2. Accept valid 1x1 PNG
    const validPng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );
    const goodFd = new FormData();
    goodFd.append('avatar', new Blob([validPng], { type: 'image/png' }), 'photo.png');
    const okRes = await fetch(`${baseUrl}/api/users/me/avatar`, {
      method: 'POST',
      headers: adminHeaders,
      body: goodFd,
    });
    assert.equal(okRes.status, 201);
    const okJson = (await okRes.json()) as { user: { avatarUrl: string | null } };
    assert.ok(okJson.user.avatarUrl?.startsWith(`/api/users/avatar/${setupJson.user.id}?v=`));

    // Fetch avatar image back
    const imgRes = await fetch(`${baseUrl}${okJson.user.avatarUrl}`, { headers: { Cookie: adminCookie } });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    const bytes = Buffer.from(await imgRes.arrayBuffer());
    assert.equal(bytes.equals(validPng), true);

    // 3. Create standard user & verify standard user cannot overwrite admin avatar
    const createStd = await fetch(`${baseUrl}/api/users/create`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'member', displayName: 'Member', password: 'StrongPassword123!', role: 'standard' }),
    });
    assert.equal(createStd.status, 201);

    const loginStd = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({ username: 'member', password: 'StrongPassword123!' }),
    });
    assert.equal(loginStd.status, 200);
    const stdCookie = (loginStd.headers.get('set-cookie') || '').split(';')[0];
    const stdJson = (await loginStd.json()) as { csrfToken: string };
    const forbidFd = new FormData();
    forbidFd.append('avatar', new Blob([validPng], { type: 'image/png' }), 'hack.png');
    const forbidRes = await fetch(`${baseUrl}/api/users/${setupJson.user.id}/avatar`, {
      method: 'POST',
      headers: { Cookie: stdCookie, 'X-CSRF-Token': stdJson.csrfToken, 'X-Requested-With': 'MONOLITH' },
      body: forbidFd,
    });
    assert.equal(forbidRes.status, 403);

    // 4. Standard user can update own displayName but gets 403 on admin network/system endpoints
    const stdHeaders = {
      Cookie: stdCookie,
      'X-CSRF-Token': stdJson.csrfToken,
      'X-Requested-With': 'MONOLITH',
      'Content-Type': 'application/json',
    };
    const profileRes = await fetch(`${baseUrl}/api/users/me/profile`, {
      method: 'PATCH',
      headers: stdHeaders,
      body: JSON.stringify({ displayName: 'Member Baru' }),
    });
    assert.equal(profileRes.status, 200);
    const profileJson = (await profileRes.json()) as { user: { displayName: string } };
    assert.equal(profileJson.user.displayName, 'Member Baru');

    const netReadStd = await fetch(`${baseUrl}/api/system/network-config`, {
      headers: { Cookie: stdCookie },
    });
    assert.equal(netReadStd.status, 200);

    const netWriteStd = await fetch(`${baseUrl}/api/system/network-config`, {
      method: 'PATCH',
      headers: stdHeaders,
      body: JSON.stringify({ mode: 'dhcp', port: 8080 }),
    });
    assert.equal(netWriteStd.status, 403);

    // 5. Admin updates network config (static + port) and supported language 'id'
    const netWriteAdmin = await fetch(`${baseUrl}/api/system/network-config`, {
      method: 'PATCH',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'static',
        ipv4: '192.168.50.10',
        subnet: '255.255.255.0',
        gateway: '192.168.50.1',
        dns: '1.1.1.1, 8.8.8.8',
        port: 8080,
      }),
    });
    assert.equal(netWriteAdmin.status, 200);
    const netJson = (await netWriteAdmin.json()) as { config: { mode: string; ipv4: string; port: number } };
    assert.equal(netJson.config.mode, 'static');
    assert.equal(netJson.config.ipv4, '192.168.50.10');
    assert.equal(netJson.config.port, 8080);

    const langOk = await fetch(`${baseUrl}/api/settings/system`, {
      method: 'PATCH',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'id' }),
    });
    assert.equal(langOk.status, 200);

    const langReject = await fetch(`${baseUrl}/api/settings/system`, {
      method: 'PATCH',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'en-GB' }),
    });
    assert.equal(langReject.status, 400);

    // 6. Delete own avatar removes avatarUrl
    const delRes = await fetch(`${baseUrl}/api/users/me/avatar`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { user: { avatarUrl: string | null } };
    assert.equal(delJson.user.avatarUrl, null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.db.close();
    if (prevHomeRoot === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('verifyRequestOrigin and auth setup/login accept custom ports, X-Forwarded-Host, default port normalization, IPv6, and reject mismatches cleanly', async () => {
  assert.deepEqual(parseHostAndPort('192.168.1.50:2254', '80'), { hostname: '192.168.1.50', port: '2254' });
  assert.deepEqual(parseHostAndPort('[::1]:8080, proxy.local', '80'), { hostname: '::1', port: '8080' });
  assert.equal(parseHostAndPort('bad host/path', '80'), null);

  const mockReq = (headers: Record<string, string>) => ({ headers } as unknown as express.Request);

  // Custom port with Host or X-Forwarded-Host
  assert.equal(
    verifyRequestOrigin(mockReq({ origin: 'http://192.168.1.50:2254', host: '192.168.1.50:2254' })),
    true
  );
  assert.equal(
    verifyRequestOrigin(
      mockReq({
        origin: 'http://192.168.1.50:2254',
        host: '192.168.1.50',
        'x-forwarded-host': '192.168.1.50:2254',
        'x-forwarded-proto': 'http',
      })
    ),
    true
  );

  // Default port normalization for HTTP (:80) and HTTPS (:443)
  assert.equal(
    verifyRequestOrigin(mockReq({ origin: 'http://example.local:80', host: 'example.local' })),
    true
  );
  assert.equal(
    verifyRequestOrigin(
      mockReq({
        origin: 'https://example.local:443',
        host: 'example.local',
        'x-forwarded-proto': 'https',
      })
    ),
    true
  );

  // IPv6 host + port
  assert.equal(
    verifyRequestOrigin(mockReq({ origin: 'http://[::1]:8080', host: '[::1]:8080' })),
    true
  );

  // Mismatches rejected
  assert.equal(
    verifyRequestOrigin(mockReq({ origin: 'http://192.168.1.50:2254', host: '192.168.1.50:8080' })),
    false
  );
  assert.equal(
    verifyRequestOrigin(
      mockReq({
        origin: 'http://example.local',
        host: 'example.local',
        'x-forwarded-proto': 'https',
      })
    ),
    false
  );
  assert.equal(
    verifyRequestOrigin(mockReq({ origin: 'http://evil.local:2254', host: '192.168.1.50:2254' })),
    false
  );

  // HTTP integration against /api/auth/setup & /api/auth/login
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-origin-auth-'));
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  const fakeHomeRoot = path.join(tmpRoot, 'linux-home');
  fs.mkdirSync(fakeHomeRoot, { recursive: true });
  process.env.MONOLITH_SYSTEM_HOME_ROOT = fakeHomeRoot;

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
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'MONOLITH',
        Origin: 'http://192.168.1.50:2254',
        'X-Forwarded-Host': '192.168.1.50:2254',
        'X-Forwarded-Proto': 'http',
      },
      body: JSON.stringify({
        username: 'admin',
        displayName: 'Admin',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
        systemName: 'MONOLITH',
      }),
    });
    assert.equal(setupRes.status, 201);

    const loginOk = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'MONOLITH',
        Origin: 'http://192.168.1.50:2254',
        'X-Forwarded-Host': '192.168.1.50:2254',
        'X-Forwarded-Proto': 'http',
      },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!' }),
    });
    assert.equal(loginOk.status, 200);

    const loginMismatch = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'MONOLITH',
        Origin: 'http://192.168.1.50:9999',
        'X-Forwarded-Host': '192.168.1.50:2254',
        'X-Forwarded-Proto': 'http',
      },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!' }),
    });
    assert.equal(loginMismatch.status, 403);
    const mismatchJson = (await loginMismatch.json()) as { error: string };
    assert.equal(mismatchJson.error, PUBLIC_ERROR_MESSAGES.invalidOrigin);
    assert.equal(containsInternalLeak(mismatchJson.error), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.db.close();
    if (prevHomeRoot === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
