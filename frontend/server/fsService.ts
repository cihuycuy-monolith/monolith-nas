import fs from 'node:fs';
import path from 'node:path';
import type { MonolithPaths } from './config.ts';
import type { SafeUser } from './db.ts';
import {
  deriveSafeFolderName,
  detectMountedDisks,
  ensurePermanentHomeFolders,
  isPermanentHomeFolder,
  pickUniqueFolderName,
  resolveDiskMountById,
  resolveUserHomeLocation,
  resolveUserHomePath,
  resolveUserHomeRootParent,
  type FileScope,
  type UserHomeTarget,
} from './diskService.ts';
import { extractMediaCaptureDate } from './mediaDate.ts';
import { resolveSafePath } from './security.ts';

export type MediaCategory = 'folder' | 'image' | 'video' | 'audio' | 'document' | 'archive' | 'other';

export interface FileEntry {
  name: string;
  relPath: string;
  scope: FileScope;
  diskId?: string;
  isDir: boolean;
  isPermanent?: boolean;
  sizeBytes: number;
  mimeType: string;
  category: MediaCategory;
  modifiedAt: string;
  createdAt: string;
  takenAt?: string;
  ownerUserId?: string;
  ownerDisplayName?: string;
  extension: string;
}

const MIME_MAP: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.log': 'text/plain',
  '.ts': 'text/plain',
  '.tsx': 'text/plain',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
};

export function getMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

export function getMediaCategory(filename: string, isDir: boolean): MediaCategory {
  if (isDir) return 'folder';
  const ext = path.extname(filename).toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg', '.bmp', '.avif'].includes(ext)) return 'image';
  if (['.mp4', '.webm', '.mov', '.m4v'].includes(ext)) return 'video';
  if (['.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac'].includes(ext)) return 'audio';
  if (['.pdf', '.txt', '.md', '.json', '.csv', '.log', '.doc', '.docx'].includes(ext)) return 'document';
  if (['.zip', '.tar', '.gz', '.7z', '.rar'].includes(ext)) return 'archive';
  return 'other';
}

export function ensureUserHomeDir(
  paths: MonolithPaths,
  userOrUsername: string | UserHomeTarget
): string {
  const homeDir = resolveUserHomePath(paths, userOrUsername);
  ensurePermanentHomeFolders(homeDir);
  return homeDir;
}

export function resolveScopeBase(
  paths: MonolithPaths,
  user: SafeUser,
  scope: FileScope,
  requireWrite = false,
  diskId?: string
): string {
  if (scope === 'personal') {
    if (user.role === 'standard' && user.homeScope === 'disk' && requireWrite) {
      resolveDiskMountById(paths, user.homeDiskId || '', true);
    }
    return ensureUserHomeDir(paths, user);
  }
  if (scope === 'disk') {
    if (user.role !== 'master_admin') {
      const err = new Error('Access to system disks and partitions is restricted to administrators.') as Error & {
        statusCode?: number;
      };
      err.statusCode = 403;
      throw err;
    }
    const disk = resolveDiskMountById(paths, diskId || '', requireWrite);
    return disk.mountPoint;
  }
  throw new Error('Invalid storage scope.');
}

