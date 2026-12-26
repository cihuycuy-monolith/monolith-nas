import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getPowerHelperStatus } from './systemPowerService.ts';
import type { UpdateApplyResult } from './updates/types.ts';

const execFileAsync = promisify(execFile);

const MARKER_LINE = '__MONOLITH_ARCHIVE_BELOW__';
const DEFAULT_UPDATE_HELPER_PATH = '/usr/local/sbin/monolith-update-helper';

const UPDATABLE_ROOT_FILES = [
  'VERSION',
  'index.html',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vite.config.ts',
  'metadata.json',
  'server.ts',
  'install.sh',
  '.env.example',
];

const UPDATABLE_DIRS = ['src', 'server', 'public', 'deploy', 'scripts', 'dist'];

export interface VerifiedUpdatePackage {
  version: string;
  entriesCount: number;
}

export function findUpdateSudoBinary(): string | null {
  const envOverride = process.env.MONOLITH_SUDO_PATH?.trim();
  if (envOverride) {
    if (!path.isAbsolute(envOverride)) {
      return null;
    }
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

export function assertSafeTarEntries(entries: string[]): void {
  if (entries.length === 0) {
    throw new Error('Update archive is empty.');
  }
  for (const rawEntry of entries) {
    const entry = rawEntry.replace(/^\.\//, '');
    if (!entry) continue;
    if (
      entry.startsWith('/') ||
      entry.includes('\0') ||
      entry.split('/').some((seg) => seg === '..')
    ) {
      throw new Error(`Unsafe archive entry rejected: ${rawEntry}`);
    }
  }
}

export function verifyNoEscapingSymlinks(rootDir: string, currentDir = rootDir): void {
  const realRoot = fs.realpathSync(rootDir);
  const items = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const item of items) {
    const full = path.join(currentDir, item.name);
    if (item.isSymbolicLink()) {
      const target = fs.realpathSync(full);
      if (target !== realRoot && !target.startsWith(realRoot + path.sep)) {
        throw new Error(`Unsafe symbolic link detected inside update package: ${item.name}`);
      }
    } else if (item.isDirectory()) {
      verifyNoEscapingSymlinks(rootDir, full);
    }
  }
}

export function readPackageVersion(extractDir: string): string {
  const configTs = path.join(extractDir, 'server', 'config.ts');
  if (fs.existsSync(configTs)) {
    const content = fs.readFileSync(configTs, 'utf8');
    const match = /MONOLITH_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(content);
    if (match?.[1]) return match[1];
  }
  const pkgJson = path.join(extractDir, 'package.json');
  if (fs.existsSync(pkgJson)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgJson, 'utf8')) as { version?: string };
      if (parsed.version && parsed.version !== '0.0.0') return parsed.version;
    } catch {
      // ignore
    }
  }
  return '1.0.0';
}

export function copyUpdateFilesToBackend(extractDir: string, resolvedBackend: string): void {
  for (const file of UPDATABLE_ROOT_FILES) {
    const srcFile = path.join(extractDir, file);
    if (fs.existsSync(srcFile)) {
      fs.copyFileSync(srcFile, path.join(resolvedBackend, file));
    }
  }

  for (const dir of UPDATABLE_DIRS) {
    const srcDir = path.join(extractDir, dir);
    if (fs.existsSync(srcDir)) {
      const destDir = path.join(resolvedBackend, dir);
      fs.rmSync(destDir, { recursive: true, force: true });
      fs.cpSync(srcDir, destDir, { recursive: true, force: true });
    }
  }

  for (const relScript of [
    'install.sh',
    path.join('deploy', 'monolith-storage-helper'),
    path.join('deploy', 'monolith-system-helper'),
    path.join('deploy', 'monolith-update-helper'),
    path.join('deploy', 'monolith-backup-helper'),
    path.join('deploy', 'monolith-network-helper'),
    path.join('deploy', 'monolith-docker-helper'),
    path.join('deploy', 'sync-storage-privileges.sh'),
    path.join('deploy', 'uninstall.sh'),
  ]) {
    const scriptFull = path.join(resolvedBackend, relScript);
    if (fs.existsSync(scriptFull)) {
      try {
        fs.chmodSync(scriptFull, 0o755);
      } catch {
        // ignore non-fatal chmod error
      }
    }
  }
}

