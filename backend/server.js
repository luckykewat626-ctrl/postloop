import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hashPassword, verifyPassword, signToken, verifyToken, extractBearer,
  hasRole, isValidEmail, isValidHttpUrl, pickAllowedFields, createLoginLockout
} from './lib/security.js';
import { createCache, createRateLimiter, createCircuitBreaker, createIdempotencyStore } from './lib/resilience.js';
import { createJobQueue } from './lib/queue.js';
import { rewriteWithLLM, fetchYouTubeCaptions } from './lib/ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ALLOWED_VOICES = new Set(['creator', 'founder', 'hinglish', 'teacher']);
const ALLOWED_PLANS = new Set(['pro', 'retainer']);
const DEFAULT_ORIGINS = [
  'https://luckykewat626-ctrl.github.io',
  'http://127.0.0.1:8787',
  'http://localhost:8787',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
];

function loadConfig(overrides = {}) {
  const isProd = process.env.NODE_ENV === 'production';
  const sessionSecret = overrides.sessionSecret ?? process.env.SESSION_SECRET ?? (isProd ? '' : crypto.randomBytes(32).toString('hex'));
  const port = Number(overrides.port ?? process.env.PORT ?? 8787);
  const rateLimitMax = Number(overrides.rateLimitMax ?? process.env.RATE_LIMIT_MAX ?? 30);
  const allowedOrigins = overrides.allowedOrigins
    ?? (process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_ORIGINS);

  // #25 Startup env validation (fail fast on malformed/missing critical config)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${port}`);
  }
  if (!Number.isFinite(rateLimitMax) || rateLimitMax < 1) {
    throw new Error(`Invalid RATE_LIMIT_MAX: ${rateLimitMax}`);
  }
  if (isProd && (!sessionSecret || sessionSecret.length < 32)) {
    throw new Error('SESSION_SECRET (32+ chars) is required in production');
  }

  return {
    port,
    host: overrides.host ?? process.env.HOST ?? '127.0.0.1',
    sessionSecret,
    allowedOrigins,
    rateLimitMax,
    rateLimitWindowMs: Number(overrides.rateLimitWindowMs ?? process.env.RATE_LIMIT_WINDOW_MS ?? 60_000),
    cacheTtlMs: Number(overrides.cacheTtlMs ?? process.env.CACHE_TTL_MS ?? 300_000),
    timeoutMs: Number(overrides.timeoutMs ?? process.env.API_TIMEOUT_MS ?? 8_000),
    redisUrl: overrides.redisUrl ?? process.env.REDIS_REST_URL ?? '',
    redisToken: overrides.redisToken ?? process.env.REDIS_REST_TOKEN ?? '',
    backupFile: overrides.backupFile ?? path.join(__dirname, 'data', 'backup.json'),
    waitlistFile: overrides.waitlistFile ?? path.join(__dirname, 'data', 'waitlist.json'),
    quietLogs: Boolean(overrides.quietLogs)
  };
}

function logEvent(quiet, level, payload) {
  if (quiet) return;
  // #23 Structured JSON log — never include passwords, tokens, API keys, or raw transcript PII
  console[level === 'error' ? 'error' : 'log'](JSON.stringify({ ts: new Date().toISOString(), level, ...payload }));
}

function corsHeaders(req, allowedOrigins) {
  const origin = req.headers.origin;
  if (!origin) return {};
  if (!allowedOrigins.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  };
}

function sendJson(req, res, allowedOrigins, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    ...corsHeaders(req, allowedOrigins),
    ...extraHeaders
  });
  res.end(body);
}

async function readBody(req, maxBytes = 200_000) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const err = new Error('Payload too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new Error('Request body must be a JSON object');
      err.status = 400;
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err.status) throw err;
    const e = new Error('Invalid JSON body');
    e.status = 400;
    throw e;
  }
}