export function provisionStandardUserHome(params: {
  paths: MonolithPaths;
  username: string;
  displayName: string;
  homeScope: 'personal' | 'disk';
  homeDiskId?: string;
  homeParentPath?: string;
}): { homeScope: 'personal' | 'disk'; homeDiskId: string; homeParentPath: string; homeFolderName: string; homePath: string } {
  const homeScope = params.homeScope === 'disk' ? 'disk' : 'personal';
  const homeDiskId = homeScope === 'disk' ? (params.homeDiskId || '').trim() : '';
  const cleanParent = String(params.homeParentPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');

  const baseRootDir =
    homeScope === 'disk'
      ? resolveDiskMountById(params.paths, homeDiskId, true).mountPoint
      : resolveUserHomeRootParent(params.paths);

  const parentDir = cleanParent ? resolveSafePath(baseRootDir, cleanParent) : baseRootDir;
  fs.mkdirSync(parentDir, { recursive: true });

  const desiredName = deriveSafeFolderName(params.displayName, params.username);
  const folderName = pickUniqueFolderName(parentDir, desiredName);
  const homePath = resolveSafePath(parentDir, folderName);
  ensurePermanentHomeFolders(homePath);

  return {
    homeScope,
    homeDiskId,
    homeParentPath: cleanParent,
    homeFolderName: folderName,
    homePath,
  };
}

export function renameAssignedUserHomeFolder(params: {
  paths: MonolithPaths;
  user: UserHomeTarget;
  newDisplayName: string;
  nextHomeScope?: 'personal' | 'disk';
  nextHomeDiskId?: string;
  nextHomeParentPath?: string;
}): { homeScope: 'personal' | 'disk'; homeDiskId: string; homeParentPath: string; homeFolderName: string; homePath: string } {
  const currentLoc = resolveUserHomeLocation(params.paths, params.user);
  const targetScope = params.nextHomeScope ?? (params.user.homeScope === 'disk' ? 'disk' : 'personal');
  const targetDiskId = targetScope === 'disk' ? (params.nextHomeDiskId ?? params.user.homeDiskId ?? '').trim() : '';
  const targetParentRel = String(params.nextHomeParentPath ?? params.user.homeParentPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');

  const targetBaseRoot =
    targetScope === 'disk'
      ? resolveDiskMountById(params.paths, targetDiskId, true).mountPoint
      : resolveUserHomeRootParent(params.paths);

  const targetParentDir = targetParentRel ? resolveSafePath(targetBaseRoot, targetParentRel) : targetBaseRoot;
  fs.mkdirSync(targetParentDir, { recursive: true });

  const desiredFolderName = deriveSafeFolderName(params.newDisplayName, params.user.username);
  const existingSourcePath = fs.existsSync(currentLoc.homePath) ? currentLoc.homePath : undefined;
  const nextFolderName = pickUniqueFolderName(targetParentDir, desiredFolderName, existingSourcePath);
  const nextHomePath = resolveSafePath(targetParentDir, nextFolderName);

  if (existingSourcePath && path.resolve(existingSourcePath) !== path.resolve(nextHomePath)) {
    movePathCrossDeviceSafe(existingSourcePath, nextHomePath);
  }
  ensurePermanentHomeFolders(nextHomePath);

  return {
    homeScope: targetScope,
    homeDiskId: targetDiskId,
    homeParentPath: targetParentRel,
    homeFolderName: nextFolderName,
    homePath: nextHomePath,
  };
}

export function calculateDirectorySize(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(fullPath).size;
        } catch {
          // ignore
        }
      }
    }
  }
  return total;
}