export async function parseAndVerifyInstallerScript(
  scriptPath: string,
  extractDir: string
): Promise<VerifiedUpdatePackage> {
  const rawContent = fs.readFileSync(scriptPath, 'utf8');
  if (!rawContent.startsWith('#!/usr/bin/env bash') && !rawContent.startsWith('#!/bin/bash')) {
    throw new Error('Invalid installer format: missing bash header.');
  }

  const markerRegex = new RegExp(`^${MARKER_LINE}\\r?$`, 'm');
  const match = markerRegex.exec(rawContent);
  if (!match) {
    throw new Error('Invalid installer format: missing embedded MONOLITH archive marker.');
  }

  const b64Section = rawContent.slice(match.index + match[0].length).replace(/\s+/g, '');
  if (!b64Section || !/^[A-Za-z0-9+/=]+$/.test(b64Section)) {
    throw new Error('Invalid installer payload: corrupted Base64 archive.');
  }

  const archiveBuffer = Buffer.from(b64Section, 'base64');
  if (archiveBuffer.length < 32 || archiveBuffer[0] !== 0x1f || archiveBuffer[1] !== 0x8b) {
    throw new Error('Invalid installer payload: expected gzip archive.');
  }

  const tmpTarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-tar-'));
  const archivePath = path.join(tmpTarDir, 'update.tar.gz');

  try {
    fs.writeFileSync(archivePath, archiveBuffer);

    const { stdout: listing } = await execFileAsync('tar', ['-tzf', archivePath], {
      maxBuffer: 16 * 1024 * 1024,
    });
    const entries = listing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    assertSafeTarEntries(entries);

    fs.mkdirSync(extractDir, { recursive: true });
    await execFileAsync('tar', ['-xzf', archivePath, '--no-same-owner', '-C', extractDir], {
      maxBuffer: 16 * 1024 * 1024,
    });

    verifyNoEscapingSymlinks(extractDir);

    for (const required of ['package.json', 'server.ts', 'install.sh', 'src', 'server']) {
      if (!fs.existsSync(path.join(extractDir, required))) {
        throw new Error(`Incomplete installer package: missing '${required}'.`);
      }
    }

    return {
      version: readPackageVersion(extractDir),
      entriesCount: entries.length,
    };
  } finally {
    fs.rmSync(tmpTarDir, { recursive: true, force: true });
  }
}

export async function syncHostPrivilegesViaUpdateHelper(
  resolvedBackend: string,
  options: { syncHostPrivileges?: boolean; testRootfsDir?: string; syncSystemd?: boolean }
): Promise<{ synced: boolean; note?: string }> {
  const isProdOptInstall = resolvedBackend === '/opt/monolith-nas/backend';
  const testRootfs = options.testRootfsDir ? path.resolve(options.testRootfsDir) : '';
  if (!isProdOptInstall && !options.syncHostPrivileges && !testRootfs) {
    return { synced: false };
  }

  const stagedDeployDir = path.join(resolvedBackend, 'deploy');
  const stagedUpdateHelper = path.join(stagedDeployDir, 'monolith-update-helper');
  if (!fs.existsSync(stagedUpdateHelper)) {
    return { synced: false, note: 'Missing deploy/monolith-update-helper in update payload.' };
  }

  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const appDir = path.basename(resolvedBackend) === 'backend' ? path.resolve(resolvedBackend, '..') : resolvedBackend;

  if (testRootfs) {
    const uidOpt = isRoot ? { uid: 65534 } : {};
    const testEnv = {
      ...process.env,
      MONOLITH_UPDATE_DRY_RUN: '1',
      MONOLITH_TEST_ROOTFS: testRootfs,
      MONOLITH_APP_DIR: appDir,
      MONOLITH_STORAGE_ROOT: path.join(testRootfs, 'srv', 'monolith-storage'),
    };
    const sudoBin = findUpdateSudoBinary();
    const installedHelper = path.join(testRootfs, 'usr', 'local', 'sbin', 'monolith-update-helper');
    const helperToInvoke = fs.existsSync(installedHelper) ? installedHelper : stagedUpdateHelper;

    try {
      if (sudoBin && path.isAbsolute(sudoBin)) {
        await execFileAsync(sudoBin, ['-n', helperToInvoke, 'install-helpers', stagedDeployDir], {
          ...uidOpt,
          env: testEnv,
          timeout: 30_000,
        });
        if (options.syncSystemd !== false) {
          await execFileAsync(sudoBin, ['-n', helperToInvoke, 'update-systemd-unit'], {
            ...uidOpt,
            env: testEnv,
            timeout: 30_000,
          });
        }
      } else {
        await execFileAsync(helperToInvoke, ['install-helpers', stagedDeployDir], {
          ...uidOpt,
          env: testEnv,
          timeout: 30_000,
        });
        if (options.syncSystemd !== false) {
          await execFileAsync(helperToInvoke, ['update-systemd-unit'], {
            ...uidOpt,
            env: testEnv,
            timeout: 30_000,
          });
        }
      }
      return { synced: true };
    } catch (err: unknown) {
      return { synced: false, note: (err as Error).message };
    }
  }

  const updateHelperPath = process.env.MONOLITH_UPDATE_HELPER_PATH?.trim() || DEFAULT_UPDATE_HELPER_PATH;
  if (!path.isAbsolute(updateHelperPath) || !fs.existsSync(updateHelperPath)) {
    return {
      synced: false,
      note: `Host update helper (${updateHelperPath}) is missing; systemd ExecStartPre=+ will repair on restart.`,
    };
  }

  const sudoBin = findUpdateSudoBinary();
  if (!sudoBin || !path.isAbsolute(sudoBin)) {
    return {
      synced: false,
      note: 'Sudo binary (/usr/bin/sudo) is unavailable on this host. Direct helper execution is disabled.',
    };
  }

  try {
    await execFileAsync(sudoBin, ['-n', updateHelperPath, 'install-helpers', stagedDeployDir], {
      timeout: 30_000,
    });
    if (options.syncSystemd !== false) {
      await execFileAsync(sudoBin, ['-n', updateHelperPath, 'update-systemd-unit'], {
        timeout: 30_000,
      });
    }
    return { synced: true };
  } catch (err: unknown) {
    // If service restarts via systemd with ExecStartPre=+, helpers still reconcile cleanly
    try {
      const unitPath = '/etc/systemd/system/monolith-nas.service';
      if (fs.existsSync(unitPath) && fs.readFileSync(unitPath, 'utf8').includes('ExecStartPre=+')) {
        return {
          synced: true,
          note: 'System helpers will synchronize on service restart via systemd ExecStartPre=+.',
        };
      }
    } catch {
      // ignore
    }
    return { synced: false, note: (err as Error).message };
  }
}

