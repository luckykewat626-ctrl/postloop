import crypto from 'node:crypto';

const ROLES = new Set(['free', 'pro', 'agency_admin']);

/**
 * Password hashing helper.
 * Default: Node built-in scrypt (memory-hard KDF, zero external deps).
 * Production upgrade (once `@node-rs/argon2` is installed with permission):
 *   import { hash, verify } from '@node-rs/argon2';
 *   return hash(password, { memoryCost: 65536, timeCost: 3, parallelism: 1 });
 */
export function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 8) {
    throw new Error('Password must be at least 8 characters');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const [algo, salt, keyHex] = storedHash.split('$');
  if (algo !== 'scrypt' || !salt || !keyHex) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const derived = crypto.scryptSync(password, salt, expected.length, { N: 16384, r: 8, p: 1 });
  return expected.length === derived.length && crypto.timingSafeEqual(expected, derived);
}

/**
 * Stateless HMAC-SHA256 bearer token (replace with JWT/Supabase Auth if needed).
 */
export function signToken(payload, secret, ttlSec = 60 * 60 * 24, { iss = 'postloop-api', aud = 'postloop-web' } = {}) {
  const data = { ...payload, iss, aud, exp: Math.floor(Date.now() / 1000) + ttlSec };
  const body = Buffer.from(JSON.stringify(data)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyToken(token, secret, { iss = 'postloop-api', aud = 'postloop-web' } = {}) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    if (payload.iss !== iss || payload.aud !== aud) return null;
    return payload;
  } catch {
    return null;
  }
}

export function extractBearer(req) {
  const auth = req.headers.authorization || '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
}

export function hasRole(user, allowedRoles) {
  return Boolean(user && ROLES.has(user.role) && allowedRoles.includes(user.role));
}

export function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) && email.length <= 254;
}

export function isValidHttpUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Reject unexpected fields (prevents mass assignment & prototype pollution).
 */
export function pickAllowedFields(obj, allowedKeys) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    const err = new Error('Request body must be a JSON object');
    err.status = 400;
    throw err;
  }
  const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
  for (const key of Object.keys(obj)) {
    if (forbidden.has(key)) {
      const err = new Error('Forbidden property in payload');
      err.status = 400;
      throw err;
    }
    if (!allowedKeys.includes(key)) {
      const err = new Error(`Unexpected field: ${key}`);
      err.status = 400;
      throw err;
    }
  }
  const clean = {};
  for (const k of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) clean[k] = obj[k];
  }
  return clean;
}

/**
 * Per-account brute-force login lockout helper.
 */
export function createLoginLockout({ maxAttempts = 5, lockMs = 5 * 60_000 } = {}) {
  const attempts = new Map();
  return {
    isLocked(key) {
      const entry = attempts.get(key);
      if (!entry) return 0;
      if (entry.lockedUntil && Date.now() < entry.lockedUntil) {
        return Math.ceil((entry.lockedUntil - Date.now()) / 1000);
      }
      if (entry.lockedUntil && Date.now() >= entry.lockedUntil) {
        attempts.delete(key);
      }
      return 0;
    },
    recordFailure(key) {
      const entry = attempts.get(key) || { count: 0, lockedUntil: 0 };
      entry.count++;
      if (entry.count >= maxAttempts) {
        entry.lockedUntil = Date.now() + lockMs;
      }
      attempts.set(key, entry);
      return entry;
    },
    reset(key) {
      attempts.delete(key);
    }
  };
}

/**
 * Example parameterized SQL helper — NEVER interpolate user input directly into SQL strings.
 */
export function buildFindUserQuery(email) {
  return {
    text: 'SELECT id, email, role, password_hash FROM users WHERE email = $1 LIMIT 1',
    values: [String(email).trim().toLowerCase()]
  };
}
