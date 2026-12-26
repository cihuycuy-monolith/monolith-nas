import type { NextFunction, Request, Response } from 'express';
import type { MonolithPaths } from './config.ts';
import type { MonolithDB, SafeUser, UserRecord } from './db.ts';
import { toSafeUser } from './db.ts';
import type { BackupService } from './backupService.ts';
import type { AppCenterService } from './appCenterService.ts';
import type { StorageManagerService } from './storageManagerService.ts';
import type { SystemMaintenanceService } from './systemMaintenanceService.ts';
import type { SystemPowerService } from './systemPowerService.ts';
import {
  SESSION_COOKIE_NAME,
  clearSessionCookie,
  parseCookies,
  sha256,
  verifyRequestOrigin,
} from './security.ts';

export interface AuthenticatedContext {
  user: SafeUser;
  csrfToken: string;
  tokenHash: string;
}

export interface AuthedRequest extends Request {
  auth?: AuthenticatedContext;
}

export interface AppServices {
  db: MonolithDB;
  paths: MonolithPaths;
  storageManager?: StorageManagerService;
  powerService?: SystemPowerService;
  maintenanceService?: SystemMaintenanceService;
  backupService?: BackupService;
  appCenterService?: AppCenterService;
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

export function createAuthMiddleware(services: AppServices) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    const cookies = parseCookies(req.headers.cookie);
    const rawToken = cookies[SESSION_COOKIE_NAME];
    if (!rawToken) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const tokenHash = sha256(rawToken);
    const sessionRow = services.db.db
      .prepare('SELECT token_hash, user_id, csrf_token, expires_at FROM sessions WHERE token_hash = ?')
      .get(tokenHash) as
      | { token_hash: string; user_id: string; csrf_token: string; expires_at: string }
      | undefined;

    if (!sessionRow) {
      clearSessionCookie(req, res);
      res.status(401).json({ error: 'Invalid or expired session.' });
      return;
    }

    if (new Date(sessionRow.expires_at).getTime() <= Date.now()) {
      services.db.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      clearSessionCookie(req, res);
      res.status(401).json({ error: 'Session expired.' });
      return;
    }

    const userRow = services.db.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(sessionRow.user_id) as UserRecord | undefined;

    if (!userRow || userRow.disabled) {
      services.db.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      clearSessionCookie(req, res);
      res.status(401).json({ error: 'Account unavailable.' });
      return;
    }

    // Update last_seen_at
    services.db.db
      .prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?')
      .run(new Date().toISOString(), tokenHash);

    // CSRF and Origin verification on state-changing routes
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      if (!verifyRequestOrigin(req)) {
        res.status(403).json({ error: 'Origin verification failed.' });
        return;
      }
      const csrfHeader = req.headers['x-csrf-token'];
      if (typeof csrfHeader !== 'string' || csrfHeader !== sessionRow.csrf_token) {
        res.status(403).json({ error: 'Invalid CSRF token.' });
        return;
      }
    }

    req.auth = {
      user: toSafeUser(userRow),
      csrfToken: sessionRow.csrf_token,
      tokenHash,
    };
    next();
  };
}

export function requireMasterAdmin(req: AuthedRequest, res: Response, next: NextFunction): void {
  if (!req.auth || req.auth.user.role !== 'master_admin') {
    res.status(403).json({ error: 'Administrator privileges required.' });
    return;
  }
  next();
}
