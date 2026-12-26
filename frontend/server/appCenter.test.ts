import assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildCustomizedComposeYaml,
  parseCasaOsCatalogZip,
  sanitizeHttpUrl,
  validateDockerSlug,
  validateWebAppInput,
} from './appCenterService.ts';
import type { MonolithPaths } from './config.ts';
import { DEFAULT_DOCK_APP_IDS, MonolithDB } from './db.ts';
import { createAdminAndSystemRouters } from './routes/admin.ts';
import { createAppsRouter } from './routes/apps.ts';
import { createAuthRouter } from './routes/auth.ts';

function buildSampleCatalogZipBuffer(): Buffer {
  const zip = new AdmZip();
  const compose = `name: jellyfin
services:
  jellyfin:
    image: lscr.io/linuxserver/jellyfin:latest
    ports:
      - target: 8096
        published: "8096"
        protocol: tcp
    volumes:
      - type: bind
        source: /DATA/AppData/jellyfin/config
        target: /config
    environment:
      - PUID=1000
      - PGID=1000
      - TZ=Etc/UTC
x-casaos:
  main: jellyfin
  title:
    en_us: Jellyfin Media Server
  tagline:
    en_us: Free Software Media System
  description:
    en_us: Stream your media collection cleanly.
  category: Media
  developer: LinuxServer.io
  port_map: "8096"
  index: /web/index.html
  scheme: http
`;
  zip.addFile('CasaOS-AppStore/Apps/jellyfin/docker-compose.yml', Buffer.from(compose, 'utf8'));
  return zip.toBuffer();
}

