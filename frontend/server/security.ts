import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 64 };

export function hashPassword(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, SCRYPT_PARAMS.keylen, { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p }, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(
        `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString('hex')}$${derivedKey.toString('hex')}`
      );
    });
  });
}

export function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  return new Promise((resolve) => {
    const parts = storedHash.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') {
      return resolve(false);
    }
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'hex');
    const expected = Buffer.from(parts[5], 'hex');
    if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || salt.length === 0 || expected.length === 0) {
      return resolve(false);
    }
    crypto.scrypt(password, salt, expected.length, { N, r, p }, (err, derivedKey) => {
      if (err) return resolve(false);
      if (derivedKey.length !== expected.length) return resolve(false);
      resolve(crypto.timingSafeEqual(derivedKey, expected));
    });
  });
}

export function generateToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

export const SESSION_COOKIE_NAME = 'monolith_session';

export function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return false;
}

export function setSessionCookie(req: Request, res: Response, token: string, maxAgeSeconds: number): void {
  const https = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (https) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const https = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
  ];
  if (https) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function validateUsername(username: string): boolean {
  return /^[a-zA-Z0-9._-]{2,32}$/.test(username);
}

export function validatePasswordStrength(password: string): string | null {
  if (typeof password !== 'string' || password.length < 8) {
    return 'Password must be at least 8 characters long.';
  }
  if (password.length > 128) {
    return 'Password must be 128 characters or fewer.';
  }
  return null;
}

export function sanitizeFilename(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    throw new Error('Invalid file or folder name.');
  }
  if (/[/\\:\0]/.test(trimmed)) {
    throw new Error('Name cannot contain slashes, colons, or null bytes.');
  }
  return trimmed;
}

/**
 * Normalizes and validates a nested relative upload path (e.g. "Photos/2026/img.jpg").
 * Rejects path traversal, null bytes, colons, and blank segments.
 */
export function sanitizeRelativeUploadPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    throw new Error('Invalid upload path.');
  }
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const rawSegments = normalized.split('/').filter((s) => s.length > 0);
  if (rawSegments.length === 0) {
    throw new Error('Upload path cannot be empty.');
  }
  const cleanSegments = rawSegments.map((seg) => sanitizeFilename(seg));
  return cleanSegments.join('/');
}

/**
 * Resolves a relative path within baseDir and guarantees zero path traversal or symlink escape.
 */
export function resolveSafePath(baseDir: string, relativePath = ''): string {
  if (typeof relativePath !== 'string' || relativePath.includes('\0')) {
    throw new Error('Invalid path.');
  }
  const normalizedBase = path.resolve(baseDir);
  const cleanedRel = relativePath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');

  const segments = cleanedRel.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.includes('\0')) {
      throw new Error('Path traversal is not permitted.');
    }
  }

  const resolved = path.resolve(normalizedBase, ...segments);
  if (resolved !== normalizedBase && !resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('Resolved path escapes permitted storage root.');
  }

  if (fs.existsSync(normalizedBase)) {
    const realBase = fs.realpathSync(normalizedBase);
    let checkTarget = resolved;
    while (!fs.existsSync(checkTarget)) {
      const parent = path.dirname(checkTarget);
      if (parent === checkTarget) break;
      checkTarget = parent;
    }
    if (fs.existsSync(checkTarget)) {
      const realTarget = fs.realpathSync(checkTarget);
      if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) {
        throw new Error('Symlink escapes permitted storage root.');
      }
    }
  }

  return resolved;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const rateBuckets = new Map<string, RateBucket>();

export function checkRateLimit(key: string, maxAttempts: number, windowMs: number): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const existing = rateBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (existing.count >= maxAttempts) {
    return { allowed: false, retryAfterSec: Math.ceil((existing.resetAt - now) / 1000) };
  }
  existing.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

export function resetRateLimit(key: string): void {
  rateBuckets.delete(key);
}

export function parseHostAndPort(
  rawHeader: string | string[] | undefined,
  defaultPort: string
): { hostname: string; port: string } | null {
  const firstRaw = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof firstRaw !== 'string') return null;
  const candidate = firstRaw.split(',')[0].trim();
  if (!candidate || /[\s/\\@]/.test(candidate)) return null;

  try {
    const parsed = new URL(`http://${candidate}`);
    if (!parsed.hostname) return null;
    return {
      hostname: parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase(),
      port: parsed.port || defaultPort,
    };
  } catch {
    return null;
  }
}

export function verifyRequestOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsedOrigin = new URL(origin);
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
      return false;
    }

    const originDefaultPort = parsedOrigin.protocol === 'https:' ? '443' : '80';
    const originHostname = parsedOrigin.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const originPort = parsedOrigin.port || originDefaultPort;

    const rawProto = req.headers['x-forwarded-proto'];
    const forwardedProto =
      typeof rawProto === 'string' ? rawProto.split(',')[0].trim().toLowerCase() : '';
    if (forwardedProto && (forwardedProto === 'http' || forwardedProto === 'https')) {
      if (parsedOrigin.protocol !== `${forwardedProto}:`) {
        return false;
      }
    }

    const effectiveDefaultPort =
      forwardedProto === 'https'
        ? '443'
        : forwardedProto === 'http'
          ? '80'
          : originDefaultPort;

    const forwardedHost = parseHostAndPort(req.headers['x-forwarded-host'], effectiveDefaultPort);
    const directHost = parseHostAndPort(req.headers.host, effectiveDefaultPort);
    const targetHost = forwardedHost || directHost;
    if (!targetHost) return false;

    return targetHost.hostname === originHostname && targetHost.port === originPort;
  } catch {
    return false;
  }
}
