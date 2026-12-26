import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MONOLITH_VERSION } from './config.ts';
import { applyExtractedUpdate, parseAndVerifyInstallerScript } from './systemUpdater.ts';

function buildTestInstaller(tmpRoot: string, opts: { extraEntries?: boolean; traversalEntry?: boolean } = {}): string {
  const pkgDir = path.join(tmpRoot, 'pkg');
  fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, 'server'), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, 'public'), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, 'deploy'), { recursive: true });

  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'monolith-nas', version: '1.2.0' }));
  fs.writeFileSync(path.join(pkgDir, 'server.ts'), 'console.log("updated server");\n');
  fs.writeFileSync(path.join(pkgDir, 'install.sh'), '#!/usr/bin/env bash\n');
  fs.writeFileSync(path.join(pkgDir, 'src', 'App.tsx'), 'export default function App() { return null; }\n');
  fs.writeFileSync(path.join(pkgDir, 'server', 'config.ts'), "export const MONOLITH_VERSION = '1.2.0';\n");

  const tarPath = path.join(tmpRoot, 'archive.tar.gz');
  if (opts.traversalEntry) {
    const outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'evil.txt'), 'evil');
    execFileSync('tar', ['-P', '-czf', tarPath, '-C', pkgDir, '.', '../outside/evil.txt']);
  } else {
    execFileSync('tar', ['-czf', tarPath, '-C', pkgDir, '.']);
  }

  const b64 = fs.readFileSync(tarPath).toString('base64');
  const scriptPath = path.join(tmpRoot, 'monolith-nas-installer.sh');
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash\nset -euo pipefail\necho ok\n__MONOLITH_ARCHIVE_BELOW__\n${b64}\n`,
    'utf8'
  );
  return scriptPath;
}

function makeFakeRepoFixture(srcRepo: string, version: string) {
  fs.mkdirSync(path.join(srcRepo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, 'server', 'updates'), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, 'public'), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, 'scripts'), { recursive: true });

  fs.writeFileSync(path.join(srcRepo, 'VERSION'), `${version}\n`);
  fs.writeFileSync(
    path.join(srcRepo, 'package.json'),
    JSON.stringify({ name: 'monolith-nas', version }, null, 2)
  );
  fs.writeFileSync(path.join(srcRepo, 'server.ts'), `// v${version} server entry\n`);
  fs.writeFileSync(path.join(srcRepo, 'install.sh'), '#!/usr/bin/env bash\n');
  fs.writeFileSync(path.join(srcRepo, 'index.html'), '<!doctype html><title>MONOLITH NAS</title>\n');
  fs.writeFileSync(path.join(srcRepo, 'tsconfig.json'), '{}');
  fs.writeFileSync(path.join(srcRepo, 'vite.config.ts'), 'export default {};\n');
  fs.writeFileSync(path.join(srcRepo, 'metadata.json'), '{}');
  fs.writeFileSync(path.join(srcRepo, '.env.example'), '');
  fs.writeFileSync(path.join(srcRepo, 'src', 'App.tsx'), 'export default function App() { return null; }\n');
  fs.writeFileSync(path.join(srcRepo, 'server', 'config.ts'), `export const MONOLITH_VERSION = '${version}';\n`);
  fs.writeFileSync(path.join(srcRepo, 'scripts', 'build-monas.ts'), '// packager\n');
  fs.cpSync(path.resolve(process.cwd(), 'deploy'), path.join(srcRepo, 'deploy'), { recursive: true });
}

