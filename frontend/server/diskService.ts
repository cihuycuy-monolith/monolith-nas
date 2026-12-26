import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isInstalledInstance, type MonolithPaths } from './config.ts';
import { resolveSafePath, sanitizeFilename } from './security.ts';

export type FileScope = 'personal' | 'disk';

export const PERMANENT_HOME_FOLDERS = ['Download', 'Document', 'Photo', 'Video'] as const;

const PERMANENT_HOME_SET = new Set<string>(PERMANENT_HOME_FOLDERS);

const VIRTUAL_FS_TYPES = new Set([
  'proc',
  'sysfs',
  'tmpfs',
  'devtmpfs',
  'devpts',
  'cgroup',
  'cgroup2',
  'pstore',
  'securityfs',
  'debugfs',
  'tracefs',
  'configfs',
  'fusectl',
  'hugetlbfs',
  'mqueue',
  'binfmt_misc',
  'autofs',
  'rpc_pipefs',
  'overlay',
  'squashfs',
  'nsfs',
  'efivarfs',
  'bpf',
  'ramfs',
  'selinuxfs',
  'fuse.portal',
  'fuse.gvfsd-fuse',
  'fuse.lxcfs',
  'devfs',
  'fdescfs',
  'nfsd',
  'sunrpc',
  '9p',
]);

const EXACT_EXCLUDED_MOUNTS = new Set([
  '/',
  '/boot',
  '/efi',
  '/home',
  '/opt',
  '/usr',
  '/var',
  '/etc',
  '/root',
  '/tmp',
  '/run',
  '/srv',
  '/proc',
  '/sys',
  '/dev',
]);

const PREFIX_EXCLUDED_MOUNTS = [
  '/boot/',
  '/efi/',
  '/opt/',
  '/usr/',
  '/var/',
  '/etc/',
  '/proc/',
  '/sys/',
  '/dev/',
  '/snap/',
];

export interface RawMountEntry {
  device: string;
  mountPoint: string;
  fsType: string;
  options: string[];
}

export interface DetectedDisk {
  id: string;
  label: string;
  device: string;
  mountPoint: string;
  fsType: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  readOnly: boolean;
  removable: boolean;
  transport: string;
  model: string;
}

interface LsblkNode {
  name?: string;
  label?: string | null;
  fstype?: string | null;
  mountpoint?: string | null;
  size?: number | string | null;
  rm?: boolean | number | null;
  tran?: string | null;
  model?: string | null;
  children?: LsblkNode[];
}

