import Busboy from 'busboy';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Router, type Response } from 'express';
import { querySystemAnalytics, type AnalyticsRange } from '../analyticsService.ts';
import { isInstalledInstance, MONOLITH_VERSION } from '../config.ts';
import { buildUserAvatarUrl, parseUserPreferences, toSafeUser, type UserRecord } from '../db.ts';
import { sampleHardwareSnapshot } from '../hardwareMonitor.ts';
import { sampleNetworkTelemetry } from '../networkMonitor.ts';
import {
  detectMountedDisks,
  resolveDiskMountById,
  resolveUserHomePath,
  resolveUserHomeRootParent,
} from '../diskService.ts';
import {
  calculateDirectorySize,
  ensureUserHomeDir,
  getMimeType,
  provisionStandardUserHome,
  renameAssignedUserHomeFolder,
} from '../fsService.ts';
import {
  createAuthMiddleware,
  getClientIp,
  requireMasterAdmin,
  type AppServices,
  type AuthedRequest,
} from '../middleware.ts';
import {
  checkRateLimit,
  hashPassword,
  resolveSafePath,
  sanitizeFilename,
  validatePasswordStrength,
  validateUsername,
  verifyPassword,
} from '../security.ts';
import {
  applyHostNetworkViaHelper,
  computeNetworkRedirectUrl,
  detectLiveNetworkDefaults,
  readHostNetworkState,
  validateNetworkUpdatePayload,
  type NetworkConfigState,
} from '../networkConfig.ts';
import { PUBLIC_ERROR_MESSAGES, sanitizePublicError } from '../errorSanitizer.ts';
import {
  getUpdateArchitectureSummary,
  readUpdateStatusSnapshot,
  resolveUpdateDriverForFilename,
  triggerMonasServiceRestart,
  writeUpdateStatusSnapshot,
} from '../updates/index.ts';
import {
  buildDrivesOverviewPayload,
  StorageManagerService,
  type AccessMode,
  type StorageInventory,
  type SupportedFilesystemId,
} from '../storageManagerService.ts';
import {
  SystemMaintenanceService,
  validateMaintenanceConfirmation,
} from '../systemMaintenanceService.ts';
import { getPowerHelperStatus, SystemPowerService } from '../systemPowerService.ts';

const SUPPORTED_LANGUAGES = new Set([
  'en-US',
  'id',
  'fr',
  'de',
  'ja',
  'zh',
  'ko',
  'hi',
  'ar',
  'ms',
  'es',
  'pt',
]);

function readOsRelease(): string {
  try {
    if (fs.existsSync('/etc/os-release')) {
      const content = fs.readFileSync('/etc/os-release', 'utf8');
      const match = /^PRETTY_NAME="?(.*?)"?$/m.exec(content);
      if (match?.[1]) return match[1];
    }
  } catch {
    // ignore
  }
  return `${os.type()} ${os.release()}`;
}

function getLanIps(): string[] {
  const nets = os.networkInterfaces();
  const ips: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const net of entries) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return ips.length > 0 ? ips : ['127.0.0.1'];
}

function isValidImageSignature(filePath: string, ext: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    if (bytesRead < 4) return false;
    if (ext === '.png') {
      return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    }
    if (ext === '.jpg' || ext === '.jpeg') {
      return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    }
    if (ext === '.webp') {
      return (
        bytesRead >= 12 &&
        buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buf.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    }
    return false;
  } catch {
    return false;
  }
}

