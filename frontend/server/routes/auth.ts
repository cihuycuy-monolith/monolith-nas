import crypto from 'node:crypto';
import { Router } from 'express';
import { isInstalledInstance, MONOLITH_VERSION } from '../config.ts';
import { DEFAULT_USER_PREFERENCES, toSafeUser, type UserRecord } from '../db.ts';
import { ensureUserHomeDir } from '../fsService.ts';
import { createAuthMiddleware, getClientIp, type AppServices, type AuthedRequest } from '../middleware.ts';
import { PUBLIC_ERROR_MESSAGES, sanitizePublicError } from '../errorSanitizer.ts';
import {
  SESSION_COOKIE_NAME,
  checkRateLimit,
  clearSessionCookie,
  generateToken,
  hashPassword,
  parseCookies,
  resetRateLimit,
  setSessionCookie,
  sha256,
  validatePasswordStrength,
  validateUsername,
  verifyPassword,
  verifyRequestOrigin,
} from '../security.ts';

const SESSION_DURATION_SECONDS = 60 * 60 * 24 * 7; // 7 days

export function createAuthRouter(services: AppServices): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(services);

  router.get('/status', (req, res) => {
    services.db.pruneExpiredSessions();
    const setupRequired = services.db.isSetupRequired();
    const systemName = services.db.getSetting('systemName', 'MONOLITH');
    const language = services.db.getSetting('language', 'en-US');
    const installerDownloadAvailable = !isInstalledInstance(services.paths);
    const cookies = parseCookies(req.headers.cookie);
    const rawToken = cookies[SESSION_COOKIE_NAME];

    if (!rawToken || setupRequired) {
      res.json({
        setupRequired,
        authenticated: false,
        user: null,
        csrfToken: null,
        systemName,
        language,
        version: MONOLITH_VERSION,
        installerDownloadAvailable,
      });
      return;
    }

    const tokenHash = sha256(rawToken);
    const sessionRow = services.db.db
      .prepare('SELECT user_id, csrf_token, expires_at FROM sessions WHERE token_hash = ?')
      .get(tokenHash) as { user_id: string; csrf_token: string; expires_at: string } | undefined;

    if (!sessionRow || new Date(sessionRow.expires_at).getTime() <= Date.now()) {
      res.json({
        setupRequired: false,
        authenticated: false,
        user: null,
        csrfToken: null,
        systemName,
        language,
        version: MONOLITH_VERSION,
        installerDownloadAvailable,
      });
      return;
    }

    const userRow = services.db.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(sessionRow.user_id) as UserRecord | undefined;

    if (!userRow || userRow.disabled) {
      res.json({
        setupRequired: false,
        authenticated: false,
        user: null,
        csrfToken: null,
        systemName,
        language,
        version: MONOLITH_VERSION,
        installerDownloadAvailable,
      });
      return;
    }

    res.json({
      setupRequired: false,
      authenticated: true,
      user: toSafeUser(userRow),
      csrfToken: sessionRow.csrf_token,
      systemName,
      language,
      version: MONOLITH_VERSION,
      installerDownloadAvailable,
    });
  });

  router.post('/setup', async (req, res) => {
    if (!verifyRequestOrigin(req) || req.headers['x-requested-with'] !== 'MONOLITH') {
      res.status(403).json({ error: PUBLIC_ERROR_MESSAGES.invalidOrigin });
      return;
    }

    const ip = getClientIp(req);
    const rate = checkRateLimit(`setup:${ip}`, 10, 15 * 60 * 1000);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: PUBLIC_ERROR_MESSAGES.rateLimited });
      return;
    }

    if (!services.db.isSetupRequired()) {
      res.status(403).json({ error: 'Initial setup has already been completed.' });
      return;
    }

    const { username, displayName, password, confirmPassword, systemName } = req.body ?? {};
    if (typeof username !== 'string' || !validateUsername(username.trim())) {
      res.status(400).json({ error: 'Username must be 2–32 characters (letters, numbers, ., _, -).' });
      return;
    }
    const cleanUsername = username.trim();
    const passError = validatePasswordStrength(password);
    if (passError) {
      res.status(400).json({ error: passError });
      return;
    }
    if (password !== confirmPassword) {
      res.status(400).json({ error: 'Passwords do not match.' });
      return;
    }

    const passwordHash = await hashPassword(password);
    const userId = crypto.randomUUID();
    const now = new Date().toISOString();
    const cleanDisplay =
      typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 64) : cleanUsername;

    // Atomic check inside transaction so two concurrent setup requests cannot both succeed
    services.db.db.exec('BEGIN IMMEDIATE');
    try {
      if (!services.db.isSetupRequired()) {
        services.db.db.exec('ROLLBACK');
        res.status(403).json({ error: 'Initial setup has already been completed.' });
        return;
      }

      services.db.db
        .prepare(
          `INSERT INTO users (id, username, display_name, role, disabled, password_hash, quota_bytes, preferences_json, created_at, updated_at)
           VALUES (?, ?, ?, 'master_admin', 0, ?, 0, ?, ?, ?)`
        )
        .run(
          userId,
          cleanUsername,
          cleanDisplay,
          passwordHash,
          JSON.stringify(DEFAULT_USER_PREFERENCES),
          now,
          now
        );

      if (typeof systemName === 'string' && systemName.trim()) {
        services.db.setSetting('systemName', systemName.trim().slice(0, 48));
      }

      services.db.db.exec('COMMIT');
    } catch (err) {
      services.db.db.exec('ROLLBACK');
      const clean = sanitizePublicError(err, 'auth');
      res.status(clean.status).json({ error: clean.message });
      return;
    }

    ensureUserHomeDir(services.paths, cleanUsername);

    const rawToken = generateToken(32);
    const csrfToken = generateToken(24);
    const expiresAt = new Date(Date.now() + SESSION_DURATION_SECONDS * 1000).toISOString();
    services.db.db
      .prepare(
        'INSERT INTO sessions (token_hash, user_id, csrf_token, ip_address, user_agent, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        sha256(rawToken),
        userId,
        csrfToken,
        ip,
        String(req.headers['user-agent'] || '').slice(0, 240),
        expiresAt,
        now,
        now
      );

    services.db.logActivity({
      userId,
      username: cleanUsername,
      action: 'system.setup',
      target: cleanUsername,
      details: 'Master Administrator account initialized',
      ipAddress: ip,
    });

    setSessionCookie(req, res, rawToken, SESSION_DURATION_SECONDS);
    const userRow = services.db.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as unknown as UserRecord;
    res.status(201).json({
      user: toSafeUser(userRow),
      csrfToken,
      systemName: services.db.getSetting('systemName', 'MONOLITH'),
      language: services.db.getSetting('language', 'en-US'),
    });
  });

  router.post('/login', async (req, res) => {
    if (!verifyRequestOrigin(req) || req.headers['x-requested-with'] !== 'MONOLITH') {
      res.status(403).json({ error: PUBLIC_ERROR_MESSAGES.invalidOrigin });
      return;
    }

    if (services.db.isSetupRequired()) {
      res.status(400).json({ error: 'Initial setup must be completed first.' });
      return;
    }

    const ip = getClientIp(req);
    const rate = checkRateLimit(`login:${ip}`, 12, 15 * 60 * 1000);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: PUBLIC_ERROR_MESSAGES.rateLimited });
      return;
    }

    const { username, password } = req.body ?? {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
      res.status(400).json({ error: PUBLIC_ERROR_MESSAGES.invalidAdminPassword });
      return;
    }

    const userRow = services.db.db
      .prepare('SELECT * FROM users WHERE username = ?')
      .get(username.trim()) as UserRecord | undefined;

    if (!userRow) {
      // Constant-time mitigation: still run scrypt on dummy string
      await verifyPassword(password, 'scrypt$16384$8$1$0000000000000000$0000000000000000');
      res.status(401).json({ error: PUBLIC_ERROR_MESSAGES.invalidAdminPassword });
      return;
    }

    if (userRow.disabled) {
      res.status(403).json({ error: PUBLIC_ERROR_MESSAGES.accessDenied });
      return;
    }

    const valid = await verifyPassword(password, userRow.password_hash);
    if (!valid) {
      services.db.logActivity({
        userId: userRow.id,
        username: userRow.username,
        action: 'auth.failed',
        target: userRow.username,
        details: 'Incorrect password attempt',
        ipAddress: ip,
      });
      res.status(401).json({ error: PUBLIC_ERROR_MESSAGES.invalidAdminPassword });
      return;
    }

    resetRateLimit(`login:${ip}`);
    const safeUser = toSafeUser(userRow);
    try {
      ensureUserHomeDir(services.paths, safeUser);
    } catch {
      // Allow login even if assigned external disk is temporarily offline
    }

    const rawToken = generateToken(32);
    const csrfToken = generateToken(24);
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + SESSION_DURATION_SECONDS * 1000).toISOString();

    services.db.db
      .prepare(
        'INSERT INTO sessions (token_hash, user_id, csrf_token, ip_address, user_agent, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        sha256(rawToken),
        userRow.id,
        csrfToken,
        ip,
        String(req.headers['user-agent'] || '').slice(0, 240),
        expiresAt,
        now,
        now
      );

    services.db.logActivity({
      userId: userRow.id,
      username: userRow.username,
      action: 'auth.login',
      target: userRow.username,
      details: 'Signed in to Monolith OS',
      ipAddress: ip,
    });

    setSessionCookie(req, res, rawToken, SESSION_DURATION_SECONDS);
    res.json({
      user: safeUser,
      csrfToken,
      systemName: services.db.getSetting('systemName', 'MONOLITH'),
      language: services.db.getSetting('language', 'en-US'),
    });
  });

  router.post('/logout', requireAuth, (req: AuthedRequest, res) => {
    const auth = req.auth!;
    services.db.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(auth.tokenHash);
    services.db.logActivity({
      userId: auth.user.id,
      username: auth.user.username,
      action: 'auth.logout',
      target: auth.user.username,
      details: 'Signed out',
      ipAddress: getClientIp(req),
    });
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  router.post('/change-password', requireAuth, async (req: AuthedRequest, res) => {
    const auth = req.auth!;
    const { currentPassword, newPassword, confirmPassword } = req.body ?? {};
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
      res.status(400).json({ error: 'Current and new passwords are required.' });
      return;
    }
    if (newPassword !== confirmPassword) {
      res.status(400).json({ error: 'New passwords do not match.' });
      return;
    }
    const err = validatePasswordStrength(newPassword);
    if (err) {
      res.status(400).json({ error: err });
      return;
    }

    const userRow = services.db.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(auth.user.id) as UserRecord | undefined;
    if (!userRow || !(await verifyPassword(currentPassword, userRow.password_hash))) {
      res.status(401).json({ error: PUBLIC_ERROR_MESSAGES.invalidAdminPassword });
      return;
    }

    const newHash = await hashPassword(newPassword);
    services.db.db
      .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(newHash, new Date().toISOString(), auth.user.id);

    services.db.logActivity({
      userId: auth.user.id,
      username: auth.user.username,
      action: 'auth.password_change',
      target: auth.user.username,
      details: 'Account password updated',
      ipAddress: getClientIp(req),
    });

    res.json({ ok: true });
  });

  return router;
}