export function repurposeTranscript({ transcript = '', topic = '', voice = 'creator' }) {
  const cleaned = String(transcript)
    .replace(/WEBVTT/gi, '')
    .replace(/\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{3}.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  const sentences = (cleaned.match(/[^.!?]+[.!?]*/g) || []).map((s) => s.trim()).filter((s) => s.length >= 18);
  const lead = sentences[0] || cleaned.slice(0, 140);
  const label = String(topic).trim().slice(0, 80) || 'your topic';
  return {
    voice,
    topic: label,
    sentenceCount: sentences.length,
    assets: [
      { id: 1, type: 'hooks', content: `1. Stop making this ${label} mistake: ${lead}` },
      { id: 2, type: 'x_thread', content: `1/ ${lead}\n2/ ${(sentences[1] || lead)}` },
      { id: 3, type: 'linkedin', content: `${label}: here is what works.\n\n→ ${sentences.slice(0, 3).join('\n→ ')}` },
      { id: 4, type: 'newsletter', content: `Subject: Quick note on ${label}\n\n${sentences.slice(0, 2).join(' ')}` }
    ]
  };
}

export function createApp(overrides = {}) {
  const cfg = loadConfig(overrides);
  const users = new Map();
  const cache = createCache({ defaultTtlMs: cfg.cacheTtlMs, redisUrl: cfg.redisUrl, redisToken: cfg.redisToken, timeoutMs: 3000 });
  const limiter = createRateLimiter({ max: cfg.rateLimitMax, windowMs: cfg.rateLimitWindowMs });
  const authLimiter = createRateLimiter({ max: Math.min(10, cfg.rateLimitMax), windowMs: cfg.rateLimitWindowMs });
  const lockout = createLoginLockout({ maxAttempts: overrides.lockoutMax ?? 5, lockMs: overrides.lockoutMs ?? 5 * 60_000 });
  const breaker = createCircuitBreaker({ name: 'llm_provider', failureThreshold: 3, cooldownMs: 15_000 });
  const idempotency = createIdempotencyStore(300_000);
  const queue = createJobQueue({ concurrency: 2, maxRetries: 1, backupFile: cfg.backupFile });
  queue.restoreBackup();

  const upstreamHandler = overrides.upstreamHandler ?? (async (payload) => {
    const llm = await rewriteWithLLM(payload).catch(() => null);
    return llm || repurposeTranscript(payload);
  });

  function saveWaitlistEntry(entry) {
    try {
      fs.mkdirSync(path.dirname(cfg.waitlistFile), { recursive: true });
      const current = fs.existsSync(cfg.waitlistFile) ? JSON.parse(fs.readFileSync(cfg.waitlistFile, 'utf8')) : [];
      current.push(entry);
      const tmp = `${cfg.waitlistFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(current, null, 2), 'utf8');
      fs.renameSync(tmp, cfg.waitlistFile);
    } catch (err) {
      logEvent(cfg.quietLogs, 'error', { event: 'waitlist_save_failed', err: err.message });
    }
  }

  const server = http.createServer(async (req, res) => {
    const requestId = `req_${crypto.randomBytes(5).toString('hex')}`;
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const method = req.method || 'GET';
    const respond = (status, data, extra = {}) => sendJson(req, res, cfg.allowedOrigins, status, data, { 'X-Request-Id': requestId, ...extra });

    if (method === 'OPTIONS') {
      const origin = req.headers.origin;
      if (origin && !cfg.allowedOrigins.includes(origin)) return respond(403, { error: 'Origin not allowed' });
      return respond(204, {});
    }

    if (method === 'GET' && url.pathname === '/health') {
      return respond(200, {
        ok: true,
        uptimeSec: Math.round(process.uptime()),
        cache: cache.stats(),
        breaker: breaker.status(),
        queue: queue.stats(),
        secretsExposed: false
      });
    }

    // Rate limiting (stricter on auth endpoints)
    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').toString().split(',')[0].trim();
    const isAuthRoute = url.pathname.startsWith('/api/auth/');
    const limit = isAuthRoute ? authLimiter(clientIp) : limiter(clientIp);
    if (!limit.allowed) {
      return respond(429, { error: 'Too many requests' }, { 'Retry-After': String(limit.retryAfterSec) });
    }

    try {
      // Auth: Register (strict allowlist prevents mass assignment of role)
      if (method === 'POST' && url.pathname === '/api/auth/register') {
        const raw = await readBody(req);
        const body = pickAllowedFields(raw, ['email', 'password']);
        if (!isValidEmail(body.email)) return respond(400, { error: 'Valid email required' });
        if (typeof body.password !== 'string' || body.password.length < 8 || body.password.length > 128) {
          return respond(400, { error: 'Password must be 8–128 characters' });
        }
        const normEmail = body.email.trim().toLowerCase();
        if (users.has(normEmail)) return respond(409, { error: 'Email already exists' });
        const user = { id: `usr_${crypto.randomBytes(6).toString('hex')}`, email: normEmail, role: 'free', passwordHash: hashPassword(body.password) };
        users.set(normEmail, user);
        const token = signToken({ sub: user.id, email: user.email, role: user.role }, cfg.sessionSecret);
        return respond(201, { user: { id: user.id, email: user.email, role: user.role }, token }, { 'Cache-Control': 'no-store' });
      }

      // Auth: Login (brute-force lockout + timing-safe verify)
      if (method === 'POST' && url.pathname === '/api/auth/login') {
        const raw = await readBody(req);
        const body = pickAllowedFields(raw, ['email', 'password']);
        if (!isValidEmail(body.email) || typeof body.password !== 'string') {
          return respond(400, { error: 'Valid email and password required' });
        }
        const normEmail = body.email.trim().toLowerCase();
        const lockSec = lockout.isLocked(normEmail);
        if (lockSec > 0) {
          return respond(429, { error: 'Account temporarily locked due to failed attempts' }, { 'Retry-After': String(lockSec) });
        }
        const user = users.get(normEmail);
        if (!user || !verifyPassword(body.password, user.passwordHash)) {
          lockout.recordFailure(normEmail);
          return respond(401, { error: 'Invalid credentials' }, { 'Cache-Control': 'no-store' });
        }
        lockout.reset(normEmail);
        const token = signToken({ sub: user.id, email: user.email, role: user.role }, cfg.sessionSecret);
        return respond(200, { user: { id: user.id, email: user.email, role: user.role }, token }, { 'Cache-Control': 'no-store' });
      }

      // Waitlist lead capture (strict schema validation)
      if (method === 'POST' && url.pathname === '/api/waitlist') {
        const raw = await readBody(req);
        const body = pickAllowedFields(raw, ['email', 'plan', 'note']);
        if (!isValidEmail(body.email)) return respond(400, { error: 'Valid email required' });
        const plan = body.plan ? String(body.plan) : 'pro';
        if (!ALLOWED_PLANS.has(plan)) return respond(400, { error: 'Invalid plan' });
        const entry = {
          id: `lead_${crypto.randomBytes(5).toString('hex')}`,
          email: body.email.trim().toLowerCase(),
          plan,
          note: String(body.note || '').replace(/[\u0000-\u001F]/g, '').slice(0, 200),
          createdAt: new Date().toISOString()
        };
        saveWaitlistEntry(entry);
        return respond(201, { saved: true, lead: { id: entry.id, plan: entry.plan } });
      }

      // Best-effort YouTube Captions Fetch
      if (method === 'POST' && url.pathname === '/api/youtube-transcript') {
        const body = pickAllowedFields(await readBody(req), ['url']);
        if (!isValidHttpUrl(body.url)) return respond(400, { error: 'Valid HTTP(S) URL required' });
        try {
          const data = await fetchYouTubeCaptions(body.url, cfg.timeoutMs);
          return respond(200, data);
        } catch (err) {
          return respond(422, { error: err.message || 'Could not fetch captions' });
        }
      }

      // Cached Repurpose Endpoint
      if (method === 'POST' && url.pathname === '/api/repurpose') {
        const body = pickAllowedFields(await readBody(req), ['transcript', 'topic', 'voice']);
        const transcript = String(body.transcript || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
        if (transcript.trim().length < 25 || transcript.length > 50_000) {
          return respond(400, { error: 'Transcript must be 25–50,000 characters' });
        }
        const voice = body.voice ? String(body.voice) : 'creator';
        if (!ALLOWED_VOICES.has(voice)) return respond(400, { error: 'Invalid voice option' });
        const topic = String(body.topic || '').slice(0, 100);
        const key = crypto.createHash('sha256').update(`${voice}|${topic}|${transcript}`).digest('hex').slice(0, 20);
        const cached = await cache.get(key);
        if (cached) return respond(200, { cached: true, ...cached });
        const result = await breaker.exec(() => upstreamHandler({ transcript, topic, voice }));
        await cache.set(key, result);
        return respond(200, { cached: false, ...result });
      }

      // Authenticated routes
      const user = verifyToken(extractBearer(req), cfg.sessionSecret);

      if (method === 'POST' && url.pathname === '/api/jobs') {
        if (!user) return respond(401, { error: 'Authentication required' });
        const idemKey = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']).slice(0, 128) : null;
        if (idemKey) {
          const prev = idempotency.get(`${user.sub}:${idemKey}`);
          if (prev) return respond(200, { idempotentReplay: true, job: prev });
        }
        const body = pickAllowedFields(await readBody(req), ['transcript', 'topic', 'voice']);
        const transcript = String(body.transcript || '');
        if (transcript.trim().length < 25 || transcript.length > 50_000) {
          return respond(400, { error: 'Transcript must be 25–50,000 characters' });
        }
        const voice = body.voice ? String(body.voice) : 'creator';
        if (!ALLOWED_VOICES.has(voice)) return respond(400, { error: 'Invalid voice option' });
        const job = queue.enqueue({
          ownerId: user.sub,
          type: 'repurpose_pack',
          payload: { transcript, topic: String(body.topic || '').slice(0, 100), voice },
          handler: (payload) => breaker.exec(() => upstreamHandler(payload))
        });
        if (idemKey) idempotency.set(`${user.sub}:${idemKey}`, job);
        return respond(202, { idempotentReplay: false, job: { id: job.id, status: job.status } });
      }

      if (method === 'GET' && url.pathname.startsWith('/api/jobs/')) {
        if (!user) return respond(401, { error: 'Authentication required' });
        const id = url.pathname.split('/').pop();
        const job = queue.get(id);
        if (!job) return respond(404, { error: 'Job not found' });
        if (job.ownerId !== user.sub && !hasRole(user, ['agency_admin'])) {
          return respond(403, { error: 'Forbidden' });
        }
        return respond(200, { job }, { 'Cache-Control': 'no-store' });
      }

      if (method === 'GET' && url.pathname === '/api/admin/metrics') {
        if (!user) return respond(401, { error: 'Authentication required' });
        if (!hasRole(user, ['agency_admin'])) return respond(403, { error: 'Admin role required' });
        return respond(200, { users: users.size, cache: cache.stats(), queue: queue.stats(), breaker: breaker.status() }, { 'Cache-Control': 'no-store' });
      }

      return respond(404, { error: 'Not found' });
    } catch (err) {
      logEvent(cfg.quietLogs, 'error', { requestId, route: url.pathname, code: err.code || err.status || 500, error: err.message });
      if (err.code === 'CIRCUIT_OPEN') {
        return respond(503, { error: 'Upstream temporarily unavailable — try again shortly' });
      }
      return respond(err.status || 500, { error: err.status ? err.message : 'Internal server error' });
    }
  });

  // Slowloris / hung connection protection
  server.requestTimeout = 10_000;
  server.headersTimeout = 11_000;

  return { server, cfg, users, cache, breaker, queue };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { server, cfg } = createApp();
  server.listen(cfg.port, cfg.host, () => {
    logEvent(false, 'info', { event: 'server_started', url: `http://${cfg.host}:${cfg.port}` });
  });

  // #25 Graceful shutdown on SIGTERM / SIGINT
  const shutdown = (signal) => {
    logEvent(false, 'info', { event: 'shutdown_start', signal });
    server.close(() => {
      logEvent(false, 'info', { event: 'shutdown_complete' });
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
