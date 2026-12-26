import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isInstalledInstance, type MonolithPaths } from './config.ts';
import { toSafeUser, type BackupScheduleType, type BackupTaskRecord, type MonolithDB, type SafeUser, type UserRecord } from './db.ts';
import { detectMountedDisks } from './diskService.ts';
import { ensureUserHomeDir } from './fsService.ts';
import { resolveSafePath, sanitizeFilename } from './security.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_BACKUP_HELPER_PATH = '/usr/local/sbin/monolith-backup-helper';

const FORBIDDEN_OS_DIRS = [
  '/etc',
  '/usr',
  '/var',
  '/opt',
  '/boot',
  '/efi',
  '/root',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/snap',
];

export interface BackupRootEntry {
  id: string;
  label: string;
  kind: 'nas_storage' | 'disk';
  path: string;
  fsType: string;
  totalBytes: number;
  freeBytes: number;
}

export interface BackupDirectoryEntry {
  name: string;
  path: string;
}

export interface BackupBrowseResult {
  currentPath: string;
  rootPath: string;
  parentPath: string | null;
  breadcrumbs: Array<{ label: string; path: string }>;
  directories: BackupDirectoryEntry[];
  freeBytes: number;
  totalBytes: number;
}

export interface BackupLiveProgress {
  running: boolean;
  percent: number;
  speed: string;
  bytesTransferred: number;
  filesTransferred: number;
  currentMessage: string;
  startedAt: string | null;
}

export interface BackupTaskView extends BackupTaskRecord {
  liveProgress: BackupLiveProgress;
}

export interface RsyncProgressParsed {
  percent: number;
  speed: string;
  transferredLabel: string;
  bytesTransferred: number;
  filesTransferred?: number;
}

function makeHttpError(message: string, statusCode = 400): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

export function findBackupSudoBinary(): string | null {
  const envOverride = process.env.MONOLITH_SUDO_PATH?.trim();
  if (envOverride) {
    if (!path.isAbsolute(envOverride)) return null;
    try {
      fs.accessSync(envOverride, fs.constants.X_OK);
      return envOverride;
    } catch {
      return null;
    }
  }
  for (const candidate of ['/usr/bin/sudo', '/bin/sudo']) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export function findRsyncBinary(): string | null {
  const envOverride = process.env.MONOLITH_RSYNC_PATH?.trim();
  if (envOverride) {
    if (!path.isAbsolute(envOverride)) return null;
    try {
      fs.accessSync(envOverride, fs.constants.X_OK);
      return envOverride;
    } catch {
      return null;
    }
  }
  for (const candidate of ['/usr/bin/rsync', '/bin/rsync', '/usr/local/bin/rsync']) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export function isPathWithinRoot(candidatePath: string, rootPath: string): boolean {
  const cleanCandidate = path.resolve(candidatePath);
  const cleanRoot = path.resolve(rootPath);
  if (cleanRoot === '/') return false;
  return cleanCandidate === cleanRoot || cleanCandidate.startsWith(cleanRoot + path.sep);
}

export function isForbiddenOsDirectory(candidatePath: string): boolean {
  const normalized = path.resolve(candidatePath);
  if (normalized === '/') return true;
  return FORBIDDEN_OS_DIRS.some(
    (prefix) => normalized === prefix || normalized.startsWith(prefix + '/')
  );
}

export function getAllowedBackupRoots(paths: MonolithPaths): string[] {
  const roots = new Set<string>();

  const tryAddRealRoot = (rawPath: string) => {
    const resolved = path.resolve(rawPath);
    if (!resolved || resolved === '/' || isForbiddenOsDirectory(resolved)) return;
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        const real = fs.realpathSync(resolved);
        if (!isForbiddenOsDirectory(real)) {
          roots.add(real);
        }
      }
    } catch {
      // skip inaccessible
    }
  };

  tryAddRealRoot(paths.storageRoot);

  const mntBase = process.env.MONOLITH_MNT_BASE?.trim() || '/mnt/monolith';
  tryAddRealRoot(mntBase);

  try {
    for (const disk of detectMountedDisks(paths)) {
      if (disk.mountPoint) {
        tryAddRealRoot(disk.mountPoint);
      }
    }
  } catch {
    // ignore disk scan fallback error
  }

  const extraRoots = process.env.MONOLITH_BACKUP_ALLOWED_ROOTS?.trim();
  if (extraRoots) {
    for (const item of extraRoots.split(path.delimiter)) {
      if (item.trim()) tryAddRealRoot(item.trim());
    }
  }

  return Array.from(roots);
}

