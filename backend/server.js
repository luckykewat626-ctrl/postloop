import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword, verifyPassword, signToken, verifyToken, extractBearer, hasRole, isValidEmail } from './lib/security.js';
import { createCache, createRateLimiter, createCircuitBreaker, createIdempotencyStore } from './lib/resilience.js';
import { createJobQueue } from './lib/queue.js';
import { rewriteWithLLM, fetchYouTubeCaptions } from './lib/ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadConfig(overrides = {}) {
  return {
    port: Number(overrides.port ?? process.env.PORT ?? 8787),
    host: overrides.host ?? process.env.HOST ?? '127.0.0.1',
    sessionSecret: overrides.sessionSecret ?? process.env.SESSION_SECRET ?? crypto.randomBytes(32).toString('hex'),
    rateLimitMax: Number(overrides.rateLimitMax ?? process.env.RATE_LIMIT_MAX ?? 30),
    rateLimitWindowMs: Number(overrides.rateLimitWindowMs ?? process.env.RATE_LIMIT_WINDOW_MS ?? 60_000),
    cacheTtlMs: Number(overrides.cacheTtlMs ?? process.env.CACHE_TTL_MS ?? 300_000),
    timeoutMs: Number(overrides.timeoutMs ?? process.env.API_TIMEOUT_MS ?? 8_000),
    redisUrl: overrides.redisUrl ?? process.env.REDIS_REST_URL ?? '',
    redisToken: overrides.redisToken ?? process.env.REDIS_REST_TOKEN ?? '',
    backupFile: overrides.backupFile ?? path.join(__dirname, 'data', 'backup.json'),
    waitlistFile: overrides.waitlistFile ?? path.join(__dirname, 'data', 'waitlist.json')
  };
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const err = new Error('Invalid JSON body');
    err.status = 400;
    throw err;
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
  const label = topic.trim() || 'your topic';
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
  const users = new Map(); // Replace with Postgres using parameterized queries (see lib/security.js)
  const cache = createCache({ defaultTtlMs: cfg.cacheTtlMs, redisUrl: cfg.redisUrl, redisToken: cfg.redisToken, timeoutMs: 3000 });
  const limiter = createRateLimiter({ max: cfg.rateLimitMax, windowMs: cfg.rateLimitWindowMs });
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
      console.error('[waitlist] save failed:', err.message);
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const method = req.method || 'GET';

    if (method === 'OPTIONS') return sendJson(res, 204, {});

    // Health check (for Load Balancer / Auto-Rollback deploy gates)
    if (method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        uptimeSec: Math.round(process.uptime()),
        cache: cache.stats(),
        breaker: breaker.status(),
        queue: queue.stats(),
        secretsExposed: false
      });
    }

    // Rate limit all API routes
    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').toString().split(',')[0].trim();
    const limit = limiter(clientIp);
    if (!limit.allowed) {
      return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(limit.retryAfterSec) });
    }

    try {
      // Auth: Register
      if (method === 'POST' && url.pathname === '/api/auth/register') {
        const { email, password, role } = await readBody(req);
        if (!isValidEmail(email)) return sendJson(res, 400, { error: 'Valid email required' });
        const normEmail = email.trim().toLowerCase();
        if (users.has(normEmail)) return sendJson(res, 409, { error: 'Email already exists' });
        const safeRole = role === 'pro' || role === 'agency_admin' ? 'free' : 'free'; // Never allow self-assigning admin!
        const user = { id: `usr_${crypto.randomBytes(6).toString('hex')}`, email: normEmail, role: safeRole, passwordHash: hashPassword(password) };
        users.set(normEmail, user);
        const token = signToken({ sub: user.id, email: user.email, role: user.role }, cfg.sessionSecret);
        return sendJson(res, 201, { user: { id: user.id, email: user.email, role: user.role }, token });
      }

      // Auth: Login
      if (method === 'POST' && url.pathname === '/api/auth/login') {
        const { email, password } = await readBody(req);
        const user = users.get(String(email || '').trim().toLowerCase());
        if (!user || !verifyPassword(password, user.passwordHash)) {
          return sendJson(res, 401, { error: 'Invalid credentials' });
        }
        const token = signToken({ sub: user.id, email: user.email, role: user.role }, cfg.sessionSecret);
        return sendJson(res, 200, { user: { id: user.id, email: user.email, role: user.role }, token });
      }

      // Public Waitlist / Inquiry Lead Capture
      if (method === 'POST' && url.pathname === '/api/waitlist') {
        const { email, plan = 'pro', note = '' } = await readBody(req);
        if (!isValidEmail(email)) return sendJson(res, 400, { error: 'Valid email required' });
        const entry = {
          id: `lead_${crypto.randomBytes(5).toString('hex')}`,
          email: email.trim().toLowerCase(),
          plan: plan === 'retainer' ? 'retainer' : 'pro',
          note: String(note).slice(0, 300),
          createdAt: new Date().toISOString()
        };
        saveWaitlistEntry(entry);
        return sendJson(res, 201, { saved: true, lead: { id: entry.id, plan: entry.plan } });
      }

      // Best-effort YouTube Captions Fetch
      if (method === 'POST' && url.pathname === '/api/youtube-transcript') {
        const { url: ytUrl } = await readBody(req);
        try {
          const data = await fetchYouTubeCaptions(ytUrl, cfg.timeoutMs);
          return sendJson(res, 200, data);
        } catch (err) {
          return sendJson(res, 422, { error: err.message || 'Could not fetch captions' });
        }
      }

      // Cached Repurpose Endpoint (public demo + cache demo)
      if (method === 'POST' && url.pathname === '/api/repurpose') {
        const body = await readBody(req);
        if (!body.transcript || String(body.transcript).trim().length < 25) {
          return sendJson(res, 400, { error: 'Transcript must be at least 25 characters' });
        }
        const key = crypto.createHash('sha256').update(`${body.voice || 'creator'}|${body.topic || ''}|${body.transcript}`).digest('hex').slice(0, 20);
        const cached = await cache.get(key);
        if (cached) return sendJson(res, 200, { cached: true, ...cached });
        const result = await breaker.exec(() => upstreamHandler(body));
        await cache.set(key, result);
        return sendJson(res, 200, { cached: false, ...result });
      }

      // Authenticated routes below
      const token = extractBearer(req);
      const user = verifyToken(token, cfg.sessionSecret);

      // Enqueue Background Job (requires login + supports Idempotency-Key)
      if (method === 'POST' && url.pathname === '/api/jobs') {
        if (!user) return sendJson(res, 401, { error: 'Authentication required' });
        const idemKey = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : null;
        if (idemKey) {
          const prev = idempotency.get(`${user.sub}:${idemKey}`);
          if (prev) return sendJson(res, 200, { idempotentReplay: true, job: prev });
        }
        const body = await readBody(req);
        if (!body.transcript || String(body.transcript).trim().length < 25) {
          return sendJson(res, 400, { error: 'Transcript must be at least 25 characters' });
        }
        const job = queue.enqueue({
          ownerId: user.sub,
          type: 'repurpose_pack',
          payload: { transcript: body.transcript, topic: body.topic || '', voice: body.voice || 'creator' },
          handler: (payload) => breaker.exec(() => upstreamHandler(payload))
        });
        if (idemKey) idempotency.set(`${user.sub}:${idemKey}`, job);
        return sendJson(res, 202, { idempotentReplay: false, job: { id: job.id, status: job.status } });
      }

      // Poll Job Status (owner or admin only)
      if (method === 'GET' && url.pathname.startsWith('/api/jobs/')) {
        if (!user) return sendJson(res, 401, { error: 'Authentication required' });
        const id = url.pathname.split('/').pop();
        const job = queue.get(id);
        if (!job) return sendJson(res, 404, { error: 'Job not found' });
        if (job.ownerId !== user.sub && !hasRole(user, ['agency_admin'])) {
          return sendJson(res, 403, { error: 'Forbidden' });
        }
        return sendJson(res, 200, { job });
      }

      // Admin-only Metrics (RBAC)
      if (method === 'GET' && url.pathname === '/api/admin/metrics') {
        if (!user) return sendJson(res, 401, { error: 'Authentication required' });
        if (!hasRole(user, ['agency_admin'])) {
          return sendJson(res, 403, { error: 'Admin role required' });
        }
        return sendJson(res, 200, { users: users.size, cache: cache.stats(), queue: queue.stats(), breaker: breaker.status() });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err.code === 'CIRCUIT_OPEN') {
        return sendJson(res, 503, { error: 'Upstream temporarily unavailable — try again shortly' });
      }
      return sendJson(res, err.status || 500, { error: err.status ? err.message : 'Internal server error' });
    }
  });

  return { server, cfg, users, cache, breaker, queue };
}

// Run directly when executed via `node server.js`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { server, cfg } = createApp();
  server.listen(cfg.port, cfg.host, () => {
    console.log(`PostLoop backend listening at http://${cfg.host}:${cfg.port} (health: /health)`);
  });
}