test('parseAndVerifyInstallerScript extracts valid MONOLITH .sh installer', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-upd-test-'));
  try {
    const scriptPath = buildTestInstaller(tmpRoot);
    const extractDir = path.join(tmpRoot, 'extracted');
    const verified = await parseAndVerifyInstallerScript(scriptPath, extractDir);
    assert.equal(verified.version, '1.2.0');
    assert.ok(verified.entriesCount >= 5);
    assert.equal(fs.existsSync(path.join(extractDir, 'server.ts')), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('parseAndVerifyInstallerScript rejects invalid marker and traversal archives', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-upd-bad-'));
  try {
    const badHeader = path.join(tmpRoot, 'bad.sh');
    fs.writeFileSync(badHeader, 'echo "not an installer"\n', 'utf8');
    await assert.rejects(
      () => parseAndVerifyInstallerScript(badHeader, path.join(tmpRoot, 'out1')),
      /missing bash header/i
    );

    const noMarker = path.join(tmpRoot, 'nomarker.sh');
    fs.writeFileSync(noMarker, '#!/usr/bin/env bash\necho hi\n', 'utf8');
    await assert.rejects(
      () => parseAndVerifyInstallerScript(noMarker, path.join(tmpRoot, 'out2')),
      /missing embedded MONOLITH archive marker/i
    );

    const traversalScript = buildTestInstaller(tmpRoot, { traversalEntry: true });
    await assert.rejects(
      () => parseAndVerifyInstallerScript(traversalScript, path.join(tmpRoot, 'out3')),
      /Unsafe archive entry rejected/i
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('applyExtractedUpdate updates app files while preserving database, config, and node_modules', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-apply-test-'));
  try {
    const scriptPath = buildTestInstaller(tmpRoot);
    const extractDir = path.join(tmpRoot, 'extracted');
    await parseAndVerifyInstallerScript(scriptPath, extractDir);

    const targetDir = path.join(tmpRoot, 'backend');
    fs.mkdirSync(path.join(targetDir, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(targetDir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'node_modules', 'pkg', 'index.js'), 'keep');
    fs.writeFileSync(path.join(targetDir, 'data', 'monolith.db'), 'keep-db');
    fs.writeFileSync(path.join(targetDir, 'server.ts'), 'old server');

    await applyExtractedUpdate(extractDir, targetDir, null, { skipNpmBuild: true });

    assert.equal(fs.readFileSync(path.join(targetDir, 'server.ts'), 'utf8'), 'console.log("updated server");\n');
    assert.equal(fs.readFileSync(path.join(targetDir, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'keep');
    assert.equal(fs.readFileSync(path.join(targetDir, 'data', 'monolith.db'), 'utf8'), 'keep-db');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v1.1.8 AES-256-GCM encrypted .monas format, anti-downgrade VERSION check, and v1.1.7 transition package verify & apply cleanly', async () => {
  const {
    LegacyShUpdateUnsupportedError,
    MONAS_ENC_HEADER_SIZE,
    MONAS_ENC_MAGIC_BYTES,
    MONAS_ENGINE_ENABLED,
    MONAS_MAGIC_BYTES,
    UnsupportedUpdatePackageError,
    assertNonExecutableMonasContainer,
    buildEncryptedMonasPackage,
    buildMonasPackage,
    getUpdateArchitectureSummary,
    monasPackageDriver,
    resolveUpdateDriverForFilename,
    validateMonasManifestStructure,
  } = await import('./updates/index.ts');

  assert.equal(MONAS_ENGINE_ENABLED, true);
  assert.equal(MONAS_ENC_MAGIC_BYTES.length, 16);
  assert.equal(MONAS_ENC_HEADER_SIZE, 44);
  assert.equal(MONAS_ENC_MAGIC_BYTES.toString('ascii'), 'MONOLITH_ENC_V1\0');

  const summary = getUpdateArchitectureSummary();
  assert.equal(summary.activeExtension, '.monas');
  assert.equal(summary.currentVersion, '1.2.2');

  assert.throws(() => resolveUpdateDriverForFilename('Monolith v1.1.7.sh'), LegacyShUpdateUnsupportedError);
  assert.throws(() => resolveUpdateDriverForFilename('package.zip'), UnsupportedUpdatePackageError);

  // Reject executable & standard archive headers pretending to be .monas
  assert.throws(() => assertNonExecutableMonasContainer(Buffer.from('#!/bin/bash\n')), /forbidden/i);
  assert.throws(() => assertNonExecutableMonasContainer(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02])), /forbidden/i);
  assert.throws(() => assertNonExecutableMonasContainer(Buffer.from('MZ\x90\x00')), /forbidden/i);
  assert.throws(() => assertNonExecutableMonasContainer(Buffer.from([0x1f, 0x8b, 0x08, 0x00])), /forbidden/i);
  assert.throws(() => assertNonExecutableMonasContainer(Buffer.from('PK\x03\x04')), /forbidden/i);
  assert.throws(() => assertNonExecutableMonasContainer(Buffer.from('NOTMONAS')), /expected MONOLITH/i);
  assert.equal(assertNonExecutableMonasContainer(MONAS_ENC_MAGIC_BYTES), 'encrypted_v1');
  assert.equal(assertNonExecutableMonasContainer(Buffer.concat([MONAS_MAGIC_BYTES, Buffer.from('\x00')])), 'legacy_v1');

  // Legacy manifest safety validation preserved
  assert.throws(
    () =>
      validateMonasManifestStructure({
        format: 'monas',
        formatVersion: 1,
        targetOs: 'ubuntu-24',
        minFromVersion: '1.1.7',
        targetVersion: '1.1.8',
        createdAt: '2026-12-14T00:00:00.000Z',
        payloadSha256: 'a'.repeat(64),
        instructions: [{ op: 'sync_application_tree' }],
      }),
    /Debian 13 only/i
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-monas-enc-e2e-'));
  const prevSudoPath = process.env.MONOLITH_SUDO_PATH;
  const prevVersionFile = process.env.MONOLITH_VERSION_FILE;
  try {
    const versionFile = path.join(tmpRoot, 'opt-monolith-VERSION');
    fs.writeFileSync(versionFile, '1.1.8\n', 'utf8');
    process.env.MONOLITH_VERSION_FILE = versionFile;

    // 1. Build closed AES-256-GCM encrypted .monas package (1.1.9 test fixture)
    const src119 = path.join(tmpRoot, 'src-119');
    makeFakeRepoFixture(src119, '1.1.9');
    const encBuilt = await buildEncryptedMonasPackage(src119, { targetVersion: '1.1.9' });
    assert.equal(encBuilt.buffer.subarray(0, 16).equals(MONAS_ENC_MAGIC_BYTES), true);
    const encPath = path.join(tmpRoot, 'Monolith-v1.1.9.monas');
    fs.writeFileSync(encPath, encBuilt.buffer);

    // Must NOT be unpackable by tar directly
    assert.throws(() => execFileSync('tar', ['-tzf', encPath], { stdio: 'pipe' }));

    // Tampering ciphertext or auth tag fails AES-256-GCM decryption
    const tamperedEncPath = path.join(tmpRoot, 'tampered-enc.monas');
    const tamperedBuf = Buffer.from(encBuilt.buffer);
    tamperedBuf[tamperedBuf.length - 8] ^= 0xff;
    fs.writeFileSync(tamperedEncPath, tamperedBuf);
    await assert.rejects(
      () => monasPackageDriver.verifyPackage(tamperedEncPath, path.join(tmpRoot, 'bad-enc-1')),
      /AES-256-GCM decryption failed/i
    );

    const wrongTagBuf = Buffer.from(encBuilt.buffer);
    wrongTagBuf[30] ^= 0x5a;
    const wrongTagPath = path.join(tmpRoot, 'wrong-tag.monas');
    fs.writeFileSync(wrongTagPath, wrongTagBuf);
    await assert.rejects(
      () => monasPackageDriver.verifyPackage(wrongTagPath, path.join(tmpRoot, 'bad-enc-2')),
      /AES-256-GCM decryption failed/i
    );

    // Anti-downgrade: same version (1.1.8) and older version (1.1.7) rejected against /opt/monolith/VERSION (1.1.8)
    const src118 = path.join(tmpRoot, 'src-118');
    makeFakeRepoFixture(src118, '1.1.8');
    const encSame = await buildEncryptedMonasPackage(src118, { targetVersion: '1.1.8' });
    const encSamePath = path.join(tmpRoot, 'Monolith-v1.1.8-enc.monas');
    fs.writeFileSync(encSamePath, encSame.buffer);
    await assert.rejects(
      () => monasPackageDriver.verifyPackage(encSamePath, path.join(tmpRoot, 'downgrade-eq')),
      /Anti-downgrade rejection/i
    );

    const encOld = await buildEncryptedMonasPackage(src118, { targetVersion: '1.1.7' });
    const encOldPath = path.join(tmpRoot, 'Monolith-v1.1.7-enc.monas');
    fs.writeFileSync(encOldPath, encOld.buffer);
    await assert.rejects(
      () => monasPackageDriver.verifyPackage(encOldPath, path.join(tmpRoot, 'downgrade-old')),
      /Anti-downgrade rejection/i
    );

    // Encrypted 1.1.9 decrypts and extracts cleanly when > 1.1.8
    const extract119 = path.join(tmpRoot, 'extract-119');
    const verified119 = await monasPackageDriver.verifyPackage(encPath, extract119);
    assert.equal(verified119.version, '1.1.9');
    assert.equal(verified119.containerFlavor, 'encrypted_v1');
    assert.ok(fs.existsSync(path.join(extract119, 'manifest.json')));
    assert.ok(fs.existsSync(path.join(extract119, 'scripts', 'build-monas.ts')));

    // 2. v1.1.7-compatible Monolith-v1.1.8.monas transition apply to isolated rootfs
    fs.writeFileSync(versionFile, '1.1.7\n', 'utf8');
    const built118 = await buildMonasPackage(src118, {
      targetVersion: '1.1.8',
      minFromVersion: '1.1.7',
    });
    const monas118Path = path.join(tmpRoot, 'Monolith-v1.1.8.monas');
    fs.writeFileSync(monas118Path, built118.buffer);

    const extract118 = path.join(tmpRoot, 'extract-118');
    const verified118 = await monasPackageDriver.verifyPackage(monas118Path, extract118);
    assert.equal(verified118.version, '1.1.8');
    assert.equal(verified118.containerFlavor, 'legacy_v1');

    const testRootfs = path.join(tmpRoot, 'rootfs');
    const mockBackend = path.join(testRootfs, 'opt', 'monolith-nas', 'backend');
    const mockDbFile = path.join(testRootfs, 'opt', 'monolith-nas', 'database', 'monolith.db');
    fs.mkdirSync(mockBackend, { recursive: true });
    fs.mkdirSync(path.dirname(mockDbFile), { recursive: true });
    fs.mkdirSync(path.join(testRootfs, 'srv', 'monolith-storage'), { recursive: true });
    fs.writeFileSync(mockDbFile, 'KEEP_ME_DB_118');

    const sudoLog = path.join(tmpRoot, 'sudo.log');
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
printf '%s\\n' "$*" >> "${sudoLog}"
exec "$@"
`,
      'utf8'
    );
    fs.chmodSync(tmpRoot, 0o777);
    fs.chmodSync(testRootfs, 0o777);
    fs.chmodSync(mockSudo, 0o755);
    process.env.MONOLITH_SUDO_PATH = mockSudo;

    const applied = await monasPackageDriver.applyPackage(extract118, mockBackend, null, {
      skipNpmBuild: true,
      testRootfsDir: testRootfs,
    });
    assert.equal(applied.version, '1.1.8');
    assert.equal(applied.helperSynced, true, applied.helperNote);
    assert.equal(applied.powerHelperReady, true);
    assert.equal(fs.readFileSync(mockDbFile, 'utf8'), 'KEEP_ME_DB_118');
    assert.equal(fs.readFileSync(path.join(mockBackend, 'VERSION'), 'utf8').trim(), '1.1.8');
    assert.equal(fs.readFileSync(versionFile, 'utf8').trim(), '1.1.8');
    assert.ok(fs.existsSync(path.join(testRootfs, 'usr', 'local', 'sbin', 'monolith-update-helper')));
    assert.match(fs.readFileSync(sudoLog, 'utf8'), /monolith-update-helper install-helpers/);
  } finally {
    if (prevSudoPath === undefined) delete process.env.MONOLITH_SUDO_PATH;
    else process.env.MONOLITH_SUDO_PATH = prevSudoPath;
    if (prevVersionFile === undefined) delete process.env.MONOLITH_VERSION_FILE;
    else process.env.MONOLITH_VERSION_FILE = prevVersionFile;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('POST /api/system/update enforces .monas encryption, anti-downgrade, /tmp status progress (0-100%), and strict reboot hook', async () => {
  const { default: express } = await import('express');
  const { default: http } = await import('node:http');
  const { MonolithDB } = await import('./db.ts');
  const { createAuthRouter } = await import('./routes/auth.ts');
  const { createAdminAndSystemRouters } = await import('./routes/admin.ts');
  const { SystemPowerService } = await import('./systemPowerService.ts');
  const { buildEncryptedMonasPackage } = await import('./updates/index.ts');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-upd-http-'));
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  const prevStatusFile = process.env.MONOLITH_UPDATE_STATUS_FILE;
  const prevVersionFile = process.env.MONOLITH_VERSION_FILE;

  const fakeHomeRoot = path.join(tmpRoot, 'linux-home');
  const statusFile = path.join(tmpRoot, 'monolith-update-status.json');
  const versionFile = path.join(tmpRoot, 'VERSION');
  fs.mkdirSync(fakeHomeRoot, { recursive: true });
  fs.writeFileSync(versionFile, '1.2.2\n', 'utf8');
  process.env.MONOLITH_SYSTEM_HOME_ROOT = fakeHomeRoot;
  process.env.MONOLITH_UPDATE_STATUS_FILE = statusFile;
  process.env.MONOLITH_VERSION_FILE = versionFile;

  const paths = {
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

  let dryRebootCalls = 0;
  const powerService = new SystemPowerService({
    executeReboot: async () => {
      dryRebootCalls += 1;
    },
    executeShutdown: async () => {},
  });

  const db = new MonolithDB(paths);
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));
  const adminRouters = createAdminAndSystemRouters({ db, paths, powerService });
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
    assert.equal(setupRes.status, 201);
    const cookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];
    const setupJson = (await setupRes.json()) as { csrfToken: string };

    // Standard user account for RBAC check
    const stdCreate = await fetch(`${baseUrl}/api/users/create`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'X-CSRF-Token': setupJson.csrfToken,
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
    assert.equal(stdCreate.status, 201);
    const aliceLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!' }),
    });
    const aliceCookie = (aliceLogin.headers.get('set-cookie') || '').split(';')[0];
    const aliceJson = (await aliceLogin.json()) as { csrfToken: string };

    const infoRes = await fetch(`${baseUrl}/api/system/info`, { headers: { Cookie: cookie } });
    assert.equal(infoRes.status, 200);
    const infoJson = (await infoRes.json()) as {
      version: string;
      powerHelperReady: boolean;
      updateFormats: Array<{ extension: string; active: boolean }>;
    };
    assert.equal(infoJson.version, MONOLITH_VERSION);
    assert.equal(infoJson.version, '1.2.2');
    assert.ok(infoJson.updateFormats.some((f) => f.extension === '.monas' && f.active === true));
    assert.ok(infoJson.updateFormats.some((f) => f.extension === '.sh' && f.active === false));

    // Build encrypted 1.2.3 (upgrade) & encrypted 1.2.2 (anti-downgrade) test packages
    const fixtureRepo = path.join(tmpRoot, 'fixture-repo');
    makeFakeRepoFixture(fixtureRepo, '1.2.3');
    const builtUpgrade = await buildEncryptedMonasPackage(fixtureRepo, { targetVersion: '1.2.3' });
    const builtSame = await buildEncryptedMonasPackage(fixtureRepo, { targetVersion: '1.2.2' });

    // 1. Standard user cannot upload update or poll update-status (403)
    const stdStatusRes = await fetch(`${baseUrl}/api/system/update-status`, { headers: { Cookie: aliceCookie } });
    assert.equal(stdStatusRes.status, 403);

    const stdFd = new FormData();
    stdFd.append('password', 'AlicePassword123!');
    stdFd.append('installer', new Blob([new Uint8Array(builtUpgrade.buffer)], { type: 'application/octet-stream' }), 'Monolith-v1.2.3.monas');
    const stdRes = await fetch(`${baseUrl}/api/system/update`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'X-CSRF-Token': aliceJson.csrfToken, 'X-Requested-With': 'MONOLITH' },
      body: stdFd,
    });
    assert.equal(stdRes.status, 403);

    // 2. .sh installer strictly rejected
    const shFd = new FormData();
    shFd.append('password', 'StrongPassword123!');
    shFd.append('installer', new Blob(['#!/usr/bin/env bash\necho ok\n'], { type: 'text/x-shellscript' }), 'Monolith v1.2.2.sh');
    const shRes = await fetch(`${baseUrl}/api/system/update`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': setupJson.csrfToken, 'X-Requested-With': 'MONOLITH' },
      body: shFd,
    });
    assert.equal(shRes.status, 400);

    // 3. Anti-downgrade: same/older version encrypted .monas rejected (400)
    const sameFd = new FormData();
    sameFd.append('password', 'StrongPassword123!');
    sameFd.append('installer', new Blob([new Uint8Array(builtSame.buffer)], { type: 'application/octet-stream' }), 'Monolith-v1.2.2.monas');
    const sameRes = await fetch(`${baseUrl}/api/system/update`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': setupJson.csrfToken, 'X-Requested-With': 'MONOLITH' },
      body: sameFd,
    });
    assert.equal(sameRes.status, 400);
    const sameJson = (await sameRes.json()) as { error: string };
    assert.equal(sameJson.error, 'File pembaruan tidak didukung atau tidak valid. Silakan unggah file yang sesuai.');

    // 4. Valid encrypted 1.2.3.monas + correct admin password returns 200 and updates status file to 100%
    const okFd = new FormData();
    okFd.append('password', 'StrongPassword123!');
    okFd.append('installer', new Blob([new Uint8Array(builtUpgrade.buffer)], { type: 'application/octet-stream' }), 'Monolith-v1.2.3.monas');
    const okRes = await fetch(`${baseUrl}/api/system/update`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': setupJson.csrfToken, 'X-Requested-With': 'MONOLITH' },
      body: okFd,
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { ok: boolean; version: string; progress: number; restarting: boolean };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.version, '1.2.3');
    assert.equal(okJson.progress, 100);
    assert.equal(okJson.restarting, false);
    assert.equal(dryRebootCalls, 0);

    const statusRes = await fetch(`${baseUrl}/api/system/update-status`, { headers: { Cookie: cookie } });
    assert.equal(statusRes.status, 200);
    const statusSnap = (await statusRes.json()) as { status: string; progress: number; targetVersion?: string };
    assert.equal(statusSnap.status, 'completed');
    assert.equal(statusSnap.progress, 100);
    assert.equal(statusSnap.targetVersion, '1.2.3');
    assert.ok(fs.existsSync(statusFile));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.db.close();
    if (prevHomeRoot === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
    if (prevStatusFile === undefined) delete process.env.MONOLITH_UPDATE_STATUS_FILE;
    else process.env.MONOLITH_UPDATE_STATUS_FILE = prevStatusFile;
    if (prevVersionFile === undefined) delete process.env.MONOLITH_VERSION_FILE;
    else process.env.MONOLITH_VERSION_FILE = prevVersionFile;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('deploy/monolith-update-helper migrates v1.1.9 TCP port 3000 env, Nginx, and Caddy configs to Unix Domain Socket /run/monolith/monolith.sock', () => {
  const helperScript = path.resolve(process.cwd(), 'deploy', 'monolith-update-helper');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-upd-sock-mig-'));
  try {
    const appDir = path.join(tmpRoot, 'opt', 'monolith-nas');
    const backendDeploy = path.join(appDir, 'backend', 'deploy');
    const cfgDir = path.join(appDir, 'config');
    const systemdDir = path.join(tmpRoot, 'etc', 'systemd', 'system');
    const nginxSite = path.join(tmpRoot, 'etc', 'nginx', 'sites-available', 'monolith-nas.conf');
    const nginxDefaultEnabled = path.join(tmpRoot, 'etc', 'nginx', 'sites-enabled', 'default');
    const caddyFile = path.join(tmpRoot, 'etc', 'caddy', 'Caddyfile');

    for (const d of [
      backendDeploy,
      cfgDir,
      systemdDir,
      path.dirname(nginxSite),
      path.dirname(nginxDefaultEnabled),
      path.dirname(caddyFile),
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.cpSync(path.resolve(process.cwd(), 'deploy'), backendDeploy, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'monolith.env'), 'NODE_ENV=production\nPORT=3000\nMONOLITH_INSTALLED=1\n');
    fs.writeFileSync(
      nginxSite,
      'server {\n    listen 80 default_server;\n    location / {\n        proxy_set_header Host $host;\n        proxy_pass http://127.0.0.1:3000;\n    }\n}\n'
    );
    fs.writeFileSync(nginxDefaultEnabled, 'server { listen 80 default_server; }\n');
    fs.writeFileSync(caddyFile, ':80 {\n    reverse_proxy 127.0.0.1:3000\n}\n');

    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    if (isRoot) {
      execFileSync('chown', ['-R', '65534:65534', tmpRoot]);
    }

    execFileSync(helperScript, ['update-systemd-unit'], {
      ...(isRoot ? { uid: 65534 } : {}),
      env: {
        ...process.env,
        MONOLITH_UPDATE_DRY_RUN: '1',
        MONOLITH_TEST_ROOTFS: tmpRoot,
      },
    });

    const migratedEnv = fs.readFileSync(path.join(cfgDir, 'monolith.env'), 'utf8');
    assert.match(migratedEnv, /MONOLITH_SOCKET_PATH=\/run\/monolith\/monolith\.sock/);
    assert.doesNotMatch(migratedEnv, /PORT=3000/);

    const migratedNginx = fs.readFileSync(nginxSite, 'utf8');
    assert.match(migratedNginx, /proxy_pass http:\/\/unix:\/run\/monolith\/monolith\.sock:/);
    assert.match(migratedNginx, /proxy_set_header Host \$http_host;/);
    assert.match(migratedNginx, /proxy_set_header X-Forwarded-Host \$http_host;/);
    assert.doesNotMatch(migratedNginx, /proxy_set_header Host \$host;/);
    assert.doesNotMatch(migratedNginx, /127\.0\.0\.1:3000/);
    assert.equal(fs.existsSync(nginxDefaultEnabled), false);

    // Also verify v1.2.0 config already using Unix socket gets Host $http_host + X-Forwarded-Host migrated
    fs.writeFileSync(
      nginxSite,
      'server {\n    listen 2254 default_server;\n    location / {\n        proxy_pass http://unix:/run/monolith/monolith.sock:;\n        proxy_set_header Host $host;\n    }\n}\n'
    );
    fs.writeFileSync(nginxDefaultEnabled, 'server { listen 80 default_server; }\n');
    execFileSync(helperScript, ['update-systemd-unit'], {
      ...(isRoot ? { uid: 65534 } : {}),
      env: {
        ...process.env,
        MONOLITH_UPDATE_DRY_RUN: '1',
        MONOLITH_TEST_ROOTFS: tmpRoot,
      },
    });
    const migratedFrom120 = fs.readFileSync(nginxSite, 'utf8');
    assert.match(migratedFrom120, /proxy_set_header Host \$http_host;/);
    assert.match(migratedFrom120, /proxy_set_header X-Forwarded-Host \$http_host;/);
    assert.doesNotMatch(migratedFrom120, /proxy_set_header Host \$host;/);
    assert.equal(fs.existsSync(nginxDefaultEnabled), false);

    // Also verify deploy/sync-storage-privileges.sh migrates v1.2.0 Nginx config + removes default site
    const syncScript = path.resolve(process.cwd(), 'deploy', 'sync-storage-privileges.sh');
    fs.writeFileSync(
      nginxSite,
      'server {\n    listen 2254 default_server;\n    location / {\n        proxy_pass http://unix:/run/monolith/monolith.sock:;\n        proxy_set_header Host $host;\n    }\n}\n'
    );
    fs.writeFileSync(nginxDefaultEnabled, 'server { listen 80 default_server; }\n');
    execFileSync('bash', [syncScript, '--no-restart'], {
      ...(isRoot ? { uid: 65534 } : {}),
      env: {
        ...process.env,
        MONOLITH_SYNC_DRY_RUN: '1',
        MONOLITH_TEST_ROOTFS: tmpRoot,
        MONOLITH_APP_DIR: appDir,
        MONOLITH_STORAGE_ROOT: path.join(tmpRoot, 'srv', 'monolith-storage'),
      },
    });
    const syncMigrated = fs.readFileSync(nginxSite, 'utf8');
    assert.match(syncMigrated, /proxy_set_header Host \$http_host;/);
    assert.match(syncMigrated, /proxy_set_header X-Forwarded-Host \$http_host;/);
    assert.doesNotMatch(syncMigrated, /proxy_set_header Host \$host;/);
    assert.equal(fs.existsSync(nginxDefaultEnabled), false);

    const migratedCaddy = fs.readFileSync(caddyFile, 'utf8');
    assert.match(migratedCaddy, /reverse_proxy unix\/\/run\/monolith\/monolith\.sock/);
    assert.doesNotMatch(migratedCaddy, /127\.0\.0\.1:3000/);
    assert.ok(fs.existsSync(path.join(systemdDir, 'monolith-nas.service')));
    assert.ok(fs.existsSync(path.join(systemdDir, 'monolith-dhcp-fallback.service')));
    assert.ok(fs.existsSync(path.join(systemdDir, 'monolith-dhcp-fallback.timer')));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

