import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { MonolithPaths } from './config.ts';
import {
  bindHttpServer,
  cleanupUnixSocket,
  DEFAULT_UNIX_SOCKET_PATH,
  resolveServerListenTarget,
} from './socketServer.ts';

function makeDummyPaths(overrides: Partial<MonolithPaths> = {}): MonolithPaths {
  return {
    storageRoot: '/tmp/monolith-test-storage',
    usersDir: '/tmp/monolith-test-storage/users',
    avatarsDir: '/tmp/monolith-test-storage/avatars',
    trashDir: '/tmp/monolith-test-storage/trash',
    wallpapersDir: '/tmp/monolith-test-storage/wallpapers',
    dbPath: '/tmp/monolith-test-db/monolith.db',
    logsDir: '/tmp/monolith-test-logs',
    ...overrides,
  };
}

test('resolveServerListenTarget binds Unix Domain Socket on Debian host / explicit socket and keeps TCP 3000 only in non-installed preview mode', () => {
  const hostTarget = resolveServerListenTarget(makeDummyPaths(), { MONOLITH_INSTALLED: '1' });
  assert.deepEqual(hostTarget, { mode: 'unix', socketPath: DEFAULT_UNIX_SOCKET_PATH });

  const explicitTarget = resolveServerListenTarget(makeDummyPaths(), {
    MONOLITH_SOCKET_PATH: '/tmp/custom-monolith.sock',
  });
  assert.deepEqual(explicitTarget, { mode: 'unix', socketPath: '/tmp/custom-monolith.sock' });

  const optInstalledTarget = resolveServerListenTarget(
    makeDummyPaths({ dbPath: '/opt/monolith-nas/database/monolith.db' }),
    {}
  );
  assert.deepEqual(optInstalledTarget, { mode: 'unix', socketPath: DEFAULT_UNIX_SOCKET_PATH });

  const previewTarget = resolveServerListenTarget(makeDummyPaths(), {});
  assert.deepEqual(previewTarget, { mode: 'tcp', host: '0.0.0.0', port: 3000 });
});

test('bindHttpServer binds HTTP server cleanly to a Unix Domain Socket, removes stale socket files, serves HTTP, and cleans up on close', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-sock-srv-'));
  const socketPath = path.join(tmpDir, 'run', 'monolith.sock');
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  // Simulate stale leftover socket file from prior ungraceful exit
  fs.writeFileSync(socketPath, 'stale', 'utf8');

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });

  const target = resolveServerListenTarget(makeDummyPaths(), { MONOLITH_SOCKET_PATH: socketPath });
  try {
    await bindHttpServer(server, target);
    const addr = server.address();
    assert.equal(addr, socketPath);
    assert.equal(fs.lstatSync(socketPath).isSocket(), true);

    const body = await new Promise<string>((resolve, reject) => {
      const req = http.request({ socketPath, path: '/api/health', method: 'GET' }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      });
      req.on('error', reject);
      req.end();
    });
    assert.deepEqual(JSON.parse(body), { ok: true, url: '/api/health' });

    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupUnixSocket(target);
    assert.equal(fs.existsSync(socketPath), false);
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