export function resolveAndValidateBackupDir(
  rawPath: unknown,
  allowedRoots: string[],
  fieldLabel = 'Directory'
): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw makeHttpError(`${fieldLabel} path is required.`, 400);
  }
  const trimmed = rawPath.trim();
  if (trimmed.includes('\0')) {
    throw makeHttpError(`Invalid null byte in ${fieldLabel.toLowerCase()} path.`, 400);
  }
  if (!path.isAbsolute(trimmed)) {
    throw makeHttpError(`${fieldLabel} path must be absolute.`, 400);
  }
  const normalizedRaw = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  const rawSegments = trimmed.replace(/\\/g, '/').split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    throw makeHttpError(`Path traversal is not allowed in ${fieldLabel.toLowerCase()} path.`, 400);
  }
  if (isForbiddenOsDirectory(normalizedRaw)) {
    throw makeHttpError(`${fieldLabel} cannot target an operating system directory.`, 400);
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(normalizedRaw);
  } catch {
    throw makeHttpError(`${fieldLabel} directory does not exist.`, 400);
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    throw makeHttpError(`${fieldLabel} directory is inaccessible.`, 400);
  }
  if (!stat.isDirectory()) {
    throw makeHttpError(`${fieldLabel} path must point to a directory.`, 400);
  }
  if (isForbiddenOsDirectory(realPath)) {
    throw makeHttpError(`${fieldLabel} cannot target an operating system directory.`, 400);
  }

  const permitted = allowedRoots.some((root) => isPathWithinRoot(realPath, root));
  if (!permitted) {
    throw makeHttpError(
      `${fieldLabel} must reside within NAS storage (/srv/monolith-storage) or mounted disks (/mnt/monolith).`,
      400
    );
  }

  return realPath;
}

export function validateBackupPair(
  sourceRaw: unknown,
  destRaw: unknown,
  allowedRoots: string[]
): { sourcePath: string; destPath: string } {
  const sourcePath = resolveAndValidateBackupDir(sourceRaw, allowedRoots, 'Source directory');
  const destPath = resolveAndValidateBackupDir(destRaw, allowedRoots, 'Destination directory');

  if (destPath === sourcePath) {
    throw makeHttpError('Destination folder cannot be the same as Source folder.', 400);
  }
  if (destPath.startsWith(sourcePath + path.sep)) {
    throw makeHttpError(
      'Destination folder cannot reside inside the Source folder (prevents recursive backup loop).',
      400
    );
  }

  return { sourcePath, destPath };
}

export function buildRsyncArgs(sourcePath: string, destPath: string): string[] {
  const srcClean = sourcePath.replace(/\/+$/, '');
  const dstClean = destPath.replace(/\/+$/, '');
  return ['-avh', '--partial', '--info=progress2', `${srcClean}/`, `${dstClean}/`];
}

export function buildCronSpecForSchedule(schedule: BackupScheduleType): string | null {
  if (schedule === 'daily') return '0 2 * * *';
  if (schedule === 'weekly') return '0 3 * * 0';
  return null;
}

export function validateBackupTaskInput(
  raw: {
    name?: unknown;
    sourcePath?: unknown;
    destPath?: unknown;
    schedule?: unknown;
    enabled?: unknown;
  },
  allowedRoots: string[]
): {
  name: string;
  sourcePath: string;
  destPath: string;
  schedule: BackupScheduleType;
  enabled: boolean;
} {
  const name = typeof raw.name === 'string' ? raw.name.replace(/[\r\n\0]/g, ' ').trim() : '';
  if (!name || name.length > 80) {
    throw makeHttpError('Backup task name must be between 1 and 80 characters.', 400);
  }

  const scheduleRaw = typeof raw.schedule === 'string' ? raw.schedule.trim().toLowerCase() : 'manual';
  if (scheduleRaw !== 'manual' && scheduleRaw !== 'daily' && scheduleRaw !== 'weekly') {
    throw makeHttpError('Backup schedule must be manual, daily, or weekly.', 400);
  }

  const { sourcePath, destPath } = validateBackupPair(raw.sourcePath, raw.destPath, allowedRoots);
  const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled);

  return {
    name,
    sourcePath,
    destPath,
    schedule: scheduleRaw as BackupScheduleType,
    enabled,
  };
}

function parseHumanBytes(token: string): number {
  const clean = token.replace(/,/g, '').trim();
  const match = /^([\d.]+)\s*([KMGTPE]?)(i?B)?$/i.exec(clean);
  if (!match) {
    const plain = Number(clean.replace(/[^\d.]/g, ''));
    return Number.isFinite(plain) ? Math.round(plain) : 0;
  }
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return 0;
  const unit = (match[2] || '').toUpperCase();
  const mult: Record<string, number> = {
    '': 1,
    K: 1024,
    M: 1024 ** 2,
    G: 1024 ** 3,
    T: 1024 ** 4,
    P: 1024 ** 5,
    E: 1024 ** 6,
  };
  return Math.round(num * (mult[unit] || 1));
}

