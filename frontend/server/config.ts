import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface MonolithPaths {
  storageRoot: string;
  usersDir: string;
  avatarsDir: string;
  trashDir: string;
  wallpapersDir: string;
  dbPath: string;
  logsDir: string;
}

function isDirectoryWritable(targetPath: string): boolean {
  try {
    fs.mkdirSync(targetPath, { recursive: true });
    fs.accessSync(targetPath, fs.constants.W_OK | fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveMonolithPaths(): MonolithPaths {
  const defaultProdStorage = '/srv/monolith-storage';
  const defaultDevStorage = path.resolve(process.cwd(), 'data', 'monolith-storage');

  let storageRoot = process.env.MONOLITH_STORAGE_ROOT?.trim() || '';
  if (!storageRoot) {
    if (fs.existsSync(defaultProdStorage) && isDirectoryWritable(defaultProdStorage)) {
      storageRoot = defaultProdStorage;
    } else {
      storageRoot = defaultDevStorage;
    }
  }

  const defaultProdDb = '/opt/monolith-nas/database/monolith.db';
  const defaultDevDb = path.resolve(process.cwd(), 'data', 'monolith.db');

  let dbPath = process.env.MONOLITH_DB_PATH?.trim() || '';
  if (!dbPath) {
    const prodDbDir = path.dirname(defaultProdDb);
    if (fs.existsSync(prodDbDir) && isDirectoryWritable(prodDbDir)) {
      dbPath = defaultProdDb;
    } else {
      dbPath = defaultDevDb;
    }
  }

  const usersDir = path.join(storageRoot, 'users');
  const avatarsDir = path.join(storageRoot, 'avatars');
  const trashDir = path.join(storageRoot, 'trash');
  const wallpapersDir = path.join(storageRoot, 'wallpapers');
  const logsDir = process.env.MONOLITH_LOGS_DIR?.trim() || path.resolve(process.cwd(), 'data', 'logs');

  for (const dir of [storageRoot, usersDir, avatarsDir, trashDir, wallpapersDir, path.dirname(dbPath), logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  return {
    storageRoot: path.resolve(storageRoot),
    usersDir: path.resolve(usersDir),
    avatarsDir: path.resolve(avatarsDir),
    trashDir: path.resolve(trashDir),
    wallpapersDir: path.resolve(wallpapersDir),
    dbPath: path.resolve(dbPath),
    logsDir: path.resolve(logsDir),
  };
}

export function isInstalledInstance(paths: MonolithPaths, env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.MONOLITH_INSTALLED?.trim().toLowerCase();
  if (flag === '1' || flag === 'true') {
    return true;
  }
  if (flag === '0' || flag === 'false') {
    return false;
  }
  if (
    paths.storageRoot === '/srv/monolith-storage' ||
    paths.dbPath.startsWith('/opt/monolith-nas/') ||
    (!paths.dbPath.startsWith(os.tmpdir()) && fs.existsSync('/etc/systemd/system/monolith-nas.service'))
  ) {
    return true;
  }
  return false;
}

export const MONOLITH_VERSION = '1.2.3';

/**
 * Increments a MONOLITH semantic version where the trailing patch digit rolls at 10
 * (e.g. 1.1.0 -> 1.1.1 ... 1.1.9 -> 1.2.0, and 1.9.9 -> 2.0.0).
 */
export function incrementMonolithVersion(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) {
    throw new Error(`Invalid MONOLITH version format: "${version}"`);
  }
  let major = Number(match[1]);
  let minor = Number(match[2]);
  let patch = Number(match[3]) + 1;
  if (patch >= 10) {
    patch = 0;
    minor += 1;
  }
  if (minor >= 10) {
    minor = 0;
    major += 1;
  }
  return `${major}.${minor}.${patch}`;
}

export function getInstallerFilename(version = MONOLITH_VERSION): string {
  return `Monolith v${version}.sh`;
}

export function getMonasPackageFilename(version = MONOLITH_VERSION): string {
  return `Monolith-v${version}.monas`;
}
