import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isInstalledInstance, type MonolithPaths } from './config.ts';
import { assertHelperBinaryReady } from './systemPowerService.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_SYSTEM_HELPER_PATH = '/usr/local/sbin/monolith-system-helper';
const DEFAULT_SUDOERS_PATH = '/etc/sudoers.d/monolith-storage';
const DEFAULT_MAINTENANCE_STATUS_FILE = '/tmp/monolith-maintenance/status.json';

export type MaintenanceAction = 'reset' | 'uninstall';
export type MaintenanceRunStatus = 'idle' | 'running' | 'completed' | 'failed';

export interface SystemMaintenanceStatus {
  action: MaintenanceAction | null;
  status: MaintenanceRunStatus;
  progress: number;
  message: string;
  logs: string[];
  rebooting: boolean;
  error: string | null;
  updatedAt: string;
}

export interface MaintenanceRunner {
  launchResetSystem: () => Promise<void>;
  launchCleanUninstall: () => Promise<void>;
}

export function resolveMaintenanceStatusFilePath(): string {
  const override = process.env.MONOLITH_MAINTENANCE_STATUS_FILE?.trim();
  if (override) {
    return path.resolve(override);
  }
  return DEFAULT_MAINTENANCE_STATUS_FILE;
}

export function validateMaintenanceConfirmation(params: {
  action: MaintenanceAction;
  password: unknown;
  confirmText?: unknown;
}): { password: string } {
  const password = typeof params.password === 'string' ? params.password : '';
  if (!password) {
    const err = new Error('Master Administrator password is required.') as Error & { statusCode?: number };
    err.statusCode = 400;
    throw err;
  }
  if (/[\r\n\0]/.test(password)) {
    const err = new Error('Invalid characters in password.') as Error & { statusCode?: number };
    err.statusCode = 400;
    throw err;
  }
  if (params.action === 'uninstall') {
    const rawConfirm = typeof params.confirmText === 'string' ? params.confirmText.trim() : '';
    if (rawConfirm !== 'UNINSTALL') {
      const err = new Error('Please type UNINSTALL in uppercase to confirm Clean Uninstall.') as Error & {
        statusCode?: number;
      };
      err.statusCode = 400;
      throw err;
    }
  }
  return { password };
}

function createIdleStatus(): SystemMaintenanceStatus {
  return {
    action: null,
    status: 'idle',
    progress: 0,
    message: '',
    logs: [],
    rebooting: false,
    error: null,
    updatedAt: new Date().toISOString(),
  };
}

export function createDefaultMaintenanceRunner(): MaintenanceRunner {
  const getHelperPath = () => process.env.MONOLITH_SYSTEM_HELPER_PATH?.trim() || DEFAULT_SYSTEM_HELPER_PATH;
  const getSudoersPath = () => process.env.MONOLITH_SUDOERS_PATH?.trim() || DEFAULT_SUDOERS_PATH;

  return {
    launchResetSystem: async () => {
      const helperPath = getHelperPath();
      const sudoBin = assertHelperBinaryReady(helperPath, 'reset MONOLITH NAS', getSudoersPath());
      await execFileAsync(sudoBin, ['-n', helperPath, 'reset-system'], { timeout: 15_000 });
    },
    launchCleanUninstall: async () => {
      const helperPath = getHelperPath();
      const sudoBin = assertHelperBinaryReady(helperPath, 'clean uninstall MONOLITH NAS', getSudoersPath());
      await execFileAsync(sudoBin, ['-n', helperPath, 'clean-uninstall'], { timeout: 15_000 });
    },
  };
}

export class SystemMaintenanceService {
  private paths: MonolithPaths;
  private runner: MaintenanceRunner;
  private statusState: SystemMaintenanceStatus = createIdleStatus();
  private previewTimers: NodeJS.Timeout[] = [];

  constructor(paths: MonolithPaths, runner?: MaintenanceRunner) {
    this.paths = paths;
    this.runner = runner || createDefaultMaintenanceRunner();
  }