export function parseRsyncProgress2Line(line: string): RsyncProgressParsed | null {
  const clean = String(line || '').trim();
  if (!clean) return null;
  const match = /^\s*([\d.,]+\s*[KMGTPE]?i?B?)\s+(\d{1,3})%\s+([0-9.,]+\s*[KMGTPE]?B\/s)/i.exec(clean);
  if (!match) return null;

  const transferredLabel = match[1].trim();
  const percent = Math.max(0, Math.min(100, Number(match[2])));
  const speed = match[3].trim();
  const bytesTransferred = parseHumanBytes(transferredLabel);

  const xfrMatch = /xfr#(\d+)/i.exec(clean);
  const filesTransferred = xfrMatch ? Number(xfrMatch[1]) : undefined;

  return {
    percent,
    speed,
    transferredLabel,
    bytesTransferred,
    ...(filesTransferred !== undefined ? { filesTransferred } : {}),
  };
}

function statFsSpace(dirPath: string): { totalBytes: number; freeBytes: number } {
  try {
    const statfs = fs.statfsSync(dirPath);
    const bsize = Number(statfs.bsize) || 4096;
    const totalBytes = Number(statfs.blocks) * bsize;
    const freeBytes = Number(statfs.bavail) * bsize;
    return {
      totalBytes: Number.isFinite(totalBytes) ? totalBytes : 0,
      freeBytes: Number.isFinite(freeBytes) ? freeBytes : 0,
    };
  } catch {
    return { totalBytes: 0, freeBytes: 0 };
  }
}

function collectAdditiveCopyPlan(srcRoot: string, dstRoot: string): {
  files: Array<{ src: string; dst: string; size: number; mtimeMs: number }>;
  dirs: string[];
  totalBytes: number;
} {
  const files: Array<{ src: string; dst: string; size: number; mtimeMs: number }> = [];
  const dirs: string[] = [];
  let totalBytes = 0;

  const walk = (curSrc: string, curDst: string) => {
    const entries = fs.readdirSync(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      const sPath = path.join(curSrc, entry.name);
      const dPath = path.join(curDst, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        dirs.push(dPath);
        walk(sPath, dPath);
      } else if (entry.isFile()) {
        const st = fs.statSync(sPath);
        files.push({ src: sPath, dst: dPath, size: st.size, mtimeMs: st.mtimeMs });
        totalBytes += st.size;
      }
    }
  };

  walk(srcRoot, dstRoot);
  return { files, dirs, totalBytes };
}

export class BackupService {
  private paths: MonolithPaths;
  private db: MonolithDB;
  private liveProgressMap = new Map<string, BackupLiveProgress>();

  constructor(paths: MonolithPaths, db: MonolithDB) {
    this.paths = paths;
    this.db = db;
    this.db.resetInterruptedBackupTasks();
  }

  private resolveBackupActorUser(actorUser?: SafeUser): SafeUser | string {
    if (actorUser) return actorUser;
    try {
      const row = this.db.db
        .prepare("SELECT * FROM users WHERE role = 'master_admin' ORDER BY created_at ASC LIMIT 1")
        .get() as UserRecord | undefined;
      if (row) return toSafeUser(row);
    } catch {
      // ignore fallback
    }
    return 'admin';
  }

  public resolveHomeDirReal(actorUser?: SafeUser): string {
    const actor = this.resolveBackupActorUser(actorUser);
    const homeDir = ensureUserHomeDir(this.paths, actor);
    try {
      return fs.realpathSync(homeDir);
    } catch {
      return path.resolve(homeDir);
    }
  }

  public virtualToRealPath(rawPath: unknown, actorUser?: SafeUser): string {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      throw makeHttpError('Directory path is required.', 400);
    }
    const trimmed = rawPath.trim();
    if (trimmed.includes('\0')) {
      throw makeHttpError('Invalid null byte in directory path.', 400);
    }
    const slashNormalized = trimmed.replace(/\\/g, '/');
    if (slashNormalized.split('/').some((seg) => seg === '..')) {
      throw makeHttpError('Path traversal is not allowed in directory path.', 400);
    }
    const norm = path.posix.normalize(slashNormalized);
    const homeReal = this.resolveHomeDirReal(actorUser);

