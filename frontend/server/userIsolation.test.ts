import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { MonolithPaths } from './config.ts';
import { MonolithDB } from './db.ts';
import { createAdminAndSystemRouters } from './routes/admin.ts';
import { createAuthRouter } from './routes/auth.ts';
import { createFilesRouter } from './routes/files.ts';

function extractCookie(setCookieHeader: string | null): string {
  if (!setCookieHeader) return '';
  return setCookieHeader.split(';')[0] || '';
}

async function jsonReq<T>(
  baseUrl: string,
  route: string,
  opts: {
    method?: string;
    cookie?: string;
    csrf?: string;
    body?: unknown;
  } = {}
): Promise<{ status: number; data: T; setCookie: string | null }> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'MONOLITH',
    Origin: baseUrl,
  };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.csrf) headers['X-CSRF-Token'] = opts.csrf;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${route}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  const data = (await res.json()) as T;
  return {
    status: res.status,
    data,
    setCookie: res.headers.get('set-cookie'),
  };
}

test('Standard user storage isolation, folder auto-rename, quota enforcement, isolated vs admin global trash, activity blocking, and global language', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-isolation-test-'));
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  const prevMountsFile = process.env.MONOLITH_DISK_MOUNTS_FILE;

  const fakeHomeRoot = path.join(tmpRoot, 'linux-home');
  const fakeDiskMount = path.join(tmpRoot, 'mounts', 'DataDrive');
  const fakeMountsFile = path.join(tmpRoot, 'proc-mounts');
  fs.mkdirSync(fakeHomeRoot, { recursive: true });
  fs.mkdirSync(fakeDiskMount, { recursive: true });
  fs.writeFileSync(fakeMountsFile, `/dev/sdb1 ${fakeDiskMount} ext4 rw,relatime 0 0\n`, 'utf8');

  process.env.MONOLITH_SYSTEM_HOME_ROOT = fakeHomeRoot;
  process.env.MONOLITH_DISK_MOUNTS_FILE = fakeMountsFile;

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
  app.use('/api/storage', adminRouters.storageRouter);
  app.use('/api/activity', adminRouters.activityRouter);
  app.use('/api/settings', adminRouters.settingsRouter);
  app.use('/api/system', adminRouters.systemRouter);
  app.use('/api/files', createFilesRouter({ db, paths }));

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Setup Master Admin
    const setupRes = await jsonReq<{ user: { id: string; username: string }; csrfToken: string }>(
      baseUrl,
      '/api/auth/setup',
      {
        method: 'POST',
        body: {
          username: 'master',
          displayName: 'Master Admin',
          password: 'Password123!',
          confirmPassword: 'Password123!',
        },
      }
    );
    assert.equal(setupRes.status, 201);
    const adminCookie = extractCookie(setupRes.setCookie);
    const adminCsrf = setupRes.data.csrfToken;

    // 2. Discover writable storage targets & find external disk
    const targetsRes = await jsonReq<{
      targets: Array<{ key: string; scope: 'personal' | 'disk'; diskId: string; label: string }>;
    }>(baseUrl, '/api/users/storage-targets', { cookie: adminCookie });
    assert.equal(targetsRes.status, 200);
    const diskTarget = targetsRes.data.targets.find((t) => t.scope === 'disk');
    assert.ok(diskTarget, 'Expected external writable disk target');

    // 3. Create Standard User 1 ("Budi Santoso") on external disk inside parent subfolder "Team/Sales" with tight quota
    const createU1 = await jsonReq<{
      user: {
        id: string;
        username: string;
        displayName: string;
        homeScope: string;
        homeDiskId: string;
        homeParentPath: string;
        homeFolderName: string;
      };
    }>(baseUrl, '/api/users/create', {
      method: 'POST',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: {
        username: 'budi',
        displayName: 'Budi Santoso',
        password: 'UserPass123!',
        role: 'standard',
        quotaGb: 0.00001, // ~10.7 KB quota
        homeScope: 'disk',
        homeDiskId: diskTarget.diskId,
        homeParentPath: 'Team/Sales',
      },
    });
    assert.equal(createU1.status, 201);
    assert.equal(createU1.data.user.homeScope, 'disk');
    assert.equal(createU1.data.user.homeDiskId, diskTarget.diskId);
    assert.equal(createU1.data.user.homeParentPath, 'Team/Sales');
    assert.equal(createU1.data.user.homeFolderName, 'Budi Santoso');

    const initialPhysicalDir = path.join(fakeDiskMount, 'Team', 'Sales', 'Budi Santoso');
    assert.equal(fs.existsSync(initialPhysicalDir), true);
    for (const perm of ['Download', 'Document', 'Photo', 'Video']) {
      assert.equal(fs.existsSync(path.join(initialPhysicalDir, perm)), true);
    }

    // Create Standard User 2 ("Sari") on System Storage for cross-user trash isolation verification
    const createU2 = await jsonReq<{ user: { id: string } }>(baseUrl, '/api/users/create', {
      method: 'POST',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: {
        username: 'sari',
        displayName: 'Sari',
        password: 'UserPass123!',
        role: 'standard',
        quotaGb: 1,
        homeScope: 'personal',
        homeParentPath: '',
      },
    });
    assert.equal(createU2.status, 201);

    // 4. Login as Standard User 1 ("budi")
    const loginU1 = await jsonReq<{ csrfToken: string; user: { id: string; displayName: string } }>(
      baseUrl,
      '/api/auth/login',
      {
        method: 'POST',
        body: { username: 'budi', password: 'UserPass123!' },
      }
    );
    assert.equal(loginU1.status, 200);
    const u1Cookie = extractCookie(loginU1.setCookie);
    const u1Csrf = loginU1.data.csrfToken;

    // 5. Verify Activity Monitor is blocked (403) and GET /api/files/disks returns [] + direct scope=disk is blocked (403)
    const u1Activity = await jsonReq<{ error: string }>(baseUrl, '/api/activity/list', { cookie: u1Cookie });
    assert.equal(u1Activity.status, 403);

    const u1Disks = await jsonReq<{ disks: unknown[] }>(baseUrl, '/api/files/disks', { cookie: u1Cookie });
    assert.equal(u1Disks.status, 200);
    assert.deepEqual(u1Disks.data.disks, []);

    const u1DiskBrowse = await jsonReq<{ error: string }>(
      baseUrl,
      `/api/files/list?scope=disk&diskId=${encodeURIComponent(diskTarget.diskId)}`,
      { cookie: u1Cookie }
    );
    assert.equal(u1DiskBrowse.status, 403);

    // 6. Standard User creates a small text note and verifies quota blocks oversized write
    const okNote = await jsonReq<{ ok: boolean }>(baseUrl, '/api/files/create-text', {
      method: 'POST',
      cookie: u1Cookie,
      csrf: u1Csrf,
      body: {
        scope: 'personal',
        parentPath: 'Document',
        name: 'catatan.txt',
        content: 'Halo dari Budi',
      },
    });
    assert.equal(okNote.status, 201);
    assert.equal(fs.existsSync(path.join(initialPhysicalDir, 'Document', 'catatan.txt')), true);

    const quotaExceeded = await jsonReq<{ error: string }>(baseUrl, '/api/files/create-text', {
      method: 'POST',
      cookie: u1Cookie,
      csrf: u1Csrf,
      body: {
        scope: 'personal',
        parentPath: 'Document',
        name: 'kebesaran.txt',
        content: 'x'.repeat(25000), // exceeds ~10.7 KB quota
      },
    });
    assert.equal(quotaExceeded.status, 507);

    // 7. Standard User deletes their file -> goes to isolated Trash
    const delRes = await jsonReq<{ ok: boolean; moved: string[] }>(baseUrl, '/api/files/delete', {
      method: 'POST',
      cookie: u1Cookie,
      csrf: u1Csrf,
      body: {
        scope: 'personal',
        items: ['Document/catatan.txt'],
      },
    });
    assert.equal(delRes.status, 200);
    assert.equal(fs.existsSync(path.join(initialPhysicalDir, 'Document', 'catatan.txt')), false);

    // 8. Standard User renames their displayName ("Budi Baru") -> physical folder auto-renames seamlessly
    const renameProfile = await jsonReq<{
      user: { displayName: string; homeFolderName: string };
    }>(baseUrl, '/api/users/me/profile', {
      method: 'PATCH',
      cookie: u1Cookie,
      csrf: u1Csrf,
      body: { displayName: 'Budi Baru' },
    });
    assert.equal(renameProfile.status, 200);
    assert.equal(renameProfile.data.user.displayName, 'Budi Baru');
    assert.equal(renameProfile.data.user.homeFolderName, 'Budi Baru');

    const renamedPhysicalDir = path.join(fakeDiskMount, 'Team', 'Sales', 'Budi Baru');
    assert.equal(fs.existsSync(initialPhysicalDir), false);
    assert.equal(fs.existsSync(renamedPhysicalDir), true);

    // 9. Login as Standard User 2 ("sari") and confirm she sees 0 Trash items and cannot restore Budi's item
    const loginU2 = await jsonReq<{ csrfToken: string }>(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { username: 'sari', password: 'UserPass123!' },
    });
    assert.equal(loginU2.status, 200);
    const u2Cookie = extractCookie(loginU2.setCookie);
    const u2Csrf = loginU2.data.csrfToken;

    const u2Trash = await jsonReq<{ items: Array<{ id: string }> }>(baseUrl, '/api/files/trash', {
      cookie: u2Cookie,
    });
    assert.equal(u2Trash.status, 200);
    assert.equal(u2Trash.data.items.length, 0);

    // Verify Budi sees his own trash item
    const u1Trash = await jsonReq<{ items: Array<{ id: string; filename: string }> }>(baseUrl, '/api/files/trash', {
      cookie: u1Cookie,
    });
    assert.equal(u1Trash.status, 200);
    assert.equal(u1Trash.data.items.length, 1);
    const budiTrashId = u1Trash.data.items[0].id;

    // Cross-user restore attempt by Sari fails with 403
    const crossRestore = await jsonReq<{ error: string }>(baseUrl, '/api/files/trash/restore', {
      method: 'POST',
      cookie: u2Cookie,
      csrf: u2Csrf,
      body: { id: budiTrashId },
    });
    assert.equal(crossRestore.status, 403);

    // 10. Admin checks Trash (sees Budi's item with owner attribution) and restores it into Budi's RENAMED folder!
    const adminTrash = await jsonReq<{
      items: Array<{ id: string; filename: string; owner_username: string; owner_display_name: string }>;
    }>(baseUrl, '/api/files/trash', { cookie: adminCookie });
    assert.equal(adminTrash.status, 200);
    assert.equal(adminTrash.data.items.length, 1);
    assert.equal(adminTrash.data.items[0].owner_username, 'budi');
    assert.equal(adminTrash.data.items[0].owner_display_name, 'Budi Baru');

    const adminRestore = await jsonReq<{ ok: boolean }>(baseUrl, '/api/files/trash/restore', {
      method: 'POST',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: { id: budiTrashId },
    });
    assert.equal(adminRestore.status, 200);
    assert.equal(fs.existsSync(path.join(renamedPhysicalDir, 'Document', 'catatan.txt')), true);

    // 11. Admin renames Standard User via PATCH /api/users/:id -> physical folder updates again cleanly
    const adminRename = await jsonReq<{ user: { displayName: string; homeFolderName: string } }>(
      baseUrl,
      `/api/users/${createU1.data.user.id}`,
      {
        method: 'PATCH',
        cookie: adminCookie,
        csrf: adminCsrf,
        body: { displayName: 'Budi Final' },
      }
    );
    assert.equal(adminRename.status, 200);
    assert.equal(adminRename.data.user.homeFolderName, 'Budi Final');
    const finalPhysicalDir = path.join(fakeDiskMount, 'Team', 'Sales', 'Budi Final');
    assert.equal(fs.existsSync(path.join(finalPhysicalDir, 'Document', 'catatan.txt')), true);

    // 12. Admin updates global system language -> persists globally via /api/auth/status and /api/settings
    const saveLang = await jsonReq<{ system: { language: string } }>(baseUrl, '/api/settings/system', {
      method: 'PATCH',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: { systemName: 'MONOLITH', language: 'id' },
    });
    assert.equal(saveLang.status, 200);
    assert.equal(saveLang.data.system.language, 'id');

    const statusLang = await jsonReq<{ language: string }>(baseUrl, '/api/auth/status');
    assert.equal(statusLang.status, 200);
    assert.equal(statusLang.data.language, 'id');
  } finally {
    server.close();
    if (prevHomeRoot === undefined) {
      delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
    } else {
      process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
    }
    if (prevMountsFile === undefined) {
      delete process.env.MONOLITH_DISK_MOUNTS_FILE;
    } else {
      process.env.MONOLITH_DISK_MOUNTS_FILE = prevMountsFile;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