function formatBytesServer(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

export function assertQuotaAvailable(paths: MonolithPaths, user: SafeUser, incomingBytes: number): void {
  if (user.quotaBytes <= 0) return;
  const userHome = ensureUserHomeDir(paths, user);
  const used = calculateDirectorySize(userHome);
  if (used + incomingBytes > user.quotaBytes) {
    const remaining = Math.max(0, user.quotaBytes - used);
    const err = new Error(
      `Personal storage quota exceeded (${formatBytesServer(remaining)} remaining of ${formatBytesServer(user.quotaBytes)}).`
    ) as Error & { statusCode?: number; code?: string };
    err.statusCode = 507;
    err.code = 'EDQUOT';
    throw err;
  }
}

export function assertDiskSpaceAvailable(storageRoot: string, requiredBytes: number): void {
  const stats = fs.statfsSync(storageRoot);
  const freeBytes = stats.bavail * stats.bsize;
  if (requiredBytes > 0 && requiredBytes > freeBytes) {
    const err = new Error(
      `Insufficient disk space on host volume (${formatBytesServer(freeBytes)} available, ${formatBytesServer(requiredBytes)} required).`
    ) as Error & { statusCode?: number; code?: string };
    err.statusCode = 507;
    err.code = 'ENOSPC';
    throw err;
  }
}

export function mapFsErrorMessage(err: unknown): { status: number; message: string } {
  const e = err as { code?: string; statusCode?: number; message?: string };
  const code = e?.code;
  const rawMsg = e?.message || '';

  if (code === 'ENOSPC' || rawMsg.includes('Insufficient disk space')) {
    return {
      status: 507,
      message: rawMsg.includes('Insufficient disk space')
        ? rawMsg
        : 'Host storage disk is full (ENOSPC). Free up space before uploading.',
    };
  }
  if (code === 'EDQUOT' || rawMsg.toLowerCase().includes('quota exceeded')) {
    return {
      status: 507,
      message: rawMsg || 'Storage quota exceeded.',
    };
  }
  if (code === 'EROFS') {
    return {
      status: 503,
      message: 'Host storage volume is mounted read-only (EROFS).',
    };
  }
  if (code === 'EACCES' || code === 'EPERM' || rawMsg.toLowerCase().includes('permission') || rawMsg.toLowerCase().includes('access denied')) {
    return {
      status: 403,
      message: rawMsg || 'Permission denied while writing to host storage.',
    };
  }
  if (code === 'ENAMETOOLONG') {
    return {
      status: 400,
      message: 'File or folder path exceeds the filesystem maximum length.',
    };
  }
  if (code === 'EEXIST' || code === 'ENOTDIR') {
    return {
      status: 409,
      message: 'A file with the same name conflicts with creating this folder path.',
    };
  }
  if (code === 'EISDIR') {
    return {
      status: 409,
      message: 'A folder already exists at the destination file path.',
    };
  }
  if (code === 'ENOENT') {
    return {
      status: 404,
      message: 'Destination directory does not exist.',
    };
  }
  if (code === 'ENODEV' || code === 'ENXIO' || code === 'ESTALE') {
    return {
      status: 503,
      message: 'External storage device was disconnected or unmounted during the operation.',
    };
  }
  if (code === 'EBUSY') {
    return {
      status: 409,
      message: 'Storage resource is currently busy with another active operation.',
    };
  }
  if (code === 'EIO') {
    return {
      status: 500,
      message: 'Host disk I/O error while accessing or saving data (check drive connection).',
    };
  }
  return {
    status: e?.statusCode || 400,
    message: rawMsg || 'Operation failed due to a storage error.',
  };
}

const DISK_ROOT_SYSTEM_NOISE = new Set(['lost+found', '$RECYCLE.BIN', 'System Volume Information']);

export function listDirectoryEntries(params: {
  baseDir: string;
  relPath: string;
  scope: FileScope;
  diskId?: string;
  filter?: string;
  search?: string;
  sortBy?: 'name' | 'size' | 'modified' | 'type';
  sortDir?: 'asc' | 'desc';
  offset?: number;
  limit?: number;
}): { items: FileEntry[]; total: number; currentPath: string } {
  const targetDir = resolveSafePath(params.baseDir, params.relPath);
  if (!fs.existsSync(targetDir)) {
    throw new Error('Directory does not exist.');
  }
  const stat = fs.statSync(targetDir);
  if (!stat.isDirectory()) {
    throw new Error('Path is not a directory.');
  }

  const dirents = fs.readdirSync(targetDir, { withFileTypes: true });
  const entries: FileEntry[] = [];
  const cleanRel = params.relPath.replace(/^\/+|\/+$/g, '');

  for (const dirent of dirents) {
    if (dirent.name.startsWith('.') || dirent.isSymbolicLink()) continue;
    if (params.scope === 'disk' && cleanRel === '' && DISK_ROOT_SYSTEM_NOISE.has(dirent.name)) {
      continue;
    }
    const full = path.join(targetDir, dirent.name);
    let fStat: fs.Stats;
    try {
      fStat = fs.statSync(full);
    } catch {
      continue;
    }
    const isDir = fStat.isDirectory();
    const entryRel = cleanRel ? `${cleanRel}/${dirent.name}` : dirent.name;
    const category = getMediaCategory(dirent.name, isDir);
    const mimeType = isDir ? 'inode/directory' : getMimeType(dirent.name);
    const extension = isDir ? '' : path.extname(dirent.name).toLowerCase().replace(/^\./, '');
    const isPermanent = isDir && isPermanentHomeFolder(params.scope, entryRel);

    if (params.search && !dirent.name.toLowerCase().includes(params.search.toLowerCase())) {
      continue;
    }
    if (params.filter && params.filter !== 'all') {
      if (params.filter === 'folders' && !isDir) continue;
      if (params.filter === 'images' && category !== 'image') continue;
      if (params.filter === 'videos' && category !== 'video') continue;
      if (params.filter === 'audio' && category !== 'audio') continue;
      if (params.filter === 'documents' && category !== 'document') continue;
    }

    const isMediaEntry = !isDir && (category === 'image' || category === 'video' || category === 'audio');
    const timestamps = isMediaEntry
      ? extractMediaCaptureDate(full, extension ? `.${extension}` : '', fStat)
      : {
          takenAt: undefined,
          modifiedAt: fStat.mtime.toISOString(),
          createdAt: fStat.birthtime.toISOString(),
        };

    entries.push({
      name: dirent.name,
      relPath: entryRel,
      scope: params.scope,
      diskId: params.diskId,
      isDir,
      isPermanent,
      sizeBytes: isDir ? 0 : fStat.size,
      mimeType,
      category,
      modifiedAt: timestamps.modifiedAt,
      createdAt: timestamps.createdAt,
      ...(timestamps.takenAt ? { takenAt: timestamps.takenAt } : {}),
      extension,
    });
  }

  const sortBy = params.sortBy || 'name';
  const dirMul = params.sortDir === 'desc' ? -1 : 1;

  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let cmp = 0;
    if (sortBy === 'size') cmp = a.sizeBytes - b.sizeBytes;
    else if (sortBy === 'modified') cmp = a.modifiedAt.localeCompare(b.modifiedAt);
    else if (sortBy === 'type') cmp = a.category.localeCompare(b.category) || a.name.localeCompare(b.name);
    else cmp = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    return cmp * dirMul;
  });

  const total = entries.length;
  const offset = Math.max(0, params.offset || 0);
  const limit = Math.min(500, Math.max(1, params.limit || 200));

  return {
    items: entries.slice(offset, offset + limit),
    total,
    currentPath: cleanRel,
  };
}