export async function applyExtractedUpdate(
  extractDir: string,
  targetBackendDir: string,
  targetFrontendDir: string | null,
  options: { skipNpmBuild?: boolean; syncHostPrivileges?: boolean; testRootfsDir?: string } = {}
): Promise<UpdateApplyResult> {
  const resolvedBackend = path.resolve(targetBackendDir);
  copyUpdateFilesToBackend(extractDir, resolvedBackend);

  const privResult = await syncHostPrivilegesViaUpdateHelper(resolvedBackend, {
    syncHostPrivileges: options.syncHostPrivileges,
    testRootfsDir: options.testRootfsDir,
    syncSystemd: true,
  });
  const version = readPackageVersion(extractDir);

  try {
    const logDir =
      fs.existsSync(path.resolve(resolvedBackend, '..', 'logs'))
        ? path.resolve(resolvedBackend, '..', 'logs')
        : path.join(resolvedBackend, 'data', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(
      path.join(logDir, 'update.log'),
      `[${new Date().toISOString()}] Applied MONOLITH NAS v${version} to ${resolvedBackend}${privResult.synced ? ' (helpers synced)' : ''}\n`,
      'utf8'
    );
  } catch {
    // non-fatal
  }

  if (!options.skipNpmBuild) {
    await execFileAsync('npm', ['install', '--legacy-peer-deps', '--no-audit', '--no-fund'], {
      cwd: resolvedBackend,
      maxBuffer: 32 * 1024 * 1024,
    });
    await execFileAsync('npm', ['run', 'build'], {
      cwd: resolvedBackend,
      maxBuffer: 32 * 1024 * 1024,
    });

    const builtDist = path.join(resolvedBackend, 'dist');
    if (targetFrontendDir && fs.existsSync(builtDist)) {
      const resolvedFrontend = path.resolve(targetFrontendDir);
      fs.rmSync(resolvedFrontend, { recursive: true, force: true });
      fs.cpSync(builtDist, resolvedFrontend, { recursive: true, force: true });
    }
  }

  const powerStatus = options.testRootfsDir
    ? getPowerHelperStatus(
        path.join(options.testRootfsDir, 'usr', 'local', 'sbin', 'monolith-system-helper'),
        path.join(options.testRootfsDir, 'etc', 'sudoers.d', 'monolith-storage')
      )
    : getPowerHelperStatus();

  return {
    version,
    helperSynced: privResult.synced,
    powerHelperReady: powerStatus.systemPowerReady,
    ...(privResult.note ? { helperNote: privResult.note } : {}),
  };
}