function canWriteDirectory(targetPath: string): boolean {
  try {
    if (!fs.existsSync(targetPath)) return false;
    const stat = fs.statSync(targetPath);
    if (!stat.isDirectory()) return false;
    fs.accessSync(targetPath, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function canReadDirectory(targetPath: string): boolean {
  try {
    if (!fs.existsSync(targetPath)) return false;
    const stat = fs.statSync(targetPath);
    if (!stat.isDirectory()) return false;
    fs.accessSync(targetPath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function isPermanentHomeFolder(scope: FileScope, relPath: string): boolean {
  if (scope !== 'personal') return false;
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned.includes('/')) return false;
  return PERMANENT_HOME_SET.has(cleaned);
}

export interface UserHomeTarget {
  username: string;
  displayName?: string;
  role?: 'master_admin' | 'standard';
  homeScope?: 'personal' | 'disk';
  homeDiskId?: string;
  homeParentPath?: string;
  homeFolderName?: string;
}

export function deriveSafeFolderName(preferredName: string, fallbackUsername: string): string {
  const cleaned = String(preferredName || '')
    .replace(/\0/g, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 64);

  if (cleaned && cleaned !== '.' && cleaned !== '..') {
    return cleaned;
  }
  return sanitizeFilename(fallbackUsername);
}

export function pickUniqueFolderName(
  parentDir: string,
  desiredName: string,
  currentExistingPath?: string
): string {
  const safeDesired = deriveSafeFolderName(desiredName, 'user');
  const resolvedCurrent = currentExistingPath ? path.resolve(currentExistingPath) : null;

  const isAvailable = (candidateName: string): boolean => {
    const candidatePath = resolveSafePath(parentDir, candidateName);
    if (resolvedCurrent && path.resolve(candidatePath) === resolvedCurrent) {
      return true;
    }
    return !fs.existsSync(candidatePath);
  };

  if (isAvailable(safeDesired)) {
    return safeDesired;
  }

  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${safeDesired} (${i})`;
    if (isAvailable(candidate)) {
      return candidate;
    }
  }
  return `${safeDesired}-${Date.now()}`;
}

export function resolveUserHomeRootParent(paths: MonolithPaths): string {
  const customHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT?.trim();
  if (customHomeRoot) {
    return path.resolve(customHomeRoot);
  }
  if (process.platform === 'linux' && isInstalledInstance(paths) && canWriteDirectory('/home')) {
    return '/home';
  }
  return path.resolve(paths.usersDir);
}

export function resolveDefaultUserHomePath(paths: MonolithPaths, username: string): string {
  const safeName = sanitizeFilename(username);
  const customHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT?.trim();
  if (customHomeRoot) {
    return resolveSafePath(customHomeRoot, safeName);
  }

  if (process.platform === 'linux' && fs.existsSync('/home')) {
    const nativeCandidate = resolveSafePath('/home', safeName);
    if (canWriteDirectory(nativeCandidate)) {
      return nativeCandidate;
    }
    if (isInstalledInstance(paths) && canWriteDirectory('/home')) {
      return nativeCandidate;
    }
  }

  return resolveSafePath(paths.usersDir, safeName);
}

/**
 * Resolves the native or assigned Home directory for a MONOLITH user.
 * - Master Admins (and legacy users without custom target) operate in /home/<username> (or paths.usersDir/<username>).
 * - Standard Users with an assigned storage location operate inside their dedicated folder on the chosen disk/partition/parent folder.
 */
export function resolveUserHomeLocation(
  paths: MonolithPaths,
  userOrUsername: string | UserHomeTarget
): { baseRootDir: string; parentDir: string; folderName: string; homePath: string } {
  if (typeof userOrUsername === 'string') {
    const homePath = resolveDefaultUserHomePath(paths, userOrUsername);
    const parentDir = path.dirname(homePath);
    return {
      baseRootDir: parentDir,
      parentDir,
      folderName: path.basename(homePath),
      homePath,
    };
  }

  const isStandardWithAssignment =
    userOrUsername.role === 'standard' &&
    Boolean(userOrUsername.homeFolderName || userOrUsername.homeScope === 'disk' || userOrUsername.homeParentPath);

  if (!isStandardWithAssignment) {
    const homePath = resolveDefaultUserHomePath(paths, userOrUsername.username);
    const parentDir = path.dirname(homePath);
    return {
      baseRootDir: parentDir,
      parentDir,
      folderName: path.basename(homePath),
      homePath,
    };
  }

  const scope = userOrUsername.homeScope === 'disk' ? 'disk' : 'personal';
  const baseRootDir =
    scope === 'disk'
      ? resolveDiskMountById(paths, userOrUsername.homeDiskId || '', false).mountPoint
      : resolveUserHomeRootParent(paths);

  const cleanParentRel = (userOrUsername.homeParentPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const parentDir = cleanParentRel ? resolveSafePath(baseRootDir, cleanParentRel) : baseRootDir;
  const folderName = userOrUsername.homeFolderName
    ? deriveSafeFolderName(userOrUsername.homeFolderName, userOrUsername.username)
    : deriveSafeFolderName(userOrUsername.displayName || userOrUsername.username, userOrUsername.username);
  const homePath = resolveSafePath(parentDir, folderName);

  return {
    baseRootDir,
    parentDir,
    folderName,
    homePath,
  };
}

export function resolveUserHomePath(
  paths: MonolithPaths,
  userOrUsername: string | UserHomeTarget
): string {
  return resolveUserHomeLocation(paths, userOrUsername).homePath;
}

export function ensurePermanentHomeFolders(homeDir: string): void {
  fs.mkdirSync(homeDir, { recursive: true });
  for (const folder of PERMANENT_HOME_FOLDERS) {
    const subPath = path.join(homeDir, folder);
    if (!fs.existsSync(subPath)) {
      fs.mkdirSync(subPath, { recursive: true });
    }
  }
}

export function unescapeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8))
  );
}

export function parseProcMounts(content: string): RawMountEntry[] {
  const entries: RawMountEntry[] = [];
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    const device = unescapeMountPath(parts[0]);
    const mountPoint = unescapeMountPath(parts[1]);
    const fsType = parts[2].toLowerCase();
    const options = parts[3].split(',').filter(Boolean);
    entries.push({ device, mountPoint, fsType, options });
  }
  return entries;
}

export function isEligibleUserDiskMount(
  mount: RawMountEntry,
  paths: MonolithPaths
): boolean {
  const mp = path.resolve(mount.mountPoint);
  if (!mount.fsType || VIRTUAL_FS_TYPES.has(mount.fsType)) {
    return false;
  }
  if (EXACT_EXCLUDED_MOUNTS.has(mp)) {
    return false;
  }
  if (PREFIX_EXCLUDED_MOUNTS.some((prefix) => mp.startsWith(prefix))) {
    return false;
  }
  if (mp.startsWith('/run/') && !mp.startsWith('/run/media/')) {
    return false;
  }
  if (mp === '/home' || mp.startsWith('/home/')) {
    // Allow external mounts explicitly placed under /home/*/media or similar only if not user home root
    const parts = mp.split('/').filter(Boolean);
    if (parts.length <= 2) return false;
  }
  // Never expose internal MONOLITH NAS storage/app roots as raw external drives
  const resolvedStorage = path.resolve(paths.storageRoot);
  if (mp === resolvedStorage || resolvedStorage.startsWith(mp + path.sep)) {
    return false;
  }
  const appRoot = path.resolve(process.cwd());
  if (mp === appRoot || appRoot.startsWith(mp + path.sep)) {
    return false;
  }
  return true;
}

function readLsblkMetadata(): Map<string, LsblkNode> {
  const map = new Map<string, LsblkNode>();
  try {
    const out = execFileSync(
      'lsblk',
      ['-J', '-b', '-o', 'NAME,LABEL,FSTYPE,MOUNTPOINT,SIZE,RM,TRAN,MODEL'],
      { timeout: 1500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const parsed = JSON.parse(out) as { blockdevices?: LsblkNode[] };
    const visit = (nodes: LsblkNode[] | undefined, parentModel = '', parentTran = '', parentRm = false) => {
      if (!nodes) return;
      for (const n of nodes) {
        const model = (n.model || parentModel || '').trim();
        const tran = (n.tran || parentTran || '').trim().toLowerCase();
        const rm = Boolean(n.rm) || parentRm;
        if (n.mountpoint) {
          map.set(path.resolve(n.mountpoint), { ...n, model, tran, rm });
        }
        if (n.children) {
          visit(n.children, model, tran, rm);
        }
      }
    };
    visit(parsed.blockdevices);
  } catch {
    // lsblk is optional enrichment; /proc/mounts remains primary
  }
  return map;
}

export function buildDiskId(device: string, mountPoint: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${device}|${path.resolve(mountPoint)}`)
    .digest('hex')
    .slice(0, 12);
  return `disk-${hash}`;
}

export function formatFsLabel(fsType: string): string {
  const lower = fsType.toLowerCase();
  if (lower === 'vfat' || lower === 'msdos') return 'FAT32';
  if (lower === 'fuseblk' || lower === 'ntfs3') return 'NTFS';
  return lower.toUpperCase();
}

export function detectMountedDisks(paths: MonolithPaths): DetectedDisk[] {
  const mountsFile = process.env.MONOLITH_DISK_MOUNTS_FILE?.trim() || '/proc/mounts';
  if (!fs.existsSync(mountsFile)) {
    return [];
  }

  let content = '';
  try {
    content = fs.readFileSync(mountsFile, 'utf8');
  } catch {
    return [];
  }

  const parsedMounts = parseProcMounts(content);
  const lsblkByMount = mountsFile === '/proc/mounts' ? readLsblkMetadata() : new Map<string, LsblkNode>();
  const seenMounts = new Set<string>();
  const disks: DetectedDisk[] = [];

  for (const mount of parsedMounts) {
    const resolvedMount = path.resolve(mount.mountPoint);
    if (seenMounts.has(resolvedMount)) continue;
    if (!isEligibleUserDiskMount(mount, paths)) continue;
    if (!canReadDirectory(resolvedMount)) continue;
    seenMounts.add(resolvedMount);

    const lsblkInfo = lsblkByMount.get(resolvedMount);
    const fsType = (lsblkInfo?.fstype || mount.fsType || 'unknown').toLowerCase();
    const mountRo = mount.options.includes('ro') || fsType === 'iso9660' || fsType === 'udf';
    const writable = !mountRo && canWriteDirectory(resolvedMount);

    let totalBytes = 0;
    let freeBytes = 0;
    let usedBytes = 0;
    try {
      const stats = fs.statfsSync(resolvedMount);
      totalBytes = stats.blocks * stats.bsize;
      freeBytes = stats.bavail * stats.bsize;
      usedBytes = Math.max(0, totalBytes - freeBytes);
    } catch {
      const lsblkSize = Number(lsblkInfo?.size || 0);
      if (Number.isFinite(lsblkSize) && lsblkSize > 0) {
        totalBytes = lsblkSize;
      }
    }

    const baseName = path.basename(resolvedMount) || mount.device.split('/').pop() || 'Disk';
    const label = (lsblkInfo?.label || '').trim() || baseName;

    disks.push({
      id: buildDiskId(mount.device, resolvedMount),
      label,
      device: mount.device,
      mountPoint: resolvedMount,
      fsType: formatFsLabel(fsType),
      totalBytes,
      usedBytes,
      freeBytes,
      readOnly: !writable,
      removable: Boolean(lsblkInfo?.rm) || lsblkInfo?.tran === 'usb',
      transport: lsblkInfo?.tran || (mount.device.startsWith('//') ? 'smb' : ''),
      model: lsblkInfo?.model || '',
    });
  }

  return disks.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }));
}

export function resolveDiskMountById(
  paths: MonolithPaths,
  diskId: string,
  requireWrite = false
): DetectedDisk {
  if (!diskId || typeof diskId !== 'string') {
    const err = new Error('Disk identifier is required.') as Error & { statusCode?: number };
    err.statusCode = 400;
    throw err;
  }
  const disks = detectMountedDisks(paths);
  const found = disks.find((d) => d.id === diskId);
  if (!found) {
    const err = new Error('Selected disk or partition is not available or has been unmounted.') as Error & {
      statusCode?: number;
    };
    err.statusCode = 404;
    throw err;
  }
  if (requireWrite && found.readOnly) {
    const err = new Error(`Partition "${found.label}" (${found.fsType}) is mounted read-only.`) as Error & {
      statusCode?: number;
      code?: string;
    };
    err.statusCode = 403;
    err.code = 'EROFS';
    throw err;
  }
  return found;
}