export function createAdminAndSystemRouters(services: AppServices) {
  const requireAuth = createAuthMiddleware(services);

  // /api/folders -> alias for folder creation
  const foldersRouter = Router();
  foldersRouter.use(requireAuth);
  foldersRouter.post('/create', (_req: AuthedRequest, res) => {
    res.redirect(307, '/api/files/folder');
  });

  // /api/users
  const usersRouter = Router();
  usersRouter.use(requireAuth);

  const removeStoredAvatarFile = (avatarFilename: string | null | undefined) => {
    if (!avatarFilename) return;
    try {
      const safeName = sanitizeFilename(avatarFilename);
      const oldPath = resolveSafePath(services.paths.avatarsDir, safeName);
      if (fs.existsSync(oldPath)) {
        fs.rmSync(oldPath, { force: true });
      }
    } catch {
      // ignore stale/invalid path
    }
  };

  const handleAvatarUpload = (req: AuthedRequest, res: Response, targetUserId: string) => {
    const targetRow = services.db.db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId) as
      | UserRecord
      | undefined;
    if (!targetRow) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    fs.mkdirSync(services.paths.avatarsDir, { recursive: true });

    const busboy = Busboy({
      headers: req.headers,
      limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    });

    let savedFilename = '';
    let savedDestPath = '';
    let savedExt = '';
    let uploadErr = '';
    let writePromise: Promise<void> | null = null;

    busboy.on('file', (fieldname, stream, info) => {
      if (fieldname !== 'avatar' && fieldname !== 'file') {
        stream.resume();
        return;
      }
      const ext = path.extname(info.filename || '').toLowerCase();
      if (!['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
        stream.resume();
        uploadErr = 'Profile photo must be JPG, PNG, or WEBP.';
        return;
      }
      const safeUid = sanitizeFilename(targetRow.id);
      const fname = `avatar_${safeUid}_${crypto.randomUUID()}${ext}`;
      const dest = resolveSafePath(services.paths.avatarsDir, fname);
      savedFilename = fname;
      savedDestPath = dest;
      savedExt = ext;

      const out = fs.createWriteStream(dest);
      let truncated = false;
      stream.on('limit', () => {
        truncated = true;
        uploadErr = 'Profile photo exceeds maximum size (5 MB).';
      });
      writePromise = new Promise<void>((resolve) => {
        out.on('finish', () => {
          if (truncated && fs.existsSync(dest)) {
            fs.rmSync(dest, { force: true });
            savedFilename = '';
          }
          resolve();
        });
        out.on('error', () => {
          uploadErr = 'Failed to save profile photo.';
          savedFilename = '';
          resolve();
        });
      });
      stream.pipe(out);
    });

    busboy.on('error', (err: Error) => {
      if (savedDestPath && fs.existsSync(savedDestPath)) {
        fs.rmSync(savedDestPath, { force: true });
      }
      if (!res.headersSent) {
        const clean = sanitizePublicError(err, 'generic');
        res.status(clean.status).json({ error: clean.message });
      }
    });

    busboy.on('finish', async () => {
      if (writePromise) {
        await writePromise;
      }
      if (uploadErr || !savedFilename || !savedDestPath || !fs.existsSync(savedDestPath)) {
        if (savedDestPath && fs.existsSync(savedDestPath)) {
          fs.rmSync(savedDestPath, { force: true });
        }
        res.status(400).json({ error: uploadErr || 'Profile photo upload failed.' });
        return;
      }

      if (!isValidImageSignature(savedDestPath, savedExt)) {
        fs.rmSync(savedDestPath, { force: true });
        res.status(400).json({ error: 'Uploaded file is not a valid JPG, PNG, or WEBP image.' });
        return;
      }

      const previousFilename = targetRow.avatar_filename;
      services.db.db
        .prepare('UPDATE users SET avatar_filename = ?, updated_at = ? WHERE id = ?')
        .run(savedFilename, new Date().toISOString(), targetRow.id);

      if (previousFilename && previousFilename !== savedFilename) {
        removeStoredAvatarFile(previousFilename);
      }

      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'user.avatar_update',
        target: targetRow.username,
        details: 'Updated profile photo',
        ipAddress: getClientIp(req),
      });

      const updated = services.db.db.prepare('SELECT * FROM users WHERE id = ?').get(targetRow.id) as unknown as UserRecord;
      res.status(201).json({ user: toSafeUser(updated) });
    });

    req.pipe(busboy);
  };

  const handleAvatarDelete = (req: AuthedRequest, res: Response, targetUserId: string) => {
    const targetRow = services.db.db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId) as
      | UserRecord
      | undefined;
    if (!targetRow) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    if (targetRow.avatar_filename) {
      removeStoredAvatarFile(targetRow.avatar_filename);
    }

    services.db.db
      .prepare("UPDATE users SET avatar_filename = '', updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), targetRow.id);

    services.db.logActivity({
      userId: req.auth!.user.id,
      username: req.auth!.user.username,
      action: 'user.avatar_remove',
      target: targetRow.username,
      details: 'Removed profile photo',
      ipAddress: getClientIp(req),
    });

    const updated = services.db.db.prepare('SELECT * FROM users WHERE id = ?').get(targetRow.id) as unknown as UserRecord;
    res.json({ user: toSafeUser(updated) });
  };

  usersRouter.get('/avatar/:userId', (req: AuthedRequest, res) => {
    try {
      const targetUserId = sanitizeFilename(req.params.userId);
      const row = services.db.db
        .prepare('SELECT avatar_filename FROM users WHERE id = ?')
        .get(targetUserId) as { avatar_filename?: string } | undefined;
      if (!row?.avatar_filename) {
        res.status(404).json({ error: 'Profile photo not found.' });
        return;
      }
      const fname = sanitizeFilename(row.avatar_filename);
      const target = resolveSafePath(services.paths.avatarsDir, fname);
      if (!fs.existsSync(target)) {
        res.status(404).json({ error: 'Profile photo not found.' });
        return;
      }
      res.setHeader('Content-Type', getMimeType(fname));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      fs.createReadStream(target).pipe(res);
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'generic');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  usersRouter.post('/me/avatar', (req: AuthedRequest, res) => {
    handleAvatarUpload(req, res, req.auth!.user.id);
  });

  usersRouter.delete('/me/avatar', (req: AuthedRequest, res) => {
    handleAvatarDelete(req, res, req.auth!.user.id);
  });

  const getUserHomeUsedBytes = (safe: ReturnType<typeof toSafeUser>): number => {
    try {
      const targetDir = ensureUserHomeDir(services.paths, safe);
      return calculateDirectorySize(targetDir);
    } catch {
      return 0;
    }
  };

  usersRouter.patch('/me/profile', (req: AuthedRequest, res) => {
    const rawName = req.body?.displayName;
    if (typeof rawName !== 'string' || !rawName.trim()) {
      res.status(400).json({ error: 'Display name is required.' });
      return;
    }
    const cleanDisplay = rawName.trim().slice(0, 64);
    const currentRow = services.db.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(req.auth!.user.id) as UserRecord | undefined;
    if (!currentRow) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    let nextHomeScope = currentRow.home_scope === 'disk' ? 'disk' : 'personal';
    let nextHomeDiskId = currentRow.home_disk_id || '';
    let nextHomeParentPath = currentRow.home_parent_path || '';
    let nextHomeFolderName = currentRow.home_folder_name || '';

    if (currentRow.role === 'standard') {
      try {
        const renamed = renameAssignedUserHomeFolder({
          paths: services.paths,
          user: toSafeUser(currentRow),
          newDisplayName: cleanDisplay,
        });
        nextHomeScope = renamed.homeScope;
        nextHomeDiskId = renamed.homeDiskId;
        nextHomeParentPath = renamed.homeParentPath;
        nextHomeFolderName = renamed.homeFolderName;
      } catch (err: unknown) {
        const clean = sanitizePublicError(err, 'generic');
        res.status(clean.status).json({ error: clean.message });
        return;
      }
    }

    services.db.db
      .prepare(
        `UPDATE users
         SET display_name = ?, home_scope = ?, home_disk_id = ?, home_parent_path = ?, home_folder_name = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        cleanDisplay,
        nextHomeScope,
        nextHomeDiskId,
        nextHomeParentPath,
        nextHomeFolderName,
        new Date().toISOString(),
        req.auth!.user.id
      );

    services.db.logActivity({
      userId: req.auth!.user.id,
      username: req.auth!.user.username,
      action: 'user.profile_update',
      target: req.auth!.user.username,
      details: `Updated display name to "${cleanDisplay}"`,
      ipAddress: getClientIp(req),
    });

    const updated = services.db.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(req.auth!.user.id) as unknown as UserRecord;
    res.json({ user: toSafeUser(updated) });
  });

  usersRouter.post('/:id/avatar', requireMasterAdmin, (req: AuthedRequest, res) => {
    handleAvatarUpload(req, res, req.params.id);
  });

  usersRouter.delete('/:id/avatar', requireMasterAdmin, (req: AuthedRequest, res) => {
    handleAvatarDelete(req, res, req.params.id);
  });

  usersRouter.get('/storage-targets', requireMasterAdmin, (_req: AuthedRequest, res) => {
    const sysParent = resolveUserHomeRootParent(services.paths);
    let sysTotal = 0;
    let sysFree = 0;
    try {
      const st = fs.statfsSync(sysParent);
      sysTotal = st.blocks * st.bsize;
      sysFree = st.bavail * st.bsize;
    } catch {
      // ignore
    }

    const writableDisks = detectMountedDisks(services.paths).filter((d) => !d.readOnly);
    const targets = [
      {
        key: 'personal',
        scope: 'personal' as const,
        diskId: '',
        label: 'System Storage',
        fsType: 'HOME',
        mountPoint: sysParent,
        totalBytes: sysTotal,
        freeBytes: sysFree,
      },
      ...writableDisks.map((d) => ({
        key: `disk:${d.id}`,
        scope: 'disk' as const,
        diskId: d.id,
        label: d.label,
        fsType: d.fsType,
        mountPoint: d.mountPoint,
        totalBytes: d.totalBytes,
        freeBytes: d.freeBytes,
      })),
    ];
    res.json({ targets });
  });

  usersRouter.get('/storage-folders', requireMasterAdmin, (req: AuthedRequest, res) => {
    try {
      const scope = req.query.scope === 'disk' ? 'disk' : 'personal';
      const diskId = typeof req.query.diskId === 'string' ? req.query.diskId : '';
      const relPath = typeof req.query.path === 'string' ? req.query.path.replace(/^\/+|\/+$/g, '') : '';

      const baseRoot =
        scope === 'disk'
          ? resolveDiskMountById(services.paths, diskId, true).mountPoint
          : resolveUserHomeRootParent(services.paths);

      const targetDir = relPath ? resolveSafePath(baseRoot, relPath) : baseRoot;
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        res.status(404).json({ error: 'Selected folder does not exist.' });
        return;
      }

      const dirents = fs.readdirSync(targetDir, { withFileTypes: true });
      const folders = dirents
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => ({
          name: d.name,
          relPath: relPath ? `${relPath}/${d.name}` : d.name,
        }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

      res.json({ currentPath: relPath, folders });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'generic');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  usersRouter.get('/list', requireMasterAdmin, (_req, res) => {
    const rows = services.db.db.prepare('SELECT * FROM users ORDER BY created_at ASC').all() as unknown as UserRecord[];
    const disks = detectMountedDisks(services.paths);
    const diskMap = new Map(disks.map((d) => [d.id, d]));

    const users = rows.map((row) => {
      const safe = toSafeUser(row);
      const usedBytes = getUserHomeUsedBytes(safe);
      let storageLocationLabel = safe.homeFolderName || safe.username;
      if (safe.role === 'standard') {
        const rootLabel =
          safe.homeScope === 'disk'
            ? diskMap.get(safe.homeDiskId)?.label || safe.homeDiskId || 'Disk'
            : 'System';
        const parts = [rootLabel, safe.homeParentPath, safe.homeFolderName || safe.displayName].filter(Boolean);
        storageLocationLabel = parts.join(' / ');
      }
      return { ...safe, usedBytes, storageLocationLabel };
    });
    res.json({ users });
  });

  usersRouter.post('/create', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      const { username, displayName, password, role, quotaGb, homeScope, homeDiskId, homeParentPath } = req.body ?? {};
      if (typeof username !== 'string' || !validateUsername(username.trim())) {
        res.status(400).json({ error: 'Username must be 2–32 characters (letters, numbers, ., _, -).' });
        return;
      }
      const cleanUsername = username.trim();
      const passErr = validatePasswordStrength(password);
      if (passErr) {
        res.status(400).json({ error: passErr });
        return;
      }
      const existing = services.db.db.prepare('SELECT id FROM users WHERE username = ?').get(cleanUsername);
      if (existing) {
        res.status(409).json({ error: 'Username already exists.' });
        return;
      }

      const validRole = role === 'master_admin' ? 'master_admin' : 'standard';
      const cleanDisplay =
        typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 64) : cleanUsername;
      const quotaBytes = Math.max(0, Math.round((Number(quotaGb) || 0) * 1024 * 1024 * 1024));
      const passwordHash = await hashPassword(password);
      const userId = crypto.randomUUID();
      const now = new Date().toISOString();

      let assignedScope: 'personal' | 'disk' = 'personal';
      let assignedDiskId = '';
      let assignedParentPath = '';
      let assignedFolderName = '';

      if (validRole === 'standard') {
        const provisioned = provisionStandardUserHome({
          paths: services.paths,
          username: cleanUsername,
          displayName: cleanDisplay,
          homeScope: homeScope === 'disk' ? 'disk' : 'personal',
          homeDiskId: typeof homeDiskId === 'string' ? homeDiskId : '',
          homeParentPath: typeof homeParentPath === 'string' ? homeParentPath : '',
        });
        assignedScope = provisioned.homeScope;
        assignedDiskId = provisioned.homeDiskId;
        assignedParentPath = provisioned.homeParentPath;
        assignedFolderName = provisioned.homeFolderName;
      } else {
        ensureUserHomeDir(services.paths, cleanUsername);
      }

      services.db.db
        .prepare(
          `INSERT INTO users (id, username, display_name, role, disabled, password_hash, quota_bytes, avatar_filename, home_scope, home_disk_id, home_parent_path, home_folder_name, preferences_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          userId,
          cleanUsername,
          cleanDisplay,
          validRole,
          passwordHash,
          quotaBytes,
          assignedScope,
          assignedDiskId,
          assignedParentPath,
          assignedFolderName,
          JSON.stringify(parseUserPreferences(null)),
          now,
          now
        );

      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'user.create',
        target: cleanUsername,
        details:
          validRole === 'standard'
            ? `Role: standard · Home: ${assignedScope === 'disk' ? assignedDiskId : 'System'}/${assignedParentPath ? `${assignedParentPath}/` : ''}${assignedFolderName}`
            : `Role: ${validRole}`,
        ipAddress: getClientIp(req),
      });

      const created = services.db.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as unknown as UserRecord;
      res.status(201).json({ user: toSafeUser(created) });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'generic');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  usersRouter.patch('/:id', requireMasterAdmin, async (req: AuthedRequest, res) => {
    const targetId = req.params.id;
    const row = services.db.db.prepare('SELECT * FROM users WHERE id = ?').get(targetId) as UserRecord | undefined;
    if (!row) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    const { displayName, role, disabled, quotaGb, password, homeScope, homeDiskId, homeParentPath } = req.body ?? {};
    const nextDisplay =
      typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 64) : row.display_name;
    const nextRole = role === 'master_admin' || role === 'standard' ? role : row.role;
    const nextDisabled = typeof disabled === 'boolean' ? (disabled ? 1 : 0) : row.disabled;
    const nextQuotaBytes =
      quotaGb !== undefined ? Math.max(0, Math.round((Number(quotaGb) || 0) * 1024 * 1024 * 1024)) : row.quota_bytes;

    // Prevent disabling or demoting the last active master_admin
    if (row.role === 'master_admin' && (nextRole !== 'master_admin' || nextDisabled === 1)) {
      const activeAdmins = services.db.db
        .prepare("SELECT COUNT(*) as count FROM users WHERE role = 'master_admin' AND disabled = 0 AND id != ?")
        .get(row.id) as { count: number };
      if (activeAdmins.count === 0) {
        res.status(400).json({ error: 'Cannot disable or demote the last active Master Administrator.' });
        return;
      }
    }

    let nextPasswordHash = row.password_hash;
    if (typeof password === 'string' && password.length > 0) {
      const err = validatePasswordStrength(password);
      if (err) {
        res.status(400).json({ error: err });
        return;
      }
      nextPasswordHash = await hashPassword(password);
    }

    let nextHomeScope: 'personal' | 'disk' = row.home_scope === 'disk' ? 'disk' : 'personal';
    let nextHomeDiskId = row.home_disk_id || '';
    let nextHomeParentPath = row.home_parent_path || '';
    let nextHomeFolderName = row.home_folder_name || '';

    const storageLocationProvided =
      homeScope !== undefined || homeDiskId !== undefined || homeParentPath !== undefined;

    if (nextRole === 'standard') {
      const shouldSyncFolder =
        nextDisplay !== row.display_name ||
        row.role !== 'standard' ||
        storageLocationProvided ||
        !row.home_folder_name;

      if (shouldSyncFolder) {
        try {
          const updatedHome = renameAssignedUserHomeFolder({
            paths: services.paths,
            user: toSafeUser(row),
            newDisplayName: nextDisplay,
            ...(homeScope !== undefined ? { nextHomeScope: homeScope === 'disk' ? 'disk' : 'personal' } : {}),
            ...(homeDiskId !== undefined ? { nextHomeDiskId: String(homeDiskId || '') } : {}),
            ...(homeParentPath !== undefined ? { nextHomeParentPath: String(homeParentPath || '') } : {}),
          });
          nextHomeScope = updatedHome.homeScope;
          nextHomeDiskId = updatedHome.homeDiskId;
          nextHomeParentPath = updatedHome.homeParentPath;
          nextHomeFolderName = updatedHome.homeFolderName;
        } catch (err: unknown) {
          const clean = sanitizePublicError(err, 'generic');
          res.status(clean.status).json({ error: clean.message });
          return;
        }
      }
    } else {
      ensureUserHomeDir(services.paths, row.username);
    }

    services.db.db
      .prepare(
        `UPDATE users
         SET display_name = ?, role = ?, disabled = ?, quota_bytes = ?, password_hash = ?,
             home_scope = ?, home_disk_id = ?, home_parent_path = ?, home_folder_name = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextDisplay,
        nextRole,
        nextDisabled,
        nextQuotaBytes,
        nextPasswordHash,
        nextHomeScope,
        nextHomeDiskId,
        nextHomeParentPath,
        nextHomeFolderName,
        new Date().toISOString(),
        targetId
      );

    if (nextDisabled === 1) {
      services.db.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
    }

    services.db.logActivity({
      userId: req.auth!.user.id,
      username: req.auth!.user.username,
      action: 'user.update',
      target: row.username,
      details: 'Updated account settings',
      ipAddress: getClientIp(req),
    });

    const updated = services.db.db.prepare('SELECT * FROM users WHERE id = ?').get(targetId) as unknown as UserRecord;
    res.json({ user: toSafeUser(updated) });
  });

  usersRouter.delete('/:id', requireMasterAdmin, (req: AuthedRequest, res) => {
    const targetId = req.params.id;
    if (targetId === req.auth!.user.id) {
      res.status(400).json({ error: 'You cannot delete your own active account.' });
      return;
    }
    const row = services.db.db.prepare('SELECT * FROM users WHERE id = ?').get(targetId) as UserRecord | undefined;
    if (!row) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    if (row.role === 'master_admin') {
      const remaining = services.db.db
        .prepare("SELECT COUNT(*) as count FROM users WHERE role = 'master_admin' AND id != ?")
        .get(targetId) as { count: number };
      if (remaining.count === 0) {
        res.status(400).json({ error: 'Cannot delete the last Master Administrator.' });
        return;
      }
    }

    removeStoredAvatarFile(row.avatar_filename);
    services.db.db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
    services.db.logActivity({
      userId: req.auth!.user.id,
      username: req.auth!.user.username,
      action: 'user.delete',
      target: row.username,
      details: 'Account removed (personal files preserved on disk)',
      ipAddress: getClientIp(req),
    });
    res.json({ ok: true });
  });

  // /api/storage
  const storageRouter = Router();
  storageRouter.use(requireAuth);

  const storageManager = services.storageManager || new StorageManagerService(services.paths, undefined, services.db);
  const powerService = services.powerService || new SystemPowerService();
  const maintenanceService = services.maintenanceService || new SystemMaintenanceService(services.paths);

  storageRouter.get('/overview', (req: AuthedRequest, res) => {
    let statTarget = services.paths.storageRoot;
    if (req.auth!.user.role === 'standard' && req.auth!.user.homeScope === 'disk' && req.auth!.user.homeDiskId) {
      try {
        statTarget = resolveDiskMountById(services.paths, req.auth!.user.homeDiskId, false).mountPoint;
      } catch {
        statTarget = services.paths.storageRoot;
      }
    }

    const fsStats = fs.statfsSync(statTarget);
    const totalBytes = fsStats.blocks * fsStats.bsize;
    const freeBytes = fsStats.bavail * fsStats.bsize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);

    const usersSize = calculateDirectorySize(services.paths.usersDir);
    const trashSize = calculateDirectorySize(services.paths.trashDir);

    const currentUserUsed = getUserHomeUsedBytes(req.auth!.user);

    let userBreakdown: Array<{
      id: string;
      username: string;
      displayName: string;
      avatarUrl: string | null;
      usedBytes: number;
      quotaBytes: number;
    }> = [];

    let drivesSummary:
      | {
          formattedTotalBytes: number;
          formattedUsedBytes: number;
          formattedFreeBytes: number;
          usagePercent: number;
          items: Array<{
            kind: 'partition' | 'disk';
            id: string;
            diskName: string;
            diskPath: string;
            partName?: string;
            partPath?: string;
            label: string;
            model: string;
            fsType: string;
            sizeBytes: number;
            totalBytes: number;
            usedBytes: number;
            freeBytes: number;
            mounted: boolean;
            mountPoint: string;
            diskId: string | null;
            isFormatted: boolean;
            isSystemDisk: boolean;
            isSystemPartition: boolean;
            deviceTypeLabel: string;
            readOnly: boolean;
          }>;
        }
      | undefined;

    if (req.auth!.user.role === 'master_admin') {
      const rows = services.db.db.prepare('SELECT * FROM users ORDER BY created_at ASC').all() as unknown as UserRecord[];
      userBreakdown = rows.map((u) => {
        const safe = toSafeUser(u);
        return {
          id: safe.id,
          username: safe.username,
          displayName: safe.displayName,
          avatarUrl: safe.avatarUrl,
          usedBytes: getUserHomeUsedBytes(safe),
          quotaBytes: safe.quotaBytes,
        };
      });

      let inventory: StorageInventory | null = null;
      try {
        inventory = storageManager.getInventory();
      } catch {
        inventory = null;
      }
      drivesSummary = buildDrivesOverviewPayload(inventory, {
        storageRoot: statTarget,
        totalBytes,
        usedBytes,
        freeBytes,
      });
    }

    res.json({
      storageRoot: statTarget,
      totalBytes,
      usedBytes,
      freeBytes,
      usagePercent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0,
      breakdown: {
        usersBytes: usersSize,
        trashBytes: trashSize,
      },
      currentUser: {
        usedBytes: currentUserUsed,
        quotaBytes: req.auth!.user.quotaBytes,
      },
      users: userBreakdown,
      ...(drivesSummary ? { drives: drivesSummary } : {}),
    });
  });

  const handleStorageError = (res: Response, err: unknown) => {
    const clean = sanitizePublicError(err, 'storage');
    res.status(clean.status).json({ error: clean.message });
  };

  storageRouter.get('/devices', requireMasterAdmin, (_req: AuthedRequest, res) => {
    try {
      const inventory = storageManager.getInventory();
      res.json(inventory);
    } catch (err: unknown) {
      handleStorageError(res, err);
    }
  });

  storageRouter.post('/devices/:diskName/partition-table', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      if (req.body?.confirm !== true) {
        res.status(400).json({ error: 'Explicit destructive confirmation is required to initialize GPT.' });
        return;
      }
      const inventory = await storageManager.initializeGpt(req.params.diskName);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'storage.gpt_init',
        target: req.params.diskName,
        details: 'Initialized GPT partition table',
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, inventory });
    } catch (err: unknown) {
      handleStorageError(res, err);
    }
  });

  storageRouter.post('/devices/:diskName/partitions', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      if (req.body?.confirm !== true) {
        res.status(400).json({ error: 'Explicit confirmation is required to modify disk partitions.' });
        return;
      }
      const mode = req.body?.mode === 'custom' || req.body?.mode === 'split' ? req.body.mode : 'full';
      const inventory = await storageManager.createPartitions({
        diskName: req.params.diskName,
        mode,
        sizeMb: req.body?.sizeMb !== undefined ? Number(req.body.sizeMb) : undefined,
        partitions: Array.isArray(req.body?.partitions) ? req.body.partitions : undefined,
        initGptIfNeeded: Boolean(req.body?.initGptIfNeeded),
        fsType: typeof req.body?.fsType === 'string' && req.body.fsType ? (req.body.fsType as SupportedFilesystemId) : undefined,
        label: typeof req.body?.label === 'string' ? req.body.label : undefined,
        autoMountAfter: Boolean(req.body?.autoMountAfter),
      });
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'storage.part_create',
        target: req.params.diskName,
        details: `Created partition(s) [mode=${mode}${req.body?.fsType ? `, fs=${req.body.fsType}` : ''}]`,
        ipAddress: getClientIp(req),
      });
      res.status(201).json({ ok: true, inventory });
    } catch (err: unknown) {
      handleStorageError(res, err);
    }
  });

  storageRouter.delete('/partitions/:partName', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      if (req.body?.confirm !== true) {
        res.status(400).json({ error: 'Explicit destructive confirmation is required to delete a partition.' });
        return;
      }
      const inventory = await storageManager.deletePartition(req.params.partName);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'storage.part_delete',
        target: req.params.partName,
        details: 'Deleted partition',
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, inventory });
    } catch (err: unknown) {
      handleStorageError(res, err);
    }
  });

  storageRouter.post('/partitions/:partName/format', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      if (req.body?.confirm !== true) {
        res.status(400).json({ error: 'Explicit destructive confirmation is required to format a partition.' });
        return;
      }
      const fsType = String(req.body?.fsType || '');
      const label = typeof req.body?.label === 'string' ? req.body.label : '';
      const inventory = await storageManager.formatPartition({
        partName: req.params.partName,
        fsType,
        label,
        mountAfter: Boolean(req.body?.mountAfter),
        mountFolder: typeof req.body?.mountFolder === 'string' ? req.body.mountFolder : undefined,
        accessMode: req.body?.accessMode === 'ro' ? 'ro' : 'rw',
      });
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'storage.format',
        target: req.params.partName,
        details: `Formatted as ${fsType.toUpperCase()}${label ? ` (${label})` : ''}`,
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, inventory });
    } catch (err: unknown) {
      handleStorageError(res, err);
    }
  });

  storageRouter.post('/partitions/:partName/mount', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      const result = await storageManager.mountPartition({
        partName: req.params.partName,
        mountFolder: typeof req.body?.mountFolder === 'string' ? req.body.mountFolder : undefined,
        accessMode: req.body?.accessMode === 'ro' ? 'ro' : 'rw',
      });
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'storage.mount',
        target: req.params.partName,
        details: `Mounted at ${result.mountPoint} (${req.body?.accessMode === 'ro' ? 'Read-Only' : 'Read & Write'})`,
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      handleStorageError(res, err);
    }
  });

  storageRouter.post('/partitions/:partName/unmount', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      const inventory = await storageManager.unmountPartition(req.params.partName);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'storage.unmount',
        target: req.params.partName,
        details: 'Unmounted storage partition',
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, inventory });
    } catch (err: unknown) {
      handleStorageError(res, err);
    }
  });

  storageRouter.patch('/partitions/:partName/label', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      const label = typeof req.body?.label === 'string' ? req.body.label : '';
      const inventory = await storageManager.setPartitionLabel(req.params.partName, label);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'storage.label',
        target: req.params.partName,
        details: `Changed volume label to "${label || '(empty)'}"`,
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, inventory });
    } catch (err: unknown) {
      handleStorageError(res, err);
    }
  });

  storageRouter.patch('/partitions/:partName/permissions', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      const accessMode: AccessMode = req.body?.accessMode === 'ro' ? 'ro' : 'rw';
      const inventory = await storageManager.setPartitionPermissions({
        partName: req.params.partName,
        accessMode,
        ownerUser: typeof req.body?.ownerUser === 'string' ? req.body.ownerUser : undefined,
        dirMode: typeof req.body?.dirMode === 'string' ? req.body.dirMode : undefined,
        fileMode: typeof req.body?.fileMode === 'string' ? req.body.fileMode : undefined,
      });
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'storage.permissions',
        target: req.params.partName,
        details: `Updated access permissions (${accessMode === 'ro' ? 'Read Only' : 'Read & Write'}, dir=${req.body?.dirMode || '0755'}, file=${req.body?.fileMode || '0644'})`,
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, inventory });
    } catch (err: unknown) {
      handleStorageError(res, err);
    }
  });

  storageRouter.patch('/partitions/:partName/automount', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      const enabled = Boolean(req.body?.enabled);
      const inventory = await storageManager.setAutoMount({
        partName: req.params.partName,
        enabled,
        mountFolder: typeof req.body?.mountFolder === 'string' ? req.body.mountFolder : undefined,
        accessMode: req.body?.accessMode === 'ro' ? 'ro' : 'rw',
      });
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'storage.automount',
        target: req.params.partName,
        details: enabled ? 'Enabled UUID auto-mount in /etc/fstab' : 'Disabled UUID auto-mount in /etc/fstab',
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, inventory });
    } catch (err: unknown) {
      handleStorageError(res, err);
    }
  });

  storageRouter.post('/devices/:diskName/eject', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      const inventory = await storageManager.ejectDisk(req.params.diskName);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'storage.eject',
        target: req.params.diskName,
        details: 'Safely unmounted and ejected removable USB drive',
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, inventory });
    } catch (err: unknown) {
      handleStorageError(res, err);
    }
  });

  // /api/activity (Master Administrator only)
  const activityRouter = Router();
  activityRouter.use(requireAuth, requireMasterAdmin);

  activityRouter.get('/hardware', (_req: AuthedRequest, res) => {
    res.json(sampleHardwareSnapshot());
  });

  activityRouter.get('/analytics', (req: AuthedRequest, res) => {
    const rawRange = typeof req.query.range === 'string' ? req.query.range : '24h';
    const range: AnalyticsRange =
      rawRange === '1h' || rawRange === '24h' || rawRange === '7d' || rawRange === '30d' || rawRange === 'all'
        ? rawRange
        : '24h';
    res.json(querySystemAnalytics(services.db, range));
  });

  activityRouter.get('/list', (req: AuthedRequest, res) => {
    services.db.pruneExpiredSessions();
    const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 120));
    const categoryRaw = typeof req.query.category === 'string' ? req.query.category : typeof req.query.filter === 'string' ? req.query.filter : 'all';
    const category = categoryRaw === 'auth' || categoryRaw === 'file' || categoryRaw === 'user' ? categoryRaw : 'all';
    const searchRaw = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';

    const rawSessions = services.db.db
      .prepare(
        `SELECT s.user_id as userId, u.username, u.display_name as displayName, u.avatar_filename as avatarFilename, s.ip_address as ipAddress, s.last_seen_at as lastSeenAt, s.created_at as createdAt
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.expires_at > ?
         ORDER BY s.last_seen_at DESC`
      )
      .all(new Date().toISOString()) as Array<{
      userId: string;
      username: string;
      displayName: string;
      avatarFilename: string;
      ipAddress: string;
      lastSeenAt: string;
      createdAt: string;
    }>;

    const onlineUserIds = new Set<string>();
    const latestSessionByUser = new Map<
      string,
      { count: number; ipAddress: string; lastSeenAt: string; sessionStartedAt: string }
    >();
    for (const s of rawSessions) {
      onlineUserIds.add(s.userId);
      const existing = latestSessionByUser.get(s.userId);
      if (!existing) {
        latestSessionByUser.set(s.userId, {
          count: 1,
          ipAddress: s.ipAddress || '',
          lastSeenAt: s.lastSeenAt,
          sessionStartedAt: s.createdAt,
        });
      } else {
        existing.count += 1;
      }
    }

    const activeSessions = rawSessions.map(({ avatarFilename, ...s }) => ({
      ...s,
      avatarUrl: buildUserAvatarUrl(s.userId, avatarFilename),
    }));

    const allUsers = services.db.db
      .prepare('SELECT id, username, display_name, role, disabled, avatar_filename FROM users ORDER BY created_at ASC')
      .all() as Array<{
      id: string;
      username: string;
      display_name: string;
      role: 'master_admin' | 'standard';
      disabled: number;
      avatar_filename: string;
    }>;

    const lastLogins = services.db.db
      .prepare(
        `SELECT user_id, MAX(created_at) as last_login_at
         FROM activity_logs
         WHERE action IN ('auth.login', 'system.setup') AND user_id IS NOT NULL
         GROUP BY user_id`
      )
      .all() as Array<{ user_id: string; last_login_at: string }>;
    const lastLoginMap = new Map(lastLogins.map((r) => [r.user_id, r.last_login_at]));

    const accounts = allUsers
      .map((u) => {
        const sess = latestSessionByUser.get(u.id);
        return {
          userId: u.id,
          username: u.username,
          displayName: u.display_name,
          role: u.role,
          disabled: Boolean(u.disabled),
          avatarUrl: buildUserAvatarUrl(u.id, u.avatar_filename),
          isOnline: Boolean(sess),
          activeSessionCount: sess?.count || 0,
          ipAddress: sess?.ipAddress || '',
          lastSeenAt: sess?.lastSeenAt || null,
          lastLoginAt: lastLoginMap.get(u.id) || sess?.sessionStartedAt || null,
        };
      })
      .filter((acc) => {
        if (!searchRaw) return true;
        return (
          acc.username.toLowerCase().includes(searchRaw) ||
          acc.displayName.toLowerCase().includes(searchRaw) ||
          acc.ipAddress.toLowerCase().includes(searchRaw)
        );
      })
      .sort((a, b) => Number(b.isOnline) - Number(a.isOnline) || a.displayName.localeCompare(b.displayName));

    let sql = `SELECT a.*, u.display_name as actor_display_name, u.role as actor_role, u.avatar_filename as actor_avatar_filename
               FROM activity_logs a
               LEFT JOIN users u ON u.id = a.user_id`;
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (category === 'file') {
      clauses.push("(a.action LIKE 'file.%' OR a.action LIKE 'folder.%' OR a.action LIKE 'trash.%')");
    } else if (category === 'auth') {
      clauses.push("(a.action LIKE 'auth.%' OR a.action = 'system.setup')");
    } else if (category === 'user') {
      clauses.push("a.action LIKE 'user.%'");
    }

    if (searchRaw) {
      clauses.push(
        '(LOWER(COALESCE(a.username, \'\')) LIKE ? OR LOWER(COALESCE(u.display_name, \'\')) LIKE ? OR LOWER(a.action) LIKE ? OR LOWER(a.target) LIKE ? OR LOWER(a.details) LIKE ? OR LOWER(COALESCE(a.ip_address, \'\')) LIKE ?)'
      );
      const pat = `%${searchRaw}%`;
      params.push(pat, pat, pat, pat, pat, pat);
    }

    if (clauses.length > 0) {
      sql += ' WHERE ' + clauses.join(' AND ');
    }
    sql += ' ORDER BY a.id DESC LIMIT ?';
    params.push(limit);

    const rawLogs = services.db.db.prepare(sql).all(...params) as Array<{
      id: number;
      user_id: string | null;
      username: string | null;
      action: string;
      target: string;
      details: string;
      ip_address: string;
      created_at: string;
      actor_display_name?: string | null;
      actor_role?: 'master_admin' | 'standard' | null;
      actor_avatar_filename?: string | null;
    }>;

    const classifyAction = (act: string): 'auth' | 'file' | 'user' | 'system' => {
      if (act.startsWith('auth.') || act === 'system.setup') return 'auth';
      if (act.startsWith('file.') || act.startsWith('folder.') || act.startsWith('trash.')) return 'file';
      if (act.startsWith('user.')) return 'user';
      return 'system';
    };

    const logs = rawLogs.map(({ actor_avatar_filename, actor_display_name, actor_role, ...rest }) => ({
      ...rest,
      username: rest.username || 'system',
      displayName: actor_display_name || rest.username || 'System',
      role: actor_role || null,
      avatarUrl: rest.user_id ? buildUserAvatarUrl(rest.user_id, actor_avatar_filename) : null,
      isOnline: rest.user_id ? onlineUserIds.has(rest.user_id) : false,
      category: classifyAction(rest.action),
    }));

    res.json({ logs, accounts, activeSessions });
  });

  // /api/settings
  const settingsRouter = Router();
  settingsRouter.use(requireAuth);

  settingsRouter.get('/', (req: AuthedRequest, res) => {
    res.json({
      system: services.db.getAllSettings(),
      preferences: req.auth!.user.preferences,
    });
  });

  settingsRouter.patch('/user', (req: AuthedRequest, res) => {
    const current = req.auth!.user.preferences;
    const body = req.body ?? {};
    const merged = parseUserPreferences(
      JSON.stringify({
        ...current,
        ...(typeof body.theme === 'string' ? { theme: body.theme } : {}),
        ...(typeof body.wallpaper === 'string' ? { wallpaper: body.wallpaper } : {}),
        ...(typeof body.wallpaperFit === 'string' ? { wallpaperFit: body.wallpaperFit } : {}),
        ...(typeof body.dockPosition === 'string' ? { dockPosition: body.dockPosition } : {}),
        ...(typeof body.dockAutoHide === 'boolean' ? { dockAutoHide: body.dockAutoHide } : {}),
        ...(typeof body.reducedMotion === 'boolean' ? { reducedMotion: body.reducedMotion } : {}),
        ...(typeof body.interfaceMode === 'string' ? { interfaceMode: body.interfaceMode } : {}),
        ...(Array.isArray(body.dockAppIds) ? { dockAppIds: body.dockAppIds } : {}),
      })
    );

    services.db.db
      .prepare('UPDATE users SET preferences_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(merged), new Date().toISOString(), req.auth!.user.id);

    res.json({ preferences: merged });
  });

  settingsRouter.patch('/system', requireMasterAdmin, (req: AuthedRequest, res) => {
    const body = req.body ?? {};
    if (typeof body.systemName === 'string' && body.systemName.trim()) {
      services.db.setSetting('systemName', body.systemName.trim().slice(0, 48));
    }
    if (typeof body.language === 'string' && body.language.trim()) {
      const lang = body.language.trim();
      if (!SUPPORTED_LANGUAGES.has(lang)) {
        res.status(400).json({ error: 'Unsupported language selection.' });
        return;
      }
      services.db.setSetting('language', lang);
    }
    if (body.maxUploadMb !== undefined) {
      const mb = Math.min(102400, Math.max(10, Math.round(Number(body.maxUploadMb) || 2048)));
      services.db.setSetting('maxUploadMb', String(mb));
    }
    if (body.defaultQuotaGb !== undefined) {
      const gb = Math.max(0, Math.round(Number(body.defaultQuotaGb) || 0));
      services.db.setSetting('defaultQuotaGb', String(gb));
    }
    services.db.logActivity({
      userId: req.auth!.user.id,
      username: req.auth!.user.username,
      action: 'settings.system',
      target: 'System Settings',
      details: 'Updated global NAS configuration',
      ipAddress: getClientIp(req),
    });
    res.json({ system: services.db.getAllSettings() });
  });

  settingsRouter.post('/wallpaper', (req: AuthedRequest, res) => {
    const userWallDir = resolveSafePath(services.paths.wallpapersDir, req.auth!.user.id);
    fs.mkdirSync(userWallDir, { recursive: true });

    const busboy = Busboy({
      headers: req.headers,
      limits: { fileSize: 20 * 1024 * 1024, files: 1 },
    });

    let savedUrl = '';
    let uploadErr = '';

    busboy.on('file', (_field, stream, info) => {
      const ext = path.extname(info.filename || '').toLowerCase();
      if (!['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
        stream.resume();
        uploadErr = 'Wallpaper must be JPG, PNG, or WEBP.';
        return;
      }
      const fname = `wall_${Date.now()}${ext}`;
      const dest = resolveSafePath(userWallDir, fname);
      const out = fs.createWriteStream(dest);
      stream.pipe(out);
      out.on('finish', () => {
        savedUrl = `/api/settings/wallpaper/${req.auth!.user.id}/${fname}`;
      });
    });

    busboy.on('finish', () => {
      if (uploadErr || !savedUrl) {
        res.status(400).json({ error: uploadErr || 'Wallpaper upload failed.' });
        return;
      }
      const nextPrefs = { ...req.auth!.user.preferences, wallpaper: savedUrl };
      services.db.db
        .prepare('UPDATE users SET preferences_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(nextPrefs), new Date().toISOString(), req.auth!.user.id);
      res.status(201).json({ wallpaper: savedUrl, preferences: nextPrefs });
    });

    req.pipe(busboy);
  });

  settingsRouter.get('/wallpaper/:userId/:filename', (req: AuthedRequest, res) => {
    try {
      const userId = sanitizeFilename(req.params.userId);
      if (userId !== req.auth!.user.id && req.auth!.user.role !== 'master_admin') {
        res.status(403).json({ error: 'Access denied.' });
        return;
      }
      const fname = sanitizeFilename(req.params.filename);
      const target = resolveSafePath(resolveSafePath(services.paths.wallpapersDir, userId), fname);
      if (!fs.existsSync(target)) {
        res.status(404).json({ error: 'Wallpaper not found.' });
        return;
      }
      res.setHeader('Content-Type', getMimeType(fname));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      fs.createReadStream(target).pipe(res);
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'generic');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  // /api/system
  const systemRouter = Router();
  systemRouter.use(requireAuth);

  let activeSystemAction: 'reboot' | 'shutdown' | 'update' | 'reset' | 'uninstall' | null = null;
  const isSystemBusy = () => Boolean(activeSystemAction) || maintenanceService.isRunning();

  systemRouter.get('/info', (_req: AuthedRequest, res) => {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const cpus = os.cpus();

    const rawCpu = cpus[0]?.model?.trim();
    const cpuModel =
      !rawCpu || rawCpu.toLowerCase() === 'unknown'
        ? `${cpus.length}-Core ${os.arch().toUpperCase()} Processor`
        : rawCpu;

    const powerStatus = getPowerHelperStatus();
    const updateArchitecture = getUpdateArchitectureSummary();
    const rawHttpPort = Number(services.db.getSetting('httpPort', '80'));
    const httpPort = Number.isInteger(rawHttpPort) && rawHttpPort >= 1 && rawHttpPort <= 65535 ? rawHttpPort : 80;
    const rawHttpsPort = Number(services.db.getSetting('httpsPort', '443'));
    const httpsPort = Number.isInteger(rawHttpsPort) && rawHttpsPort >= 1 && rawHttpsPort <= 65535 ? rawHttpsPort : 443;

    res.json({
      version: MONOLITH_VERSION,
      systemName: services.db.getSetting('systemName', 'MONOLITH'),
      osRelease: readOsRelease(),
      hostname: os.hostname(),
      architecture: os.arch(),
      nodeVersion: process.version,
      uptimeSeconds: Math.floor(os.uptime()),
      processUptimeSeconds: Math.floor(process.uptime()),
      cpuModel,
      cpuCores: cpus.length,
      memoryTotalBytes: totalMem,
      memoryUsedBytes: Math.max(0, totalMem - freeMem),
      lanIps: getLanIps(),
      httpPort,
      httpsEnabled: services.db.getSetting('httpsEnabled', 'false') === 'true',
      httpsPort,
      databaseStatus: 'SQLite WAL Ready',
      backendStatus: 'Operational',
      storageRoot: services.paths.storageRoot,
      installedOnHost: isInstalledInstance(services.paths),
      powerHelperReady: powerStatus.systemPowerReady,
      powerHelperIssue: powerStatus.issue,
      updateFormats: updateArchitecture.formats,
    });
  });

  systemRouter.get('/network', (_req: AuthedRequest, res) => {
    res.json(sampleNetworkTelemetry());
  });

  const getEffectiveNetworkConfig = (): NetworkConfigState => {
    const live = detectLiveNetworkDefaults();
    const hostState = readHostNetworkState();
    let savedMode: 'dhcp' | 'static' = services.db.getSetting('networkMode', 'dhcp') === 'static' ? 'static' : 'dhcp';
    const savedIface = services.db.getSetting('networkInterface', '') || hostState?.interfaceName || live.interfaceName;
    const rawPort = Number(services.db.getSetting('httpPort', String(hostState?.httpPort || 80)));
    const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 80;
    const httpsEnabled = services.db.getSetting('httpsEnabled', hostState?.httpsEnabled ? 'true' : 'false') === 'true';
    const rawHttpsPort = Number(services.db.getSetting('httpsPort', String(hostState?.httpsPort || 443)));
    const httpsPort = Number.isInteger(rawHttpsPort) && rawHttpsPort >= 1 && rawHttpsPort <= 65535 ? rawHttpsPort : 443;

    // Synchronize automatic 60s Smart DHCP Fallback performed by systemd timer
    if (hostState?.fallbackTriggeredAt && hostState.mode === 'dhcp' && savedMode === 'static') {
      savedMode = 'dhcp';
      services.db.setSetting('networkMode', 'dhcp');
      services.db.setSetting('staticIpv4', '');
      services.db.setSetting('staticSubnet', '');
      services.db.setSetting('staticGateway', '');
      services.db.setSetting('staticDns', '');
      services.db.setSetting('dhcpFallbackAt', hostState.fallbackTriggeredAt);
      services.db.setSetting(
        'dhcpFallbackReason',
        hostState.fallbackReason || 'Gateway tidak dapat dijangkau selama 60 detik; koneksi dikembalikan otomatis ke DHCP.'
      );
      services.db.logActivity({
        userId: null,
        username: 'system',
        action: 'settings.network_fallback',
        target: savedIface,
        details: 'Smart DHCP Fallback reverted interface to DHCP after static gateway became unreachable for 60s',
        ipAddress: '127.0.0.1',
      });
    }

    const fallbackAt = hostState?.fallbackTriggeredAt || services.db.getSetting('dhcpFallbackAt', '');
    const fallbackReason =
      hostState?.fallbackReason ||
      services.db.getSetting(
        'dhcpFallbackReason',
        'Gateway tidak dapat dijangkau selama 60 detik; koneksi dikembalikan otomatis ke DHCP.'
      );
    const dhcpFallback =
      savedMode === 'dhcp' && fallbackAt
        ? {
            triggeredAt: fallbackAt,
            reason: fallbackReason,
          }
        : null;

    if (savedMode === 'static') {
      return {
        mode: 'static',
        interfaceName: savedIface,
        ipv4: services.db.getSetting('staticIpv4', '') || live.ipv4,
        subnet: services.db.getSetting('staticSubnet', '') || live.subnet,
        gateway: services.db.getSetting('staticGateway', '') || live.gateway,
        dns: services.db.getSetting('staticDns', '') || live.dns,
        port,
        httpsEnabled,
        httpsPort,
        dhcpFallback: null,
      };
    }

    return {
      mode: 'dhcp',
      interfaceName: savedIface,
      ipv4: live.ipv4,
      subnet: live.subnet,
      gateway: live.gateway,
      dns: live.dns,
      port,
      httpsEnabled,
      httpsPort,
      dhcpFallback,
    };
  };

  systemRouter.get('/network-config', (_req: AuthedRequest, res) => {
    res.json({ config: getEffectiveNetworkConfig() });
  });

  systemRouter.patch('/network-config', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      const previous = getEffectiveNetworkConfig();
      const validated = validateNetworkUpdatePayload(req.body ?? {});
      const live = detectLiveNetworkDefaults();
      const targetIface = validated.interfaceName || services.db.getSetting('networkInterface', '') || live.interfaceName;
      const shouldApplyHost = isInstalledInstance(services.paths) || process.env.MONOLITH_NETWORK_FORCE_HELPER === '1';

      if (shouldApplyHost) {
        await applyHostNetworkViaHelper({
          interfaceName: targetIface,
          mode: validated.mode,
          port: validated.port,
          httpsEnabled: validated.httpsEnabled,
          httpsPort: validated.httpsPort,
          ipv4: validated.ipv4,
          subnet: validated.subnet,
          gateway: validated.gateway,
          dns: validated.dns,
        });
      }

      services.db.setSetting('networkMode', validated.mode);
      services.db.setSetting('networkInterface', targetIface);
      services.db.setSetting('httpPort', String(validated.port));
      services.db.setSetting('httpsEnabled', validated.httpsEnabled ? 'true' : 'false');
      services.db.setSetting('httpsPort', String(validated.httpsPort));
      services.db.setSetting('dhcpFallbackAt', '');
      services.db.setSetting('dhcpFallbackReason', '');

      if (validated.mode === 'static') {
        services.db.setSetting('staticIpv4', validated.ipv4);
        services.db.setSetting('staticSubnet', validated.subnet);
        services.db.setSetting('staticGateway', validated.gateway);
        services.db.setSetting('staticDns', validated.dns);
      } else {
        services.db.setSetting('staticIpv4', '');
        services.db.setSetting('staticSubnet', '');
        services.db.setSetting('staticGateway', '');
        services.db.setSetting('staticDns', '');
      }

      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'settings.network',
        target: `${validated.mode.toUpperCase()} · HTTP ${validated.port}${validated.httpsEnabled ? ` / HTTPS ${validated.httpsPort}` : ''}`,
        details:
          validated.mode === 'static'
            ? `IP ${validated.ipv4} / ${validated.subnet}, GW ${validated.gateway}, DNS ${validated.dns}`
            : `DHCP automatic on ${targetIface}, HTTP ${validated.port}`,
        ipAddress: getClientIp(req),
      });

      const redirectUrl =
        shouldApplyHost || process.env.MONOLITH_NETWORK_ALLOW_REDIRECT === '1'
          ? computeNetworkRedirectUrl({
              requestHost: String(req.headers['x-forwarded-host'] || req.headers.host || ''),
              requestProtocol: String(req.headers['x-forwarded-proto'] || req.protocol || 'http'),
              previousPort: previous.port,
              previousHttpsEnabled: Boolean(previous.httpsEnabled),
              previousHttpsPort: previous.httpsPort || 443,
              nextMode: validated.mode,
              nextIpv4: validated.ipv4,
              nextPort: validated.port,
              nextHttpsEnabled: validated.httpsEnabled,
              nextHttpsPort: validated.httpsPort,
            })
          : null;

      res.json({
        config: getEffectiveNetworkConfig(),
        appliedToHost: shouldApplyHost,
        redirectUrl,
      });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'network');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  systemRouter.get('/update-status', requireMasterAdmin, (_req: AuthedRequest, res) => {
    res.json(readUpdateStatusSnapshot());
  });

  systemRouter.post('/update/verify-password', requireMasterAdmin, async (req: AuthedRequest, res) => {
    const rate = checkRateLimit(`sysupdateverify:${req.auth!.user.id}`, 15, 15 * 60 * 1000);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: PUBLIC_ERROR_MESSAGES.rateLimited });
      return;
    }

    if (isSystemBusy()) {
      res.status(409).json({ error: PUBLIC_ERROR_MESSAGES.systemBusy });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password) {
      res.status(400).json({ error: PUBLIC_ERROR_MESSAGES.invalidAdminPassword });
      return;
    }

    const userRow = services.db.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(req.auth!.user.id) as UserRecord | undefined;

    if (!userRow || userRow.disabled || userRow.role !== 'master_admin') {
      res.status(403).json({ error: PUBLIC_ERROR_MESSAGES.accessDenied });
      return;
    }

    const passwordValid = await verifyPassword(password, userRow.password_hash);
    if (!passwordValid) {
      services.db.logActivity({
        userId: userRow.id,
        username: userRow.username,
        action: 'system.update_denied',
        target: 'MONOLITH System Update',
        details: 'Incorrect Master Administrator password',
        ipAddress: getClientIp(req),
      });
      res.status(401).json({ error: PUBLIC_ERROR_MESSAGES.invalidAdminPassword });
      return;
    }

    res.json({ ok: true });
  });

  systemRouter.post('/update', requireMasterAdmin, (req: AuthedRequest, res) => {
    const rate = checkRateLimit(`sysupdate:${req.auth!.user.id}`, 8, 15 * 60 * 1000);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: PUBLIC_ERROR_MESSAGES.rateLimited });
      return;
    }

    if (isSystemBusy()) {
      res.status(409).json({ error: PUBLIC_ERROR_MESSAGES.systemBusy });
      return;
    }

    activeSystemAction = 'update';
    let lockReleased = false;
    const releaseUpdateLock = () => {
      if (!lockReleased && activeSystemAction === 'update') {
        activeSystemAction = null;
      }
      lockReleased = true;
    };

    writeUpdateStatusSnapshot({
      status: 'running',
      phase: 'uploading',
      progress: 0,
      message: 'Menerima paket pembaruan sistem...',
      rebooting: false,
      error: null,
    });

    const tmpUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-sysupdate-'));
    const uploadedPath = path.join(tmpUploadDir, 'package.monas');
    let password = '';
    let hasFile = false;
    let selectedFilename = '';
    let fileWritePromise: Promise<void> | null = null;
    let fileError = '';

    const cleanup = () => {
      fs.rmSync(tmpUploadDir, { recursive: true, force: true });
    };

    res.on('close', () => {
      if (!res.writableFinished) {
        cleanup();
        releaseUpdateLock();
      }
    });

    const busboy = Busboy({
      headers: req.headers,
      limits: { fileSize: 80 * 1024 * 1024, files: 1, fields: 4 },
    });

    busboy.on('field', (name, val) => {
      if (name === 'password') {
        password = val;
      }
    });

    busboy.on('file', (fieldname, stream, info) => {
      if (fieldname !== 'installer') {
        stream.resume();
        return;
      }
      selectedFilename = info.filename || '';
      try {
        const driver = resolveUpdateDriverForFilename(selectedFilename);
        if (!driver.active) {
          stream.resume();
          fileError = PUBLIC_ERROR_MESSAGES.invalidUpdate;
          return;
        }
      } catch (err: unknown) {
        stream.resume();
        console.error('[MONOLITH:update_upload]', (err as Error).message);
        fileError = PUBLIC_ERROR_MESSAGES.invalidUpdate;
        return;
      }

      hasFile = true;
      const out = fs.createWriteStream(uploadedPath);
      fileWritePromise = new Promise<void>((resolve, reject) => {
        stream.on('limit', () => {
          fileError = PUBLIC_ERROR_MESSAGES.invalidUpdate;
        });
        out.on('finish', resolve);
        out.on('error', reject);
        stream.on('error', reject);
      });
      stream.pipe(out);
    });

    busboy.on('error', (err: Error) => {
      const clean = sanitizePublicError(err, 'update_upload');
      cleanup();
      releaseUpdateLock();
      writeUpdateStatusSnapshot({
        status: 'failed',
        phase: 'failed',
        progress: 0,
        message: clean.message,
        error: clean.message,
      });
      if (!res.headersSent) {
        res.status(clean.status).json({ error: clean.message });
      }
    });

    busboy.on('finish', async () => {
      try {
        if (fileWritePromise) {
          await fileWritePromise;
        }
        if (fileError) {
          cleanup();
          releaseUpdateLock();
          writeUpdateStatusSnapshot({
            status: 'failed',
            phase: 'failed',
            progress: 0,
            message: PUBLIC_ERROR_MESSAGES.invalidUpdate,
            error: PUBLIC_ERROR_MESSAGES.invalidUpdate,
          });
          res.status(400).json({ error: PUBLIC_ERROR_MESSAGES.invalidUpdate });
          return;
        }
        if (!hasFile || !fs.existsSync(uploadedPath)) {
          cleanup();
          releaseUpdateLock();
          writeUpdateStatusSnapshot({
            status: 'failed',
            phase: 'failed',
            progress: 0,
            message: PUBLIC_ERROR_MESSAGES.invalidUpdate,
            error: PUBLIC_ERROR_MESSAGES.invalidUpdate,
          });
          res.status(400).json({ error: PUBLIC_ERROR_MESSAGES.invalidUpdate });
          return;
        }
        if (!password) {
          cleanup();
          releaseUpdateLock();
          writeUpdateStatusSnapshot({
            status: 'failed',
            phase: 'failed',
            progress: 0,
            message: PUBLIC_ERROR_MESSAGES.invalidAdminPassword,
            error: PUBLIC_ERROR_MESSAGES.invalidAdminPassword,
          });
          res.status(400).json({ error: PUBLIC_ERROR_MESSAGES.invalidAdminPassword });
          return;
        }

        const userRow = services.db.db
          .prepare('SELECT * FROM users WHERE id = ?')
          .get(req.auth!.user.id) as UserRecord | undefined;

        if (!userRow || userRow.disabled || userRow.role !== 'master_admin') {
          cleanup();
          releaseUpdateLock();
          writeUpdateStatusSnapshot({
            status: 'failed',
            phase: 'failed',
            progress: 0,
            message: PUBLIC_ERROR_MESSAGES.accessDenied,
            error: PUBLIC_ERROR_MESSAGES.accessDenied,
          });
          res.status(403).json({ error: PUBLIC_ERROR_MESSAGES.accessDenied });
          return;
        }

        const passwordValid = await verifyPassword(password, userRow.password_hash);
        if (!passwordValid) {
          services.db.logActivity({
            userId: userRow.id,
            username: userRow.username,
            action: 'system.update_denied',
            target: 'MONOLITH System Update',
            details: 'Incorrect Master Administrator password',
            ipAddress: getClientIp(req),
          });
          cleanup();
          releaseUpdateLock();
          writeUpdateStatusSnapshot({
            status: 'failed',
            phase: 'failed',
            progress: 0,
            message: PUBLIC_ERROR_MESSAGES.invalidAdminPassword,
            error: PUBLIC_ERROR_MESSAGES.invalidAdminPassword,
          });
          res.status(401).json({ error: PUBLIC_ERROR_MESSAGES.invalidAdminPassword });
          return;
        }

        const driver = resolveUpdateDriverForFilename(selectedFilename);
        const extractDir = path.join(tmpUploadDir, 'extracted');

        writeUpdateStatusSnapshot({
          status: 'running',
          phase: 'decrypting',
          progress: 10,
          message: 'Memverifikasi paket pembaruan...',
          rebooting: false,
          error: null,
        });

        const verified = await driver.verifyPackage(uploadedPath, extractDir, {
          onProgress: (progress, phase, message) => {
            writeUpdateStatusSnapshot({
              status: 'running',
              phase,
              progress,
              message,
              rebooting: false,
              error: null,
            });
          },
        });

        const installedOnHost = isInstalledInstance(services.paths);
        const isTmpSandbox = services.paths.dbPath.startsWith(os.tmpdir());
        const shouldApply = (installedOnHost && !isTmpSandbox) || process.env.MONOLITH_UPDATE_APPLY === '1';

        if (shouldApply) {
          const backendDir = process.env.MONOLITH_UPDATE_TARGET_DIR?.trim()
            ? path.resolve(process.env.MONOLITH_UPDATE_TARGET_DIR.trim())
            : process.cwd();
          const candidateFrontend = path.resolve(backendDir, '..', 'frontend');
          const frontendDir =
            path.basename(backendDir) === 'backend' && fs.existsSync(candidateFrontend)
              ? candidateFrontend
              : null;

          const applyResult = await driver.applyPackage(extractDir, backendDir, frontendDir, {
            onProgress: (progress, phase, message) => {
              writeUpdateStatusSnapshot({
                status: 'running',
                phase,
                progress,
                targetVersion: verified.version,
                message,
                rebooting: false,
                error: null,
              });
            },
          });

          const strictReboot = installedOnHost || process.env.MONOLITH_UPDATE_STRICT_REBOOT === '1';

          writeUpdateStatusSnapshot({
            status: 'completed',
            phase: strictReboot ? 'rebooting' : 'completed',
            progress: 100,
            targetVersion: verified.version,
            rebooting: strictReboot,
            message: strictReboot
              ? `Pembaruan sistem v${verified.version} selesai (100%). Memulai ulang perangkat...`
              : `Pembaruan sistem v${verified.version} selesai (100%).`,
            error: null,
          });

          services.db.logActivity({
            userId: userRow.id,
            username: userRow.username,
            action: 'system.update',
            target: `v${verified.version}`,
            details: `Applied MONOLITH NAS update package${applyResult.helperSynced ? ' (host helpers verified)' : ''}`,
            ipAddress: getClientIp(req),
          });

          cleanup();
          releaseUpdateLock();
          res.json({
            ok: true,
            applied: true,
            restarting: strictReboot,
            rebooting: strictReboot,
            progress: 100,
            version: verified.version,
            helperSynced: applyResult.helperSynced,
            powerHelperReady: applyResult.powerHelperReady,
            message: strictReboot
              ? `Sistem diperbarui ke v${verified.version}. Memulai ulang perangkat...`
              : `Sistem diperbarui ke v${verified.version}.`,
          });

          if (strictReboot) {
            setTimeout(() => {
              void powerService.rebootHost().catch(async (err: unknown) => {
                console.error('[MONOLITH] Strict post-update host reboot failed:', (err as Error).message);
                if (installedOnHost) {
                  const restarted = await triggerMonasServiceRestart();
                  if (!restarted) {
                    process.exit(1);
                  }
                }
              });
            }, 600);
          }
        } else {
          writeUpdateStatusSnapshot({
            status: 'completed',
            phase: 'completed',
            progress: 100,
            targetVersion: verified.version,
            rebooting: false,
            message: `Paket pembaruan v${verified.version} terverifikasi (${verified.entriesCount} berkas).`,
            error: null,
          });

          services.db.logActivity({
            userId: userRow.id,
            username: userRow.username,
            action: 'system.update_verified',
            target: `v${verified.version}`,
            details: 'Verified MONOLITH NAS update package in preview workspace',
            ipAddress: getClientIp(req),
          });

          cleanup();
          releaseUpdateLock();
          res.json({
            ok: true,
            applied: false,
            restarting: false,
            rebooting: false,
            progress: 100,
            version: verified.version,
            message: `Paket pembaruan v${verified.version} terverifikasi (${verified.entriesCount} berkas).`,
          });
        }
      } catch (err: unknown) {
        const clean = sanitizePublicError(err, 'update_upload');
        writeUpdateStatusSnapshot({
          status: 'failed',
          phase: 'failed',
          progress: 0,
          message: clean.message,
          rebooting: false,
          error: clean.message,
        });
        cleanup();
        releaseUpdateLock();
        if (!res.headersSent) {
          res.status(clean.status).json({ error: clean.message });
        }
      }
    });

    req.pipe(busboy);
  });

  systemRouter.post('/reboot', requireMasterAdmin, async (req: AuthedRequest, res) => {
    if (isSystemBusy()) {
      res.status(409).json({ error: PUBLIC_ERROR_MESSAGES.systemBusy });
      return;
    }
    activeSystemAction = 'reboot';
    try {
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'system.reboot',
        target: 'Host Server',
        details: 'Administrator initiated host server reboot',
        ipAddress: getClientIp(req),
      });
      await powerService.rebootHost();
      res.json({ ok: true, action: 'reboot' });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'power');
      res.status(clean.status).json({ error: clean.message });
    } finally {
      if (activeSystemAction === 'reboot') {
        activeSystemAction = null;
      }
    }
  });

  systemRouter.post('/shutdown', requireMasterAdmin, async (req: AuthedRequest, res) => {
    const rate = checkRateLimit(`sysshutdown:${req.auth!.user.id}`, 10, 15 * 60 * 1000);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: PUBLIC_ERROR_MESSAGES.rateLimited });
      return;
    }
    if (isSystemBusy()) {
      res.status(409).json({ error: PUBLIC_ERROR_MESSAGES.systemBusy });
      return;
    }
    activeSystemAction = 'shutdown';
    try {
      const username = typeof req.body?.username === 'string' ? req.body.username : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const result = await powerService.shutdownHost(username, password);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'system.shutdown',
        target: 'Host Server',
        details: `Administrator confirmed host server shutdown via Linux user ${result.username}`,
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, action: 'shutdown', username: result.username });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'shutdown_auth');
      res.status(clean.status).json({ error: clean.message });
    } finally {
      if (activeSystemAction === 'shutdown') {
        activeSystemAction = null;
      }
    }
  });

  systemRouter.get('/maintenance-status', requireMasterAdmin, (_req: AuthedRequest, res) => {
    const status = maintenanceService.getStatus();
    if (status.error) {
      res.json({
        ...status,
        error: PUBLIC_ERROR_MESSAGES.maintenanceFailed,
        message: status.status === 'failed' ? PUBLIC_ERROR_MESSAGES.maintenanceFailed : status.message,
      });
      return;
    }
    res.json(status);
  });

  const handleMaintenanceAction = async (
    req: AuthedRequest,
    res: Response,
    action: 'reset' | 'uninstall'
  ) => {
    const rate = checkRateLimit(`sysmaint:${req.auth!.user.id}`, 8, 15 * 60 * 1000);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: PUBLIC_ERROR_MESSAGES.rateLimited });
      return;
    }

    if (isSystemBusy()) {
      res.status(409).json({ error: PUBLIC_ERROR_MESSAGES.systemBusy });
      return;
    }

    activeSystemAction = action;
    try {
      const { password } = validateMaintenanceConfirmation({
        action,
        password: req.body?.password,
        confirmText: req.body?.confirmText,
      });

      const userRow = services.db.db
        .prepare('SELECT * FROM users WHERE id = ?')
        .get(req.auth!.user.id) as UserRecord | undefined;

      if (!userRow || userRow.disabled || userRow.role !== 'master_admin') {
        res.status(403).json({ error: PUBLIC_ERROR_MESSAGES.accessDenied });
        return;
      }

      const validPassword = await verifyPassword(password, userRow.password_hash);
      if (!validPassword) {
        services.db.logActivity({
          userId: userRow.id,
          username: userRow.username,
          action: action === 'reset' ? 'system.reset_denied' : 'system.uninstall_denied',
          target: 'MONOLITH System Maintenance',
          details: 'Incorrect Master Administrator password',
          ipAddress: getClientIp(req),
        });
        res.status(401).json({ error: PUBLIC_ERROR_MESSAGES.invalidAdminPassword });
        return;
      }

      services.db.logActivity({
        userId: userRow.id,
        username: userRow.username,
        action: action === 'reset' ? 'system.reset' : 'system.uninstall',
        target: 'MONOLITH NAS Host',
        details:
          action === 'reset'
            ? 'Master Administrator initiated MONOLITH NAS factory reset'
            : 'Master Administrator initiated detached Clean Uninstall',
        ipAddress: getClientIp(req),
      });

      const status = await maintenanceService.startMaintenance(action);
      res.status(202).json({ ok: true, started: true, action, status });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'maintenance');
      res.status(clean.status).json({ error: clean.message });
    } finally {
      if (activeSystemAction === action) {
        activeSystemAction = null;
      }
    }
  };

  systemRouter.post('/reset', requireMasterAdmin, async (req: AuthedRequest, res) => {
    await handleMaintenanceAction(req, res, 'reset');
  });

  systemRouter.post('/uninstall', requireMasterAdmin, async (req: AuthedRequest, res) => {
    await handleMaintenanceAction(req, res, 'uninstall');
  });

  return {
    foldersRouter,
    usersRouter,
    storageRouter,
    activityRouter,
    settingsRouter,
    systemRouter,
  };
}
