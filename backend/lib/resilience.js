/**
 * Fetch wrapper with AbortController timeout (prevents hung upstream calls).
 */
export async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cache adapter: uses Upstash Redis REST API when REDIS_REST_URL + REDIS_REST_TOKEN exist,
 * otherwise falls back to an in-memory TTL Map (zero deps for local dev).
 */
export function createCache({ defaultTtlMs = 300_000, redisUrl = '', redisToken = '', timeoutMs = 3000 } = {}) {
  const mem = new Map();
  let hits = 0;
  let misses = 0;
  const useRedis = Boolean(redisUrl && redisToken);

  async function get(key) {
    if (useRedis) {
      try {
        const res = await fetchWithTimeout(`${redisUrl}/get/${encodeURIComponent(key)}`, {
          headers: { Authorization: `Bearer ${redisToken}` }
        }, timeoutMs);
        if (res.ok) {
          const json = await res.json();
          if (json.result !== null && json.result !== undefined) {
            hits++;
            return JSON.parse(json.result);
          }
        }
      } catch { /* fall through to memory */ }
    }

    const entry = mem.get(key);
    if (!entry) { misses++; return null; }
    if (Date.now() > entry.expiresAt) { mem.delete(key); misses++; return null; }
    hits++;
    return entry.value;
  }

  async function set(key, value, ttlMs = defaultTtlMs) {
    mem.set(key, { value, expiresAt: Date.now() + ttlMs });
    if (useRedis) {
      try {
        const body = JSON.stringify(value);
        await fetchWithTimeout(`${redisUrl}/set/${encodeURIComponent(key)}/${encodeURIComponent(body)}/EX/${Math.max(1, Math.ceil(ttlMs / 1000))}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${redisToken}` }
        }, timeoutMs);
      } catch { /* keep memory fallback */ }
    }
  }

  function stats() {
    return { mode: useRedis ? 'upstash-redis' : 'memory', entries: mem.size, hits, misses };
  }

  return { get, set, stats };
}

/**
 * Sliding-window per-key rate limiter.
 */
export function createRateLimiter({ max = 30, windowMs = 60_000 } = {}) {
  const buckets = new Map();

  return function check(key) {
    const now = Date.now();
    const arr = (buckets.get(key) || []).filter((ts) => now - ts < windowMs);
    if (arr.length >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000));
      buckets.set(key, arr);
      return { allowed: false, remaining: 0, retryAfterSec };
    }
    arr.push(now);
    buckets.set(key, arr);
    return { allowed: true, remaining: max - arr.length, retryAfterSec: 0 };
  };
}

/**
 * Circuit breaker: CLOSED -> OPEN (after threshold failures) -> HALF_OPEN (after cooldown).
 */
export function createCircuitBreaker({ name = 'upstream', failureThreshold = 3, cooldownMs = 15_000 } = {}) {
  let state = 'CLOSED';
  let failures = 0;
  let openedAt = 0;

  async function exec(fn) {
    const now = Date.now();
    if (state === 'OPEN') {
      if (now - openedAt >= cooldownMs) {
        state = 'HALF_OPEN';
      } else {
        const err = new Error(`Circuit breaker OPEN for ${name}`);
        err.code = 'CIRCUIT_OPEN';
        throw err;
      }
    }

    try {
      const result = await fn();
      failures = 0;
      state = 'CLOSED';
      return result;
    } catch (err) {
      failures++;
      if (failures >= failureThreshold) {
        state = 'OPEN';
        openedAt = Date.now();
      }
      throw err;
    }
  }

  function status() {
    return { name, state, failures };
  }

  return { exec, status };
}

/**
 * Idempotency key store to prevent duplicate writes / double job creation.
 */
export function createIdempotencyStore(ttlMs = 300_000) {
  const map = new Map();
  return {
    get(key) {
      if (!key) return null;
      const entry = map.get(key);
      if (!entry) return null;
      if (Date.now() > entry.expiresAt) { map.delete(key); return null; }
      return entry.value;
    },
    set(key, value) {
      if (!key) return;
      map.set(key, { value, expiresAt: Date.now() + ttlMs });
    }
  };
}