test('App Center validators sanitize URLs, reject traversal slugs/zip-slip, parse CasaOS catalog ZIP, and customize compose YAML', () => {
  assert.equal(sanitizeHttpUrl('https://nas.local:8080/ui'), 'https://nas.local:8080/ui');
  assert.equal(sanitizeHttpUrl('', true), '');
  assert.throws(() => sanitizeHttpUrl('javascript:alert(1)'), /Only http:\/\/ and https:\/\//i);
  assert.throws(() => sanitizeHttpUrl('data:text/html,hi'), /Only http:\/\/ and https:\/\//i);
  assert.throws(() => sanitizeHttpUrl('file:///etc/passwd'), /Only http:\/\/ and https:\/\//i);

  const webApp = validateWebAppInput({
    name: 'Portainer',
    targetUrl: 'http://192.168.1.10:9000',
    iconUrl: 'https://cdn.example.com/icon.png',
    category: 'Developer',
  });
  assert.equal(webApp.name, 'Portainer');
  assert.equal(webApp.targetUrl, 'http://192.168.1.10:9000/');
  assert.equal(webApp.category, 'Developer');

  assert.equal(validateDockerSlug('jellyfin-01'), 'jellyfin-01');
  assert.throws(() => validateDockerSlug('../evil'), /Invalid application identifier/i);
  assert.throws(() => validateDockerSlug('has spaces'), /Invalid application identifier/i);

  const parsed = parseCasaOsCatalogZip(buildSampleCatalogZipBuffer(), 'test-src', 'Test Catalog');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].slug, 'jellyfin');
  assert.equal(parsed[0].name, 'Jellyfin Media Server');
  assert.equal(parsed[0].webPort, 8096);
  assert.equal(parsed[0].webPath, '/web/index.html');
  assert.equal(parsed[0].defaultPorts[0]?.hostPort, '8096');
  assert.equal(parsed[0].defaultVolumes[0]?.containerPath, '/config');
  assert.ok(parsed[0].defaultEnvs.some((e) => e.key === 'PUID' && e.value === '1000'));

  const evilZip = new AdmZip();
  evilZip.addFile('safe_slot/docker-compose.yml', Buffer.from('services:\n  x:\n    image: alpine\n'));
  const evilBuf = Buffer.from(evilZip.toBuffer());
  const placeholder = Buffer.from('safe_slot/docker-compose.yml', 'utf8');
  const replacement = Buffer.from('../../etc/docker-compose.yml', 'utf8');
  assert.equal(placeholder.length, replacement.length);
  for (let offset = evilBuf.indexOf(placeholder); offset !== -1; offset = evilBuf.indexOf(placeholder, offset + 1)) {
    replacement.copy(evilBuf, offset);
  }
  assert.throws(() => parseCasaOsCatalogZip(evilBuf, 'evil'), /Unsafe ZIP archive path rejected/i);

  const customized = buildCustomizedComposeYaml(parsed[0].rawComposeYaml, 'jellyfin', {
    ports: [{ containerPort: '8096', hostPort: '8196', protocol: 'tcp' }],
    volumes: [{ containerPath: '/config', hostPath: '/DATA/AppData/jellyfin/config' }],
    envs: [{ key: 'TZ', value: 'Asia/Jakarta' }],
    appsDataRoot: '/tmp/monolith-appdata',
    webPort: 8196,
  });
  assert.equal(customized.primaryHostPort, 8196);
  assert.match(customized.composeYaml, /8196:8096/);
  assert.match(customized.composeYaml, /\/tmp\/monolith-appdata\/jellyfin\/config:\/config/);
  assert.match(customized.composeYaml, /Asia\/Jakarta/);
});

test('App Center HTTP lifecycle: catalog ZIP upload, Docker install/control, Custom Web App, Dock exclusivity persistence, and RBAC', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-appcenter-http-'));
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  const prevTestRoot = process.env.MONOLITH_TEST_ROOTFS;
  const prevDryRun = process.env.MONOLITH_DOCKER_DRY_RUN;
  const prevDryLog = process.env.MONOLITH_DOCKER_DRY_RUN_LOG;
  const prevHelper = process.env.MONOLITH_DOCKER_HELPER_PATH;
  const prevSudo = process.env.MONOLITH_SUDO_PATH;

  const fakeHomeRoot = path.join(tmpRoot, 'linux-home');
  const testRootfs = path.join(tmpRoot, 'rootfs');
  const dryLog = path.join(tmpRoot, 'docker-helper.log');
  const helperScript = path.resolve(process.cwd(), 'deploy', 'monolith-docker-helper');
  fs.mkdirSync(fakeHomeRoot, { recursive: true });
  fs.mkdirSync(path.join(testRootfs, 'opt', 'monolith-nas', 'apps'), { recursive: true });
  fs.mkdirSync(path.join(testRootfs, 'opt', 'monolith-nas', 'appdata'), { recursive: true });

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
  process.env.MONOLITH_TEST_ROOTFS = testRootfs;
  process.env.MONOLITH_DOCKER_DRY_RUN = '1';
  process.env.MONOLITH_DOCKER_DRY_RUN_LOG = dryLog;
  process.env.MONOLITH_DOCKER_HELPER_PATH = helperScript;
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
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db, paths }));
  const adminRouters = createAdminAndSystemRouters({ db, paths });
  app.use('/api/users', adminRouters.usersRouter);
  app.use('/api/settings', adminRouters.settingsRouter);
  app.use('/api/apps', createAppsRouter({ db, paths }));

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
    const setupJson = (await setupRes.json()) as {
      csrfToken: string;
      user: { preferences: { dockAppIds?: string[] } };
    };
    assert.deepEqual(setupJson.user.preferences.dockAppIds, [...DEFAULT_DOCK_APP_IDS]);

    // Standard user setup for RBAC tests
    const createStd = await fetch(`${baseUrl}/api/users/create`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': setupJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        username: 'bob',
        displayName: 'Bob',
        password: 'BobPassword123!',
        role: 'standard',
      }),
    });
    assert.equal(createStd.status, 201);
    const bobLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!' }),
    });
    const bobCookie = (bobLogin.headers.get('set-cookie') || '').split(';')[0];
    const bobJson = (await bobLogin.json()) as { csrfToken: string };

    // 1. Upload CasaOS catalog ZIP
    const zipFd = new FormData();
    zipFd.append('name', 'Local Test Store');
    zipFd.append(
      'catalog',
      new Blob([new Uint8Array(buildSampleCatalogZipBuffer())], { type: 'application/zip' }),
      'linuxserver.zip'
    );
    const upRes = await fetch(`${baseUrl}/api/apps/catalogs/upload`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'X-CSRF-Token': setupJson.csrfToken, 'X-Requested-With': 'MONOLITH' },
      body: zipFd,
    });
    assert.equal(upRes.status, 201);
    const upJson = (await upRes.json()) as { appsCount: number };
    assert.equal(upJson.appsCount, 1);

    const catRes = await fetch(`${baseUrl}/api/apps/catalog?sync=0`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(catRes.status, 200);
    const catJson = (await catRes.json()) as { apps: Array<{ id: string; slug: string; rawComposeYaml: string }> };
    assert.equal(catJson.apps.length, 1);
    const jellyfinCatalog = catJson.apps[0];

    // 2. Standard user cannot install Docker containers (403)
    const bobInstall = await fetch(`${baseUrl}/api/apps/docker/install`, {
      method: 'POST',
      headers: {
        Cookie: bobCookie,
        'X-CSRF-Token': bobJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        catalogAppId: jellyfinCatalog.id,
        slug: 'jellyfin',
        name: 'Jellyfin',
        rawComposeYaml: jellyfinCatalog.rawComposeYaml,
      }),
    });
    assert.equal(bobInstall.status, 403);

    // 3. Admin installs Docker app and polls job to completion
    const installRes = await fetch(`${baseUrl}/api/apps/docker/install`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': setupJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        catalogAppId: jellyfinCatalog.id,
        slug: 'jellyfin',
        name: 'Jellyfin',
        category: 'Media',
        webPort: 8196,
        webPath: '/web/index.html',
        rawComposeYaml: jellyfinCatalog.rawComposeYaml,
        ports: [{ containerPort: '8096', hostPort: '8196', protocol: 'tcp' }],
      }),
    });
    assert.equal(installRes.status, 202);
    const installJson = (await installRes.json()) as {
      jobId: string;
      app: { id: string; slug: string };
    };
    assert.equal(installJson.app.id, 'docker:jellyfin');

    let finalJobStatus = '';
    for (let i = 0; i < 40; i++) {
      const jobRes = await fetch(`${baseUrl}/api/apps/install-status/${installJson.jobId}`, {
        headers: { Cookie: adminCookie },
      });
      const jobData = (await jobRes.json()) as { job: { status: string; progress: number; error: string | null } };
      finalJobStatus = jobData.job.status;
      if (finalJobStatus === 'completed' || finalJobStatus === 'failed') {
        assert.equal(jobData.job.error, null);
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(finalJobStatus, 'completed');

    const composePath = path.join(testRootfs, 'opt', 'monolith-nas', 'apps', 'jellyfin', 'docker-compose.yml');
    assert.ok(fs.existsSync(composePath));
    assert.match(fs.readFileSync(composePath, 'utf8'), /compose-up|jellyfin/i);
    assert.match(fs.readFileSync(composePath, 'utf8'), /8196:8096/);
    assert.match(fs.readFileSync(dryLog, 'utf8'), /compose-up:.*jellyfin/);

    // 4. Docker lifecycle controls (stop -> start -> restart)
    for (const action of ['stop', 'start', 'restart'] as const) {
      const ctrlRes = await fetch(`${baseUrl}/api/apps/installed/${encodeURIComponent('docker:jellyfin')}/control`, {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
          'X-CSRF-Token': setupJson.csrfToken,
          'X-Requested-With': 'MONOLITH',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action }),
      });
      assert.equal(ctrlRes.status, 200);
      const ctrlJson = (await ctrlRes.json()) as { app: { status: string } };
      assert.equal(ctrlJson.app.status, action === 'stop' ? 'stopped' : 'running');
    }

    // 5. Create Custom Web App & reject unsafe URL
    const badWeb = await fetch(`${baseUrl}/api/apps/webapp`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': setupJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Bad', targetUrl: 'javascript:alert(1)' }),
    });
    assert.equal(badWeb.status, 400);

    const webRes = await fetch(`${baseUrl}/api/apps/webapp`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': setupJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Router Admin',
        targetUrl: 'http://192.168.1.1/',
        category: 'Network',
      }),
    });
    assert.equal(webRes.status, 201);
    const webJson = (await webRes.json()) as { app: { id: string; appType: string } };
    assert.ok(webJson.app.id.startsWith('webapp:'));

    // 6. Add both apps to Dock via user preferences, then uninstall Docker app and verify cleanup
    const updatedDock = [...DEFAULT_DOCK_APP_IDS, 'docker:jellyfin', webJson.app.id];
    const prefRes = await fetch(`${baseUrl}/api/settings/user`, {
      method: 'PATCH',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': setupJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dockAppIds: updatedDock }),
    });
    assert.equal(prefRes.status, 200);
    const prefJson = (await prefRes.json()) as { preferences: { dockAppIds: string[] } };
    assert.ok(prefJson.preferences.dockAppIds.includes('docker:jellyfin'));

    const delDockerRes = await fetch(`${baseUrl}/api/apps/installed/${encodeURIComponent('docker:jellyfin')}`, {
      method: 'DELETE',
      headers: {
        Cookie: adminCookie,
        'X-CSRF-Token': setupJson.csrfToken,
        'X-Requested-With': 'MONOLITH',
      },
    });
    assert.equal(delDockerRes.status, 200);
    assert.match(fs.readFileSync(dryLog, 'utf8'), /compose-down:.*jellyfin/);

    // Verify deleted Docker app was pruned from admin dockAppIds
    const authAfter = await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: adminCookie } });
    const authAfterJson = (await authAfter.json()) as { user: { preferences: { dockAppIds: string[] } } };
    assert.equal(authAfterJson.user.preferences.dockAppIds.includes('docker:jellyfin'), false);
    assert.equal(authAfterJson.user.preferences.dockAppIds.includes(webJson.app.id), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.db.close();
    if (prevHomeRoot === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
    if (prevTestRoot === undefined) delete process.env.MONOLITH_TEST_ROOTFS;
    else process.env.MONOLITH_TEST_ROOTFS = prevTestRoot;
    if (prevDryRun === undefined) delete process.env.MONOLITH_DOCKER_DRY_RUN;
    else process.env.MONOLITH_DOCKER_DRY_RUN = prevDryRun;
    if (prevDryLog === undefined) delete process.env.MONOLITH_DOCKER_DRY_RUN_LOG;
    else process.env.MONOLITH_DOCKER_DRY_RUN_LOG = prevDryLog;
    if (prevHelper === undefined) delete process.env.MONOLITH_DOCKER_HELPER_PATH;
    else process.env.MONOLITH_DOCKER_HELPER_PATH = prevHelper;
    if (prevSudo === undefined) delete process.env.MONOLITH_SUDO_PATH;
    else process.env.MONOLITH_SUDO_PATH = prevSudo;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
