import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import type http from 'node:http';
import path from 'node:path';
import { isInstalledInstance, type MonolithPaths } from './config.ts';

export const DEFAULT_UNIX_SOCKET_PATH = '/run/monolith/monolith.sock';

export type ServerListenTarget =
  | { mode: 'unix'; socketPath: string }
  | { mode: 'tcp'; host: string; port: number };

export function resolveServerListenTarget(
  paths: MonolithPaths,
  env: NodeJS.ProcessEnv = process.env
): ServerListenTarget {
  const explicitSocket = env.MONOLITH_SOCKET_PATH?.trim();
  if (explicitSocket) {
    return {
      mode: 'unix',
      socketPath: path.resolve(explicitSocket),
    };
  }

  if (isInstalledInstance(paths, env)) {
    return {
      mode: 'unix',
      socketPath: DEFAULT_UNIX_SOCKET_PATH,
    };
  }

  // Preview / container iframe mode (non-Debian host): keep TCP listener for preview access.
  const rawPort = Number(env.PORT);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 3000;
  return {
    mode: 'tcp',
    host: '0.0.0.0',
    port,
  };
}

export function prepareUnixSocketDirectory(socketPath: string): void {
  const dir = path.dirname(socketPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  try {
    fs.chmodSync(dir, 0o755);
  } catch {
    // non-fatal if directory owned by root (e.g. systemd RuntimeDirectory)
  }

  // Remove stale socket file left after an unexpected crash/reboot
  if (fs.existsSync(socketPath)) {
    const stat = fs.lstatSync(socketPath);
    if (!stat.isSocket() && stat.isDirectory()) {
      throw new Error(`Invalid socket path: ${socketPath} is a directory.`);
    }
    fs.rmSync(socketPath, { force: true });
  }
}

export function resolveUnixSocketGroupId(groupName = process.env.MONOLITH_SOCKET_GROUP?.trim() || 'www-data'): number | null {
  if (!groupName || !/^[a-z_][a-z0-9_-]{0,31}$/.test(groupName)) {
    return null;
  }
  try {
    const output = execFileSync('getent', ['group', groupName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    const parts = output.split(':');
    const gid = Number(parts[2]);
    return Number.isInteger(gid) && gid >= 0 ? gid : null;
  } catch {
    return null;
  }
}

export function applyUnixSocketPermissions(socketPath: string): void {
  if (!fs.existsSync(socketPath)) return;
  const targetGid = resolveUnixSocketGroupId();
  if (targetGid !== null) {
    try {
      fs.chownSync(socketPath, -1, targetGid);
      fs.chmodSync(socketPath, 0o660);
      return;
    } catch {
      // Fallback below if running without permission to chgrp to www-data
    }
  }
  try {
    fs.chmodSync(socketPath, 0o660);
  } catch {
    // ignore
  }
}

export function bindHttpServer(
  httpServer: http.Server,
  target: ServerListenTarget,
  onReady?: () => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      httpServer.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      httpServer.off('error', onError);
      if (target.mode === 'unix') {
        applyUnixSocketPermissions(target.socketPath);
      }
      onReady?.();
      resolve();
    };

    httpServer.once('error', onError);
    httpServer.once('listening', onListening);

    if (target.mode === 'unix') {
      prepareUnixSocketDirectory(target.socketPath);
      httpServer.listen(target.socketPath);
    } else {
      httpServer.listen(target.port, target.host);
    }
  });
}

export function cleanupUnixSocket(target: ServerListenTarget): void {
  if (target.mode !== 'unix') return;
  try {
    if (fs.existsSync(target.socketPath)) {
      fs.rmSync(target.socketPath, { force: true });
    }
  } catch {
    // non-fatal
  }
}
