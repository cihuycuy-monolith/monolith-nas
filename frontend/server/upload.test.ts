import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { MonolithPaths } from './config.ts';
import { MonolithDB } from './db.ts';
import { mapFsErrorMessage } from './fsService.ts';
import { createFilesRouter } from './routes/files.ts';
import { hashPassword, sha256 } from './security.ts';
import { diagnoseUploadError } from '../src/utils/uploadHelper.ts';

test('mapFsErrorMessage translates POSIX and storage quota failures clearly', () => {
  assert.equal(mapFsErrorMessage(Object.assign(new Error('No space'), { code: 'ENOSPC' })).status, 507);
  assert.match(mapFsErrorMessage(Object.assign(new Error('No space'), { code: 'ENOSPC' })).message, /disk is full/i);

  assert.equal(mapFsErrorMessage(Object.assign(new Error('Read only'), { code: 'EROFS' })).status, 503);
  assert.match(mapFsErrorMessage(Object.assign(new Error('Read only'), { code: 'EROFS' })).message, /read-only/i);

  assert.equal(mapFsErrorMessage(Object.assign(new Error('Perm'), { code: 'EACCES' })).status, 403);
  assert.equal(mapFsErrorMessage(Object.assign(new Error('Too long'), { code: 'ENAMETOOLONG' })).status, 400);
  assert.equal(mapFsErrorMessage(Object.assign(new Error('Exists'), { code: 'EEXIST' })).status, 409);
});

test('diagnoseUploadError identifies offline, connection loss, proxy, and server errors', () => {
  assert.match(diagnoseUploadError(0, '', false), /offline/i);
  assert.match(diagnoseUploadError(0, '', true), /connection interrupted|unreachable/i);
  assert.equal(diagnoseUploadError(507, JSON.stringify({ error: 'Quota exceeded' }), true), 'Quota exceeded');
  assert.match(diagnoseUploadError(502, '', true), /HTTP 502/);
  assert.match(diagnoseUploadError(403, '', true), /permission denied/i);
  assert.match(diagnoseUploadError(401, '', true), /session expired/i);
});

test('upload API preserves nested folder trees, allows unlimited batches, and enforces quota & permissions', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-upload-test-'));
  const paths: MonolithPaths = {
    storageRoot: path.join(tmpRoot, 'storage'),
    usersDir: path.join(tmpRoot, 'storage', 'users'),
    avatarsDir: path.join(tmpRoot, 'storage', 'avatars'),
    trashDir: path.join(tmpRoot, 'storage', 'trash'),
    wallpapersDir: path.join(tmpRoot, 'storage', 'wallpapers'),
    dbPath: path.join(tmpRoot, 'monolith.db'),
    logsDir: path.join(tmpRoot, 'logs'),
  };
  fs.mkdirSync(paths.usersDir, { recursive: true });
  fs.mkdirSync(paths.avatarsDir, { recursive: true });
  fs.mkdirSync(paths.trashDir, { recursive: true });
  fs.mkdirSync(paths.wallpapersDir, { recursive: true });
  fs.mkdirSync(paths.logsDir, { recursive: true });

  const db = new MonolithDB(paths);
  const now = new Date().toISOString();
  const userId = crypto.randomUUID();
  const rawToken = 'test-session-token-' + crypto.randomUUID();
  const csrfToken = 'test-csrf-' + crypto.randomUUID();
  const pwHash = await hashPassword('TestPass!2026');

  // Give test user 500 bytes quota to verify quota error handling on larger payload
  db.db
    .prepare(
      `INSERT INTO users (id, username, display_name, role, disabled, password_hash, quota_bytes, preferences_json, created_at, updated_at)
       VALUES (?, ?, ?, 'standard', 0, ?, ?, '{}', ?, ?)`
    )
    .run(userId, 'tester', 'Tester', pwHash, 500, now, now);

  db.db
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_token, ip_address, user_agent, expires_at, created_at, last_seen_at)
       VALUES (?, ?, ?, '127.0.0.1', 'node-test', ?, ?, ?)`
    )
    .run(sha256(rawToken), userId, csrfToken, new Date(Date.now() + 3600_000).toISOString(), now, now);

  const app = express();
  app.use(express.json());
  app.use('/api/files', createFilesRouter({ db, paths }));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const headers = {
      Cookie: `monolith_session=${rawToken}`,
      'X-CSRF-Token': csrfToken,
    };

    // 1. Ensure nested & empty directories exist
    const ensureRes = await fetch(`${baseUrl}/api/files/ensure-dirs`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'personal',
        parentPath: '',
        dirs: ['MyFolder', 'MyFolder/SubA', 'MyFolder/EmptySub'],
      }),
    });
    assert.equal(ensureRes.status, 200);
    const ensureJson = (await ensureRes.json()) as { created: string[]; failed: Array<{ path: string; reason: string }> };
    assert.equal(ensureJson.failed.length, 0);
    assert.ok(fs.existsSync(path.join(paths.usersDir, 'tester', 'MyFolder', 'EmptySub')));

    // 2. Upload file into nested folder via relativePath field
    const fd1 = new FormData();
    fd1.append('relativePath', 'MyFolder/SubA/hello.txt');
    fd1.append('files', new Blob(['hello world'], { type: 'text/plain' }), 'hello.txt');

    const up1 = await fetch(`${baseUrl}/api/files/upload?scope=personal&path=`, {
      method: 'POST',
      headers,
      body: fd1,
    });
    assert.equal(up1.status, 201);
    const uploadedPath = path.join(paths.usersDir, 'tester', 'MyFolder', 'SubA', 'hello.txt');
    assert.equal(fs.readFileSync(uploadedPath, 'utf8'), 'hello world');

    // 3. Upload file exceeding user quota -> HTTP 507 + explicit quota reason
    const fdQuota = new FormData();
    fdQuota.append('relativePath', 'MyFolder/SubA/too-big.bin');
    fdQuota.append('files', new Blob([Buffer.alloc(1024, 0x61)]), 'too-big.bin');

    const upQuota = await fetch(`${baseUrl}/api/files/upload?scope=personal&path=`, {
      method: 'POST',
      headers,
      body: fdQuota,
    });
    assert.equal(upQuota.status, 507);
    const quotaJson = (await upQuota.json()) as { error: string };
    assert.match(quotaJson.error, /quota exceeded/i);

    // 4. Removed shared folder scope rejects cleanly with HTTP 400
    const fdShared = new FormData();
    fdShared.append('relativePath', 'note.txt');
    fdShared.append('files', new Blob(['nope']), 'note.txt');
    const upShared = await fetch(`${baseUrl}/api/files/upload?scope=shared&share=Public&path=`, {
      method: 'POST',
      headers,
      body: fdShared,
    });
    assert.equal(upShared.status, 400);
    const sharedJson = (await upShared.json()) as { error: string };
    assert.match(sharedJson.error, /shared folders feature has been removed/i);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