export function scanMediaFiles(
  paths: MonolithPaths,
  user: SafeUser,
  categoryFilter: 'image' | 'video' | 'audio' | 'all',
  allUsers: SafeUser[] = []
): FileEntry[] {
  const results: FileEntry[] = [];
  const maxScannedItems = 2500;
  const maxReturnedItems = 800;
  const seenAbsolutePaths = new Set<string>();

  const scanRoot = (
    baseDir: string,
    scope: FileScope,
    diskId?: string,
    owner?: { id: string; displayName: string }
  ) => {
    if (!fs.existsSync(baseDir)) return;
    const queue: Array<{ full: string; rel: string }> = [{ full: baseDir, rel: '' }];
    while (queue.length > 0 && results.length < maxScannedItems) {
      const { full, rel } = queue.shift()!;
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of dirents) {
        if (d.name.startsWith('.') || d.isSymbolicLink()) continue;
        if (scope === 'disk' && rel === '' && DISK_ROOT_SYSTEM_NOISE.has(d.name)) continue;
        const nextFull = path.join(full, d.name);
        const nextRel = rel ? `${rel}/${d.name}` : d.name;
        if (d.isDirectory()) {
          queue.push({ full: nextFull, rel: nextRel });
        } else if (d.isFile()) {
          const resolvedAbs = path.resolve(nextFull);
          if (seenAbsolutePaths.has(resolvedAbs)) continue;
          const cat = getMediaCategory(d.name, false);
          if (categoryFilter === 'all' || cat === categoryFilter) {
            try {
              const stat = fs.statSync(nextFull);
              const extWithDot = path.extname(d.name);
              const dates = extractMediaCaptureDate(nextFull, extWithDot, stat);
              seenAbsolutePaths.add(resolvedAbs);
              results.push({
                name: d.name,
                relPath: nextRel,
                scope,
                diskId,
                isDir: false,
                sizeBytes: stat.size,
                mimeType: getMimeType(d.name),
                category: cat,
                modifiedAt: dates.modifiedAt,
                createdAt: dates.createdAt,
                takenAt: dates.takenAt,
                ...(owner ? { ownerUserId: owner.id, ownerDisplayName: owner.displayName } : {}),
                extension: extWithDot.toLowerCase().replace(/^\./, ''),
              });
            } catch {
              // ignore
            }
          }
        }
        if (results.length >= maxScannedItems) break;
      }
    }
  };

  scanRoot(ensureUserHomeDir(paths, user), 'personal');

  if (user.role === 'master_admin') {
    for (const other of allUsers) {
      if (other.id === user.id || other.disabled) continue;
      if (other.role !== 'standard') continue;
      try {
        const otherHome = resolveUserHomePath(paths, other);
        if (fs.existsSync(otherHome)) {
          scanRoot(otherHome, 'personal', undefined, {
            id: other.id,
            displayName: other.displayName || other.username,
          });
        }
      } catch {
        // ignore unmounted user disk homes
      }
    }
    for (const disk of detectMountedDisks(paths)) {
      scanRoot(disk.mountPoint, 'disk', disk.id);
    }
  }

  results.sort((a, b) => {
    const aMs = Date.parse(a.takenAt || a.createdAt || a.modifiedAt) || 0;
    const bMs = Date.parse(b.takenAt || b.createdAt || b.modifiedAt) || 0;
    if (bMs !== aMs) return bMs - aMs;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  return results.slice(0, maxReturnedItems);
}

export function movePathCrossDeviceSafe(src: string, dest: string): void {
  try {
    fs.renameSync(src, dest);
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    if (code === 'EXDEV') {
      fs.cpSync(src, dest, { recursive: true });
      fs.rmSync(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

export interface SmartSearchFileHit {
  name: string;
  relPath: string;
  parentRelPath: string;
  virtualPath: string;
  scope: FileScope;
  diskId?: string;
  diskLabel?: string;
  isDir: boolean;
  category: MediaCategory;
  sizeBytes: number;
  modifiedAt: string;
}

export function searchUserFiles(
  paths: MonolithPaths,
  user: SafeUser,
  rawQuery: string,
  limit = 40
): SmartSearchFileHit[] {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return [];
  const cap = Math.min(60, Math.max(1, limit));

  const hits: Array<{ hit: SmartSearchFileHit; rank: number }> = [];
  const seenAbs = new Set<string>();
  let visited = 0;
  const maxVisitedNodes = 4000;

  const scanRoot = (baseDir: string, scope: FileScope, virtualRoot: string, diskId?: string, diskLabel?: string) => {
    if (!fs.existsSync(baseDir)) return;
    const queue: Array<{ full: string; rel: string }> = [{ full: baseDir, rel: '' }];

    while (queue.length > 0 && visited < maxVisitedNodes) {
      const { full, rel } = queue.shift()!;
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(full, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const dirent of dirents) {
        if (visited >= maxVisitedNodes) break;
        if (dirent.name.startsWith('.') || dirent.isSymbolicLink()) continue;
        if (scope === 'disk' && rel === '' && DISK_ROOT_SYSTEM_NOISE.has(dirent.name)) continue;
        visited += 1;

        const nextFull = path.join(full, dirent.name);
        const resolvedAbs = path.resolve(nextFull);
        if (seenAbs.has(resolvedAbs)) continue;

        let st: fs.Stats;
        try {
          st = fs.statSync(nextFull);
        } catch {
          continue;
        }
        const isDir = st.isDirectory();
        if (!isDir && !st.isFile()) continue;
        seenAbs.add(resolvedAbs);

        const nextRel = rel ? `${rel}/${dirent.name}` : dirent.name;
        const virtualPath = `${virtualRoot}/${nextRel}`;
        const lowerName = dirent.name.toLowerCase();
        const lowerVirtual = virtualPath.toLowerCase();

        if (lowerName.includes(q) || lowerVirtual.includes(q)) {
          let rank = 3;
          if (lowerName === q) rank = 0;
          else if (lowerName.startsWith(q)) rank = 1;
          else if (lowerName.includes(q)) rank = 2;

          hits.push({
            rank,
            hit: {
              name: dirent.name,
              relPath: nextRel,
              parentRelPath: rel,
              virtualPath,
              scope,
              ...(diskId ? { diskId } : {}),
              ...(diskLabel ? { diskLabel } : {}),
              isDir,
              category: getMediaCategory(dirent.name, isDir),
              sizeBytes: isDir ? 0 : st.size,
              modifiedAt: st.mtime.toISOString(),
            },
          });
        }

        if (isDir) {
          queue.push({ full: nextFull, rel: nextRel });
        }
      }
    }
  };

  scanRoot(ensureUserHomeDir(paths, user), 'personal', '/home');

  if (user.role === 'master_admin') {
    for (const disk of detectMountedDisks(paths)) {
      const diskLabel = (disk.label || path.basename(disk.mountPoint) || 'Disk').replace(/\//g, '-');
      scanRoot(disk.mountPoint, 'disk', `/${diskLabel}`, disk.id, disk.label);
    }
  }

  hits.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.hit.isDir !== b.hit.isDir) return a.hit.isDir ? -1 : 1;
    if (a.hit.name.length !== b.hit.name.length) return a.hit.name.length - b.hit.name.length;
    return a.hit.name.localeCompare(b.hit.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  return hits.slice(0, cap).map((h) => h.hit);
}

export function getUniqueTargetPath(targetPath: string): string {
  if (!fs.existsSync(targetPath)) return targetPath;
  const dir = path.dirname(targetPath);
  const ext = path.extname(targetPath);
  const base = path.basename(targetPath, ext);
  let idx = 1;
  while (idx < 1000) {
    const candidate = path.join(dir, `${base} (${idx})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
    idx++;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}