  private clearPreviewTimers(): void {
    for (const t of this.previewTimers) {
      clearTimeout(t);
    }
    this.previewTimers = [];
  }

  private writeLocalStatusFile(snapshot: SystemMaintenanceStatus): void {
    const target = resolveMaintenanceStatusFilePath();
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(snapshot), 'utf8');
      fs.renameSync(tmp, target);
    } catch {
      // Non-fatal in read-only or preview edge cases; in-memory state still serves polling requests.
    }
  }

  private updateMemoryAndStatus(next: SystemMaintenanceStatus, persistToFile: boolean): void {
    this.statusState = next;
    if (persistToFile) {
      this.writeLocalStatusFile(next);
    }
  }

  public getStatus(): SystemMaintenanceStatus {
    const statusFile = resolveMaintenanceStatusFilePath();
    const shouldReadHostStatus =
      this.statusState.status === 'running' ||
      this.statusState.status === 'completed' ||
      isInstalledInstance(this.paths) ||
      Boolean(process.env.MONOLITH_MAINTENANCE_STATUS_FILE?.trim());

    if (shouldReadHostStatus && fs.existsSync(statusFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(statusFile, 'utf8')) as Partial<SystemMaintenanceStatus>;
        if (parsed && (parsed.action === 'reset' || parsed.action === 'uninstall' || parsed.action === null)) {
          const normalized: SystemMaintenanceStatus = {
            action: parsed.action ?? this.statusState.action,
            status:
              parsed.status === 'running' || parsed.status === 'completed' || parsed.status === 'failed'
                ? parsed.status
                : this.statusState.status,
            progress: typeof parsed.progress === 'number' ? Math.max(0, Math.min(100, parsed.progress)) : this.statusState.progress,
            message: typeof parsed.message === 'string' ? parsed.message : this.statusState.message,
            logs: Array.isArray(parsed.logs) ? parsed.logs.map(String) : this.statusState.logs,
            rebooting: Boolean(parsed.rebooting),
            error: typeof parsed.error === 'string' ? parsed.error : null,
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
          };
          if (
            this.statusState.status === 'idle' ||
            normalized.progress >= this.statusState.progress ||
            normalized.status === 'completed' ||
            normalized.status === 'failed'
          ) {
            this.statusState = normalized;
          }
        }
      } catch {
        // Ignore partial read race cleanly
      }
    }

    return {
      ...this.statusState,
      logs: [...this.statusState.logs],
    };
  }

  public isRunning(): boolean {
    return this.getStatus().status === 'running';
  }

  private startPreviewSimulation(action: MaintenanceAction): void {
    this.clearPreviewTimers();
    const fast = process.env.MONOLITH_MAINTENANCE_FAST === '1';
    const stepDelay = fast ? 35 : 480;

    const steps: Array<{ progress: number; message: string; log: string; done?: boolean }> =
      action === 'reset'
        ? [
            {
              progress: 12,
              message: 'Verifying storage isolation...',
              log: '[RESET] Verifying storage isolation (/srv/monolith-storage & /mnt/monolith preserved)',
            },
            {
              progress: 34,
              message: 'Clearing active sessions & cached artifacts...',
              log: '[RESET] Clearing active authentication sessions and temporary update artifacts',
            },
            {
              progress: 58,
              message: 'Restoring default Nginx & LAN configuration...',
              log: '[RESET] Restoring default Nginx reverse proxy (port 80) and factory network defaults',
            },
            {
              progress: 82,
              message: 'Resetting SQLite database & Initial Setup state...',
              log: '[RESET] Clearing accounts & web settings database so next boot opens Initial Setup',
            },
            {
              progress: 100,
              message: 'Factory reset sequence completed (100%). Reboot required on Debian host.',
              log: '[RESET] Preview simulation complete — on Debian 13 host this triggers immediate systemctl reboot.',
              done: true,
            },
          ]
        : [
            {
              progress: 15,
              message: 'Verifying user storage partition preservation...',
              log: '[UNINSTALL] Locking user storage isolation: /srv/monolith-storage & /mnt/monolith untouched',
            },
            {
              progress: 35,
              message: 'Removing web reverse proxy configurations...',
              log: '[UNINSTALL] Removing Nginx & Caddy configurations and scheduling proxy service stop/disable',
            },
            {
              progress: 55,
              message: 'Removing privileged helpers and sudoers policy...',
              log: '[UNINSTALL] Removing /etc/sudoers.d/monolith-storage, /usr/local/sbin/monolith-*, and /opt/monolith',
            },
            {
              progress: 78,
              message: 'Removing systemd unit and disabling services...',
              log: '[UNINSTALL] Disabling & removing /etc/systemd/system/monolith-nas.service, nginx, and caddy',
            },
            {
              progress: 100,
              message: 'Clean Uninstall sequence completed (100%). Stopping services & rebooting host...',
              log: '[UNINSTALL] Preview simulation complete — on Debian 13 host detached systemd-run finishes /opt/monolith-nas removal and reboots.',
              done: true,
            },
          ];

    const collectedLogs: string[] = [
      action === 'reset'
        ? '[RESET] Master Administrator verified. Initializing MONOLITH NAS factory reset...'
        : '[UNINSTALL] Master Administrator verified. Scheduling detached Clean Uninstall via systemd-run...',
    ];

    this.updateMemoryAndStatus(
      {
        action,
        status: 'running',
        progress: 4,
        message: steps[0].message,
        logs: [...collectedLogs],
        rebooting: false,
        error: null,
        updatedAt: new Date().toISOString(),
      },
      true
    );

    steps.forEach((step, idx) => {
      const t = setTimeout(() => {
        collectedLogs.push(step.log);
        this.updateMemoryAndStatus(
          {
            action,
            status: step.done ? 'completed' : 'running',
            progress: step.progress,
            message: step.message,
            logs: [...collectedLogs],
            rebooting: Boolean(step.done),
            error: null,
            updatedAt: new Date().toISOString(),
          },
          true
        );
      }, stepDelay * (idx + 1));
      t.unref();
      this.previewTimers.push(t);
    });
  }

  public async startMaintenance(action: MaintenanceAction): Promise<SystemMaintenanceStatus> {
    if (this.isRunning()) {
      const err = new Error('A system maintenance operation is already in progress.') as Error & { statusCode?: number };
      err.statusCode = 409;
      throw err;
    }

    const initialLog =
      action === 'reset'
        ? '[RESET] Master Administrator verified. Launching factory reset worker...'
        : '[UNINSTALL] Master Administrator verified. Launching detached Clean Uninstall worker...';

    const installedOnHost =
      isInstalledInstance(this.paths) || process.env.MONOLITH_MAINTENANCE_FORCE_HELPER === '1';

    const initialStatus: SystemMaintenanceStatus = {
      action,
      status: 'running',
      progress: 3,
      message:
        action === 'reset'
          ? 'Initializing MONOLITH NAS factory reset...'
          : 'Initializing MONOLITH NAS Clean Uninstall...',
      logs: [initialLog],
      rebooting: false,
      error: null,
      updatedAt: new Date().toISOString(),
    };

    if (!installedOnHost) {
      this.startPreviewSimulation(action);
      return this.getStatus();
    }

    this.updateMemoryAndStatus(initialStatus, false);
    try {
      if (action === 'reset') {
        await this.runner.launchResetSystem();
      } else {
        await this.runner.launchCleanUninstall();
      }
      return this.getStatus();
    } catch (err: unknown) {
      const msg = (err as Error).message || 'Failed to start host system maintenance helper.';
      this.updateMemoryAndStatus(
        {
          action,
          status: 'failed',
          progress: 0,
          message: msg,
          logs: [...initialStatus.logs, `[ERROR] ${msg}`],
          rebooting: false,
          error: msg,
          updatedAt: new Date().toISOString(),
        },
        false
      );
      throw err;
    }
  }
}