    if (norm === '/home' || norm === '/home/') {
      return homeReal;
    }
    if (norm.startsWith('/home/') && norm !== homeReal && !norm.startsWith(homeReal + '/')) {
      const rel = norm.slice('/home/'.length).replace(/^\/+|\/+$/g, '');
      if (!rel) return homeReal;
      return resolveSafePath(homeReal, rel);
    }
    return trimmed;
  }

  public realToVirtualPath(realOrVirtualPath: string, actorUser?: SafeUser): string {
    const clean = path.resolve(realOrVirtualPath);
    const homeReal = this.resolveHomeDirReal(actorUser);
    if (clean === homeReal) {
      return '/home';
    }
    if (clean.startsWith(homeReal + path.sep)) {
      const rel = path.relative(homeReal, clean).split(path.sep).join('/');
      return `/home/${rel}`;
    }
    return clean;
  }

  public getAllowedRoots(actorUser?: SafeUser): string[] {
    const roots = new Set(getAllowedBackupRoots(this.paths));
    const homeReal = this.resolveHomeDirReal(actorUser);
    if (homeReal && !isForbiddenOsDirectory(homeReal)) {
      roots.add(homeReal);
    }
    return Array.from(roots);
  }

  private getDefaultLiveProgress(task: BackupTaskRecord): BackupLiveProgress {
    const existing = this.liveProgressMap.get(task.id);
    if (existing) return existing;
    return {
      running: task.lastStatus === 'running',
      percent: task.lastStatus === 'completed' ? 100 : 0,
      speed: '',
      bytesTransferred: task.lastBytesTransferred || 0,
      filesTransferred: 0,
      currentMessage: task.lastMessage || '',
      startedAt: task.lastRunAt,
    };
  }

  private formatTaskView(row: BackupTaskRecord, actorUser?: SafeUser): BackupTaskView {
    return {
      ...row,
      sourcePath: this.realToVirtualPath(row.sourcePath, actorUser),
      destPath: this.realToVirtualPath(row.destPath, actorUser),
      liveProgress: this.getDefaultLiveProgress(row),
    };
  }

  public listTasks(actorUser?: SafeUser): BackupTaskView[] {
    const rows = this.db.listBackupTasks();
    return rows.map((row) => this.formatTaskView(row, actorUser));
  }

  public getTask(id: string, actorUser?: SafeUser): BackupTaskView | null {
    const row = this.db.getBackupTaskById(id);
    if (!row) return null;
    return this.formatTaskView(row, actorUser);
  }

  public getBrowsableRoots(actorUser?: SafeUser): BackupRootEntry[] {
    const roots: BackupRootEntry[] = [];
    const seenPaths = new Set<string>();

    const homeReal = this.resolveHomeDirReal(actorUser);
    try {
      if (fs.existsSync(homeReal) && fs.statSync(homeReal).isDirectory()) {
        const space = statFsSpace(homeReal);
        seenPaths.add(homeReal);
        roots.push({
          id: 'nas-home',
          label: 'Home',
          kind: 'nas_storage',
          path: '/home',
          fsType: 'HOME',
          totalBytes: space.totalBytes,
          freeBytes: space.freeBytes,
        });
      }
    } catch {
      // ignore
    }

    const mountedDisks = detectMountedDisks(this.paths);
    for (const disk of mountedDisks) {
      try {
        if (!disk.mountPoint || !fs.existsSync(disk.mountPoint)) continue;
        const real = fs.realpathSync(disk.mountPoint);
        if (seenPaths.has(real) || isForbiddenOsDirectory(real)) continue;
        seenPaths.add(real);
        roots.push({
          id: disk.id,
          label: disk.label || path.basename(real),
          kind: 'disk',
          path: real,
          fsType: disk.fsType,
          totalBytes: disk.totalBytes,
          freeBytes: disk.freeBytes,
        });
      } catch {
        // skip
      }
    }

    // Also include MONOLITH_MNT_BASE subfolders in isolated test/dev setups
    const mntBase = process.env.MONOLITH_MNT_BASE?.trim() || '/mnt/monolith';
    try {
      if (fs.existsSync(mntBase) && fs.statSync(mntBase).isDirectory()) {
        const realMntBase = fs.realpathSync(mntBase);
        const children = fs.readdirSync(realMntBase, { withFileTypes: true });
        for (const child of children) {
          if (!child.isDirectory() || child.name.startsWith('.')) continue;
          const childReal = fs.realpathSync(path.join(realMntBase, child.name));
          if (seenPaths.has(childReal)) continue;
          seenPaths.add(childReal);
          const space = statFsSpace(childReal);
          roots.push({
            id: `disk-${child.name}`,
            label: child.name,
            kind: 'disk',
            path: childReal,
            fsType: 'disk',
            totalBytes: space.totalBytes,
            freeBytes: space.freeBytes,
          });
        }
      }
    } catch {
      // ignore
    }

    return roots;
  }

  public browseDirectory(rawPath?: string, actorUser?: SafeUser): BackupBrowseResult {
    const allowedRoots = this.getAllowedRoots(actorUser);
    const homeReal = this.resolveHomeDirReal(actorUser);
    const roots = this.getBrowsableRoots(actorUser);
    const requested = rawPath?.trim() || '/home';
    const mappedRequested = this.virtualToRealPath(requested, actorUser);
    const currentPath = resolveAndValidateBackupDir(mappedRequested, allowedRoots, 'Browse directory');

    // Determine matching visual root ancestor for breadcrumbs
    let rootReal = '';
    let rootLabel = '';
    if (isPathWithinRoot(currentPath, homeReal)) {
      rootReal = homeReal;
      rootLabel = 'Home';
    } else {
      const diskRoot = roots
        .filter((r) => r.kind === 'disk' && isPathWithinRoot(currentPath, r.path))
        .sort((a, b) => b.path.length - a.path.length)[0];
      if (diskRoot) {
        rootReal = diskRoot.path;
        rootLabel = diskRoot.label;
      } else {
        const matchedRoot = allowedRoots
          .filter((r) => isPathWithinRoot(currentPath, r))
          .sort((a, b) => b.length - a.length)[0];
        rootReal = matchedRoot || currentPath;
        rootLabel = path.basename(rootReal) || rootReal;
      }
    }

    const relFromRoot = path.relative(rootReal, currentPath);
    const breadcrumbs: Array<{ label: string; path: string }> = [
      { label: rootLabel, path: this.realToVirtualPath(rootReal, actorUser) },
    ];
    if (relFromRoot && relFromRoot !== '.') {
      let running = rootReal;
      for (const seg of relFromRoot.split(path.sep).filter(Boolean)) {
        running = path.join(running, seg);
        breadcrumbs.push({ label: seg, path: this.realToVirtualPath(running, actorUser) });
      }
    }

    const parentPath =
      currentPath !== rootReal && isPathWithinRoot(path.dirname(currentPath), rootReal)
        ? this.realToVirtualPath(path.dirname(currentPath), actorUser)
        : null;

    const directories: BackupDirectoryEntry[] = [];
    const internalStorageSubdirs = new Set(['trash', 'users', 'avatars', 'wallpapers']);
    const realStorageRoot = path.resolve(this.paths.storageRoot);
    try {
      const entries = fs.readdirSync(currentPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.')) continue;
        if (currentPath === realStorageRoot && internalStorageSubdirs.has(entry.name)) {
          continue;
        }
        const candidate = path.join(currentPath, entry.name);
        try {
          const real = fs.realpathSync(candidate);
          if (!allowedRoots.some((r) => isPathWithinRoot(real, r))) continue;
          directories.push({ name: entry.name, path: this.realToVirtualPath(real, actorUser) });
        } catch {
          // skip unreadable symlink or dir
        }
      }
    } catch {
      throw makeHttpError('Unable to list subdirectories in selected location.', 400);
    }

    directories.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const space = statFsSpace(currentPath);

    return {
      currentPath: this.realToVirtualPath(currentPath, actorUser),
      rootPath: this.realToVirtualPath(rootReal, actorUser),
      parentPath,
      breadcrumbs,
      directories,
      freeBytes: space.freeBytes,
      totalBytes: space.totalBytes,
    };
  }

  public createDirectory(
    parentRaw: string,
    folderNameRaw: string,
    actorUser?: SafeUser
  ): { name: string; path: string } {
    const allowedRoots = this.getAllowedRoots(actorUser);
    const parentMapped = this.virtualToRealPath(parentRaw, actorUser);
    const parentReal = resolveAndValidateBackupDir(parentMapped, allowedRoots, 'Parent directory');
    const safeName = sanitizeFilename(String(folderNameRaw || '').trim());
    if (!safeName || safeName === '.' || safeName === '..') {
      throw makeHttpError('Valid folder name is required.', 400);
    }
    const target = path.join(parentReal, safeName);
    if (fs.existsSync(target)) {
      throw makeHttpError('A file or folder with that name already exists.', 409);
    }
    fs.mkdirSync(target, { recursive: false });
    const realTarget = fs.realpathSync(target);
    return { name: safeName, path: this.realToVirtualPath(realTarget, actorUser) };
  }

  public async syncCronSchedule(): Promise<{ synced: boolean; note?: string }> {
    const helperPath = process.env.MONOLITH_BACKUP_HELPER_PATH?.trim() || DEFAULT_BACKUP_HELPER_PATH;
    const sudoBin = findBackupSudoBinary();
    const isTestDryRun = process.env.MONOLITH_BACKUP_DRY_RUN === '1' && Boolean(process.env.MONOLITH_TEST_ROOTFS);

    if (!isTestDryRun && (!sudoBin || !path.isAbsolute(helperPath) || !fs.existsSync(helperPath))) {
      return {
        synced: false,
        note: 'Scheduled cron synchronization skipped (host backup helper inactive in preview).',
      };
    }

    const tasks = this.db.listBackupTasks();
    const lines: string[] = [];
    for (const task of tasks) {
      if (!task.enabled || task.schedule === 'manual') continue;
      const cronSpec = buildCronSpecForSchedule(task.schedule);
      if (!cronSpec) continue;
      if (/[\r\n\0\t|]/.test(task.sourcePath) || /[\r\n\0\t|]/.test(task.destPath)) continue;
      lines.push(`${task.id}|${task.schedule}|${task.sourcePath}|${task.destPath}`);
    }

    const payload = lines.length > 0 ? `${lines.join('\n')}\n` : '';

    try {
      await new Promise<void>((resolve, reject) => {
        const useDirectTest = isTestDryRun && !sudoBin;
        const cmd = useDirectTest ? helperPath : sudoBin!;
        const args = useDirectTest ? ['sync-cron'] : ['-n', helperPath, 'sync-cron'];
        const child = spawn(cmd, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString();
        });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(stderr.trim() || `sync-cron exited with code ${code}`));
        });
        child.stdin.end(payload, 'utf8');
      });
      return { synced: true };
    } catch (err: unknown) {
      return { synced: false, note: (err as Error).message };
    }
  }

  public async createTask(
    rawInput: {
      name?: unknown;
      sourcePath?: unknown;
      destPath?: unknown;
      schedule?: unknown;
      enabled?: unknown;
    },
    actorUser?: SafeUser
  ): Promise<BackupTaskView> {
    const allowedRoots = this.getAllowedRoots(actorUser);
    const mappedSource =
      typeof rawInput.sourcePath === 'string' && rawInput.sourcePath.trim()
        ? this.virtualToRealPath(rawInput.sourcePath, actorUser)
        : rawInput.sourcePath;
    const mappedDest =
      typeof rawInput.destPath === 'string' && rawInput.destPath.trim()
        ? this.virtualToRealPath(rawInput.destPath, actorUser)
        : rawInput.destPath;
    const valid = validateBackupTaskInput(
      { ...rawInput, sourcePath: mappedSource, destPath: mappedDest },
      allowedRoots
    );
    const id = `bkp-${crypto.randomUUID()}`;
    const created = this.db.createBackupTask({
      id,
      name: valid.name,
      sourcePath: valid.sourcePath,
      destPath: valid.destPath,
      schedule: valid.schedule,
      enabled: valid.enabled,
    });
    await this.syncCronSchedule();
    return this.formatTaskView(created, actorUser);
  }

  public async updateTask(
    id: string,
    rawInput: {
      name?: unknown;
      sourcePath?: unknown;
      destPath?: unknown;
      schedule?: unknown;
      enabled?: unknown;
    },
    actorUser?: SafeUser
  ): Promise<BackupTaskView> {
    const existing = this.db.getBackupTaskById(id);
    if (!existing) {
      throw makeHttpError('Backup task not found.', 404);
    }
    const activeLive = this.liveProgressMap.get(id);
    if (activeLive?.running) {
      throw makeHttpError('Cannot modify a backup task while it is actively running.', 409);
    }

    const allowedRoots = this.getAllowedRoots(actorUser);
    const mappedSource =
      rawInput.sourcePath !== undefined && typeof rawInput.sourcePath === 'string' && rawInput.sourcePath.trim()
        ? this.virtualToRealPath(rawInput.sourcePath, actorUser)
        : existing.sourcePath;
    const mappedDest =
      rawInput.destPath !== undefined && typeof rawInput.destPath === 'string' && rawInput.destPath.trim()
        ? this.virtualToRealPath(rawInput.destPath, actorUser)
        : existing.destPath;

    const valid = validateBackupTaskInput(
      {
        name: rawInput.name ?? existing.name,
        sourcePath: mappedSource,
        destPath: mappedDest,
        schedule: rawInput.schedule ?? existing.schedule,
        enabled: rawInput.enabled === undefined ? existing.enabled : rawInput.enabled,
      },
      allowedRoots
    );

    const updated = this.db.updateBackupTask(id, valid)!;
    await this.syncCronSchedule();
    return this.formatTaskView(updated, actorUser);
  }

  public async deleteTask(id: string): Promise<void> {
    const activeLive = this.liveProgressMap.get(id);
    if (activeLive?.running) {
      throw makeHttpError('Cannot delete a backup task while it is running.', 409);
    }
    const removed = this.db.deleteBackupTask(id);
    if (!removed) {
      throw makeHttpError('Backup task not found.', 404);
    }
    this.liveProgressMap.delete(id);
    await this.syncCronSchedule();
  }

  public startTaskNow(id: string, actorUser?: SafeUser): BackupTaskView {
    const task = this.db.getBackupTaskById(id);
    if (!task) {
      throw makeHttpError('Backup task not found.', 404);
    }
    const currentLive = this.liveProgressMap.get(id);
    if (currentLive?.running) {
      throw makeHttpError('Backup task is already running.', 409);
    }

    const allowedRoots = this.getAllowedRoots(actorUser);
    const { sourcePath, destPath } = validateBackupPair(task.sourcePath, task.destPath, allowedRoots);

    const startedAt = new Date().toISOString();
    const initialLive: BackupLiveProgress = {
      running: true,
      percent: 0,
      speed: '0 B/s',
      bytesTransferred: 0,
      filesTransferred: 0,
      currentMessage: 'Preparing additive rsync backup...',
      startedAt,
    };
    this.liveProgressMap.set(id, initialLive);
    this.db.updateBackupTaskRunState(id, {
      lastRunAt: startedAt,
      lastStatus: 'running',
      lastMessage: 'Backup in progress...',
      lastBytesTransferred: 0,
      lastDurationMs: 0,
    });

    void this.executeAdditiveBackup(id, sourcePath, destPath, startedAt);
    return this.getTask(id, actorUser)!;
  }

  public async runTaskAndWait(id: string, actorUser?: SafeUser): Promise<BackupTaskView> {
    const task = this.db.getBackupTaskById(id);
    if (!task) {
      throw makeHttpError('Backup task not found.', 404);
    }
    const allowedRoots = this.getAllowedRoots(actorUser);
    const { sourcePath, destPath } = validateBackupPair(task.sourcePath, task.destPath, allowedRoots);
    const startedAt = new Date().toISOString();
    this.liveProgressMap.set(id, {
      running: true,
      percent: 0,
      speed: '0 B/s',
      bytesTransferred: 0,
      filesTransferred: 0,
      currentMessage: 'Preparing additive rsync backup...',
      startedAt,
    });
    this.db.updateBackupTaskRunState(id, {
      lastRunAt: startedAt,
      lastStatus: 'running',
      lastMessage: 'Backup in progress...',
      lastBytesTransferred: 0,
      lastDurationMs: 0,
    });
    await this.executeAdditiveBackup(id, sourcePath, destPath, startedAt);
    return this.getTask(id, actorUser)!;
  }

  private async executeAdditiveBackup(
    id: string,
    sourcePath: string,
    destPath: string,
    startedAtIso: string
  ): Promise<void> {
    const startedMs = Date.now();
    const installed = isInstalledInstance(this.paths);
    const helperPath = process.env.MONOLITH_BACKUP_HELPER_PATH?.trim() || DEFAULT_BACKUP_HELPER_PATH;
    const sudoBin = findBackupSudoBinary();
    const rsyncBin = findRsyncBinary();

    const updateLive = (patch: Partial<BackupLiveProgress>) => {
      const prev = this.liveProgressMap.get(id) || {
        running: true,
        percent: 0,
        speed: '',
        bytesTransferred: 0,
        filesTransferred: 0,
        currentMessage: '',
        startedAt: startedAtIso,
      };
      this.liveProgressMap.set(id, { ...prev, ...patch });
    };

    try {
      if (installed) {
        if (!sudoBin || !path.isAbsolute(helperPath) || !fs.existsSync(helperPath)) {
          throw new Error(
            'Privileged backup helper (/usr/local/sbin/monolith-backup-helper via sudo -n) is unavailable on host.'
          );
        }
        await this.spawnRsyncProcess(
          id,
          sudoBin,
          ['-n', helperPath, 'run-sync', sourcePath, destPath],
          updateLive
        );
      } else if (rsyncBin) {
        await this.spawnRsyncProcess(id, rsyncBin, buildRsyncArgs(sourcePath, destPath), updateLive);
      } else {
        if (process.env.MONOLITH_BACKUP_REQUIRE_RSYNC === '1') {
          throw new Error('rsync binary not found on system.');
        }
        await this.runPreviewAdditiveSync(sourcePath, destPath, updateLive);
      }

      const finalLive = this.liveProgressMap.get(id);
      const durationMs = Math.max(1, Date.now() - startedMs);
      const totalBytes = finalLive?.bytesTransferred || 0;
      const doneMessage = 'Additive backup completed successfully.';

      this.liveProgressMap.set(id, {
        running: false,
        percent: 100,
        speed: finalLive?.speed || '',
        bytesTransferred: totalBytes,
        filesTransferred: finalLive?.filesTransferred || 0,
        currentMessage: doneMessage,
        startedAt: startedAtIso,
      });

      this.db.updateBackupTaskRunState(id, {
        lastRunAt: startedAtIso,
        lastStatus: 'completed',
        lastMessage: doneMessage,
        lastBytesTransferred: totalBytes,
        lastDurationMs: durationMs,
      });
    } catch (err: unknown) {
      const durationMs = Math.max(1, Date.now() - startedMs);
      const msg = (err as Error).message || 'Backup execution failed.';
      const prev = this.liveProgressMap.get(id);
      this.liveProgressMap.set(id, {
        running: false,
        percent: prev?.percent || 0,
        speed: '',
        bytesTransferred: prev?.bytesTransferred || 0,
        filesTransferred: prev?.filesTransferred || 0,
        currentMessage: msg,
        startedAt: startedAtIso,
      });
      this.db.updateBackupTaskRunState(id, {
        lastRunAt: startedAtIso,
        lastStatus: 'failed',
        lastMessage: msg,
        lastBytesTransferred: prev?.bytesTransferred || 0,
        lastDurationMs: durationMs,
      });
    }
  }

  private spawnRsyncProcess(
    _taskId: string,
    cmd: string,
    args: string[],
    updateLive: (patch: Partial<BackupLiveProgress>) => void
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let remainder = '';
      let stderrText = '';
      let maxPercent = 0;
      let maxBytes = 0;
      let maxFiles = 0;
      let lastSpeed = '';

      const handleChunk = (chunk: Buffer) => {
        const text = remainder + chunk.toString('utf8');
        const parts = text.split(/[\r\n]+/);
        remainder = parts.pop() || '';
        for (const rawLine of parts) {
          const line = rawLine.trim();
          if (!line) continue;
          const parsed = parseRsyncProgress2Line(line);
          if (parsed) {
            maxPercent = Math.max(maxPercent, parsed.percent);
            maxBytes = Math.max(maxBytes, parsed.bytesTransferred);
            if (parsed.filesTransferred !== undefined) {
              maxFiles = Math.max(maxFiles, parsed.filesTransferred);
            }
            lastSpeed = parsed.speed;
            updateLive({
              percent: maxPercent,
              speed: lastSpeed,
              bytesTransferred: maxBytes,
              filesTransferred: maxFiles,
              currentMessage: `Syncing (${maxPercent}% · ${lastSpeed})`,
            });
          } else if (!line.startsWith('sending incremental') && line.length <= 160) {
            updateLive({
              currentMessage: line,
            });
          }
        }
      };

      child.stdout.on('data', handleChunk);
      child.stderr.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (remainder.trim()) {
          const parsed = parseRsyncProgress2Line(remainder);
          if (parsed) {
            updateLive({
              percent: Math.max(maxPercent, parsed.percent),
              speed: parsed.speed,
              bytesTransferred: Math.max(maxBytes, parsed.bytesTransferred),
            });
          }
        }
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(stderrText.trim() || `rsync exited with code ${code}`));
        }
      });
    });
  }

  private async runPreviewAdditiveSync(
    sourcePath: string,
    destPath: string,
    updateLive: (patch: Partial<BackupLiveProgress>) => void
  ): Promise<void> {
    // Preview-only additive incremental sync (preserves all destination-only files, zero deletions).
    const plan = collectAdditiveCopyPlan(sourcePath, destPath);
    for (const dirPath of plan.dirs) {
      fs.mkdirSync(dirPath, { recursive: true });
    }

    const totalFiles = Math.max(1, plan.files.length);
    let copiedBytes = 0;
    let copiedFiles = 0;
    const t0 = Date.now();

    for (const item of plan.files) {
      fs.mkdirSync(path.dirname(item.dst), { recursive: true });
      let shouldCopy = true;
      if (fs.existsSync(item.dst)) {
        const dstStat = fs.statSync(item.dst);
        if (dstStat.size === item.size && Math.abs(dstStat.mtimeMs - item.mtimeMs) < 1000) {
          shouldCopy = false;
        }
      }
      if (shouldCopy) {
        fs.copyFileSync(item.src, item.dst);
        try {
          fs.utimesSync(item.dst, new Date(), new Date(item.mtimeMs));
        } catch {
          // ignore
        }
      }
      copiedBytes += item.size;
      copiedFiles += 1;

      const pct =
        plan.totalBytes > 0
          ? Math.min(99, Math.round((copiedBytes / plan.totalBytes) * 100))
          : Math.min(99, Math.round((copiedFiles / totalFiles) * 100));
      const elapsedSec = Math.max(0.1, (Date.now() - t0) / 1000);
      const mbPerSec = (copiedBytes / (1024 * 1024) / elapsedSec).toFixed(2);

      updateLive({
        percent: pct,
        speed: `${mbPerSec} MB/s`,
        bytesTransferred: copiedBytes,
        filesTransferred: copiedFiles,
        currentMessage: `Syncing ${path.basename(item.src)}`,
      });
      await new Promise((r) => setTimeout(r, 15));
    }

    updateLive({
      percent: 100,
      bytesTransferred: copiedBytes,
      filesTransferred: copiedFiles,
      currentMessage: 'Additive backup completed successfully.',
    });
  }

  public async checkHelperHealth(): Promise<{ ready: boolean; detail: string }> {
    const helperPath = process.env.MONOLITH_BACKUP_HELPER_PATH?.trim() || DEFAULT_BACKUP_HELPER_PATH;
    const sudoBin = findBackupSudoBinary();
    if (!sudoBin || !path.isAbsolute(helperPath) || !fs.existsSync(helperPath)) {
      const rsync = findRsyncBinary();
      return {
        ready: Boolean(rsync),
        detail: rsync ? `rsync ready (${rsync})` : 'Host rsync helper inactive in preview workspace',
      };
    }
    try {
      const { stdout } = await execFileAsync(sudoBin, ['-n', helperPath, 'check'], { timeout: 5000 });
      return { ready: true, detail: stdout.trim() || 'MONOLITH_BACKUP_HELPER_OK' };
    } catch (err: unknown) {
      return { ready: false, detail: (err as Error).message };
    }
  }
}
