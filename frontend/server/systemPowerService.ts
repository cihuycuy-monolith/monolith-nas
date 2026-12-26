import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getInstallerFilename } from './config.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_SYSTEM_HELPER_PATH = '/usr/local/sbin/monolith-system-helper';
const DEFAULT_SUDOERS_PATH = '/etc/sudoers.d/monolith-storage';
const USERNAME_REGEX = /^[a-z_][a-z0-9_-]{0,31}$/;

export interface PowerActionRunner {
  executeReboot: () => Promise<void>;
  executeShutdown: (linuxUsername: string, linuxPassword: string) => Promise<void>;
}

export interface PowerHelperStatus {
  helperInstalled: boolean;
  helperSizeOk: boolean;
  helperExecutable: boolean;
  sudoConfigured: boolean;
  sudoAvailable: boolean;
  systemPowerReady: boolean;
  issue: string | null;
}

export function findAbsoluteSudoBinary(): string | null {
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

function probeSudoListPermission(
  sudoBin: string,
  helperPath: string
): { allowed: boolean; unrestricted: boolean; reason: string | null } {
  try {
    const stdout = execFileSync(sudoBin, ['-n', '-l', helperPath], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const cleanOut = String(stdout || '');
    if (/NOPASSWD:\s*ALL\b/.test(cleanOut)) {
      return {
        allowed: false,
        unrestricted: true,
        reason: 'Sudoers policy contains forbidden unrestricted NOPASSWD: ALL',
      };
    }
    if (!cleanOut.includes(helperPath) && !cleanOut.includes(DEFAULT_SYSTEM_HELPER_PATH)) {
      return {
        allowed: false,
        unrestricted: false,
        reason: `sudo -n -l did not confirm permission for ${helperPath}`,
      };
    }
    return { allowed: true, unrestricted: false, reason: null };
  } catch (err: unknown) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const detail = (e.stderr || e.stdout || e.message || '').trim();
    return {
      allowed: false,
      unrestricted: false,
      reason: detail || `sudo -n -l failed for ${helperPath}`,
    };
  }
}

export function getPowerHelperStatus(
  helperPath = process.env.MONOLITH_SYSTEM_HELPER_PATH?.trim() || DEFAULT_SYSTEM_HELPER_PATH,
  sudoersPath = process.env.MONOLITH_SUDOERS_PATH?.trim() || DEFAULT_SUDOERS_PATH
): PowerHelperStatus {
  const isAbsHelper = path.isAbsolute(helperPath);
  let helperInstalled = false;
  let helperSizeOk = false;

  if (isAbsHelper) {
    try {
      const stat = fs.statSync(helperPath);
      helperInstalled = true;
      helperSizeOk = stat.isFile() && stat.size > 0;
    } catch {
      helperInstalled = false;
      helperSizeOk = false;
    }
  }

  const sudoBin = findAbsoluteSudoBinary();
  const sudoAvailable = Boolean(sudoBin);

  let sudoersFileChecked = false;
  let sudoersPolicyValid = true;
  let unrestrictedSudoers = false;

  try {
    fs.accessSync(path.dirname(sudoersPath), fs.constants.R_OK | fs.constants.X_OK);
    if (fs.existsSync(sudoersPath)) {
      sudoersFileChecked = true;
      try {
        const sudoContent = fs.readFileSync(sudoersPath, 'utf8');
        unrestrictedSudoers = /NOPASSWD:\s*ALL\b/.test(sudoContent);
        sudoersPolicyValid =
          !unrestrictedSudoers &&
          (sudoContent.includes(helperPath) || sudoContent.includes(DEFAULT_SYSTEM_HELPER_PATH));
      } catch {
        // File exists (e.g. 0440 root:root) and cannot be read directly by unprivileged user; defer to sudo -n -l.
        sudoersFileChecked = false;
      }
    } else {
      sudoersFileChecked = true;
      sudoersPolicyValid = false;
    }
  } catch {
    // Parent directory (/etc/sudoers.d) is 0750 root:root on Debian; rely on sudo -n -l.
    sudoersFileChecked = false;
  }

  let sudoProbe: { allowed: boolean; unrestricted: boolean; reason: string | null } = {
    allowed: false,
    unrestricted: false,
    reason: sudoAvailable ? null : '/usr/bin/sudo is unavailable',
  };

  if (sudoBin && isAbsHelper && helperInstalled && helperSizeOk && (!sudoersFileChecked || sudoersPolicyValid)) {
    sudoProbe = probeSudoListPermission(sudoBin, helperPath);
    if (sudoProbe.unrestricted) {
      unrestrictedSudoers = true;
    }
  }

  const sudoConfigured =
    (!sudoersFileChecked || sudoersPolicyValid) && !unrestrictedSudoers && sudoProbe.allowed;
  const helperExecutable = isAbsHelper && helperInstalled && helperSizeOk && sudoAvailable && sudoConfigured;
  const systemPowerReady = helperInstalled && helperSizeOk && helperExecutable && sudoConfigured && sudoAvailable;

  let issue: string | null = null;
  if (!isAbsHelper) {
    issue = `Helper path must be absolute: ${helperPath}`;
  } else if (!helperInstalled) {
    issue = `${helperPath} is missing`;
  } else if (!helperSizeOk) {
    issue = `${helperPath} is empty or not a regular file`;
  } else if (!sudoAvailable) {
    issue = '/usr/bin/sudo is unavailable';
  } else if (unrestrictedSudoers) {
    issue = `${sudoersPath} contains forbidden unrestricted NOPASSWD: ALL`;
  } else if (sudoersFileChecked && !sudoersPolicyValid) {
    issue = `${sudoersPath} is missing monolith-system-helper entry`;
  } else if (!sudoConfigured) {
    issue = sudoProbe.reason || `sudo -n -l verification failed for ${helperPath}`;
  }

  return {
    helperInstalled,
    helperSizeOk,
    helperExecutable,
    sudoConfigured,
    sudoAvailable,
    systemPowerReady,
    issue,
  };
}

export function validateNonRootLinuxUsername(rawUsername: string): string {
  const clean = String(rawUsername || '').trim();
  if (!clean) {
    throw new Error('Linux host username is required.');
  }
  if (clean === 'root') {
    const err = new Error(
      'Root account is not allowed for host shutdown confirmation. Enter a standard non-root Linux account.'
    ) as Error & { statusCode?: number };
    err.statusCode = 403;
    throw err;
  }
  if (!USERNAME_REGEX.test(clean)) {
    throw new Error('Invalid Linux username format.');
  }
  return clean;
}

export function assertHelperBinaryReady(
  helperPath: string,
  actionLabel: string,
  sudoersPath = process.env.MONOLITH_SUDOERS_PATH?.trim() || DEFAULT_SUDOERS_PATH
): string {
  const installerFile = getInstallerFilename();
  if (!path.isAbsolute(helperPath)) {
    throw new Error(`Security violation: system helper path must be absolute (${helperPath}).`);
  }

  const status = getPowerHelperStatus(helperPath, sudoersPath);
  const sudoBin = findAbsoluteSudoBinary();

  if (!status.helperInstalled) {
    throw new Error(
      `Host system power helper is unavailable (${helperPath} missing). Reinstall or repair via sync-storage-privileges.sh or ${installerFile}.`
    );
  }
  if (!status.helperSizeOk) {
    throw new Error(
      `Host system power helper is incomplete (${helperPath} is empty). Re-run sync-storage-privileges.sh on the Debian host.`
    );
  }
  if (!status.sudoAvailable || !sudoBin || !path.isAbsolute(sudoBin)) {
    throw new Error(
      'Sudo binary (/usr/bin/sudo) is unavailable on this host. Direct non-sudo execution of system helper is forbidden.'
    );
  }
  if (!status.systemPowerReady || !status.sudoConfigured || !status.helperExecutable) {
    throw new Error(
      `Unable to authorize host system power helper (${helperPath}) via sudo -n -l to ${actionLabel}: ${status.issue || 'sudoers policy not synchronized'}. Re-run sync-storage-privileges.sh or ${installerFile}.`
    );
  }

  return sudoBin;
}

function formatHelperPowerError(rawMsg: string, fallback: string): Error {
  const clean = String(rawMsg || '').trim();
  const lower = clean.toLowerCase();
  if (
    lower.includes('a password is required') ||
    lower.includes('not allowed to execute') ||
    lower.includes('no tty present')
  ) {
    return new Error(
      `System power sudoers privilege is not synchronized on this host. Re-run ${getInstallerFilename()} or restart monolith-nas.service as root.`
    );
  }
  const err = new Error(clean || fallback) as Error & { statusCode?: number };
  if (lower.includes('incorrect password') || lower.includes('authentication failed')) {
    err.statusCode = 401;
  } else if (lower.includes('root account') || lower.includes('system/root account')) {
    err.statusCode = 403;
  }
  return err;
}

export function createDefaultPowerRunner(): PowerActionRunner {
  const getHelperPath = () => process.env.MONOLITH_SYSTEM_HELPER_PATH?.trim() || DEFAULT_SYSTEM_HELPER_PATH;
  const getSudoersPath = () => process.env.MONOLITH_SUDOERS_PATH?.trim() || DEFAULT_SUDOERS_PATH;

  return {
    executeReboot: async () => {
      const helperPath = getHelperPath();
      const sudoBin = assertHelperBinaryReady(helperPath, 'reboot host', getSudoersPath());
      try {
        await execFileAsync(sudoBin, ['-n', helperPath, 'reboot'], { timeout: 15_000 });
      } catch (err: unknown) {
        const e = err as { stderr?: string; stdout?: string; message?: string };
        throw formatHelperPowerError(e.stderr || e.stdout || e.message || '', 'Host reboot failed.');
      }
    },

    executeShutdown: async (linuxUsername: string, linuxPassword: string) => {
      const helperPath = getHelperPath();
      const sudoBin = assertHelperBinaryReady(helperPath, 'shut down host', getSudoersPath());

      await new Promise<void>((resolve, reject) => {
        const child = spawn(sudoBin, ['-n', helperPath, 'shutdown', linuxUsername], {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          reject(new Error('Host shutdown verification timed out.'));
        }, 15_000);

        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString();
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(new Error(err.message || 'Failed to invoke system power helper via sudo.'));
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0) {
            resolve();
          } else {
            const raw = (stderr || stdout || `Shutdown failed (exit ${code}).`).trim();
            reject(formatHelperPowerError(raw, `Shutdown failed (exit ${code}).`));
          }
        });

        // Pass password strictly over stdin — never in CLI args or env
        child.stdin.write(`${linuxPassword}\n`);
        child.stdin.end();
      });
    },
  };
}

export class SystemPowerService {
  private runner: PowerActionRunner;

  constructor(runner?: PowerActionRunner) {
    this.runner = runner || createDefaultPowerRunner();
  }

  public async rebootHost(): Promise<void> {
    await this.runner.executeReboot();
  }

  public async shutdownHost(rawUsername: string, rawPassword: string): Promise<{ username: string }> {
    const username = validateNonRootLinuxUsername(rawUsername);
    const password = typeof rawPassword === 'string' ? rawPassword : '';
    if (!password) {
      throw new Error('Linux host password is required.');
    }
    if (/[\r\n\0]/.test(password)) {
      throw new Error('Invalid characters in password.');
    }
    await this.runner.executeShutdown(username, password);
    return { username };
  }
}
