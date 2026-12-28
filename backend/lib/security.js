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
export function signToken(payload, secret, ttlSec = 60 * 60 * 24) {
  const data = { ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec };
  const body = Buffer.from(JSON.stringify(data)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyToken(token, secret) {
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

/**
 * Example parameterized SQL helper — NEVER interpolate user input directly into SQL strings.
 */
export function buildFindUserQuery(email) {
  return {
    text: 'SELECT id, email, role, password_hash FROM users WHERE email = $1 LIMIT 1',
    values: [String(email).trim().toLowerCase()]
  };
}
