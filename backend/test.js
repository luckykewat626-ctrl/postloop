import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from './server.js';
import { buildFindUserQuery } from './lib/security.js';

const tmpBackup = path.join(os.tmpdir(), `postloop-test-backup-${Date.now()}.json`);
const sample = 'Most freelancers lose time sending huge PDF proposals. Instead send a quick two-minute audit video showing three booking leaks and one live demo.';

async function run() {
  const app = createApp({ port: 0, rateLimitMax: 25, quietLogs: true, lockoutMax: 3, backupFile: tmpBackup, waitlistFile: `${tmpBackup}.waitlist` });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check
    const h = await (await fetch(`${base}/health`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.secretsExposed, false);
    console.log('PASS health check');

    // 1b. Waitlist endpoint
    const wl = await fetch(`${base}/api/waitlist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'lead@example.com', plan: 'pro', note: '@creator' })
    });
    assert.equal(wl.status, 201);
    console.log('PASS waitlist lead capture');

    // 2. Register rejects mass assignment (unexpected `role` field)
    const badMass = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'hacker@example.com', password: 'StrongPassword123!', role: 'agency_admin' })
    });
    assert.equal(badMass.status, 400, 'Unexpected role field must be rejected');

    // 2b. Prototype pollution rejected
    const proto = await fetch(`${base}/api/repurpose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"__proto__":{"polluted":true},"transcript":"' + sample + '"}'
    });
    assert.equal(proto.status, 400, '__proto__ must be rejected');

    // 2c. Clean Register + Security Headers + Password never exposed
    const reg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'creator@example.com', password: 'StrongPassword123!' })
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.headers.get('cache-control'), 'no-store');
    assert.equal(reg.headers.get('x-frame-options'), 'DENY');
    assert.ok(reg.headers.get('x-request-id'));
    const regJson = await reg.json();
    assert.equal(regJson.user.role, 'free');
    assert.equal('passwordHash' in regJson.user, false);
    const token = regJson.token;
    console.log('PASS auth register, mass-assignment block, proto guard & security headers');

    // 2d. Brute-force login lockout (3 failed attempts -> 429)
    for (let i = 0; i < 3; i++) {
      const f = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'creator@example.com', password: 'WrongPassword!' })
      });
      assert.equal(f.status, 401);
    }
    const locked = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'creator@example.com', password: 'StrongPassword123!' })
    });
    assert.equal(locked.status, 429);
    console.log('PASS login brute-force lockout (429)');

    // 2e. CORS allowlist blocks unknown origin
    const badCors = await fetch(`${base}/api/repurpose`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' }
    });
    assert.equal(badCors.status, 403);
    console.log('PASS CORS allowlist rejects unknown origin');

    // 3. RBAC blocks non-admin on admin route
    const adm = await fetch(`${base}/api/admin/metrics`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(adm.status, 403);
    console.log('PASS RBAC 403 on admin metrics');

    // 4. Parameterized query check
    const q = buildFindUserQuery("admin' OR 1=1 --");
    assert.equal(q.text.includes('$1'), true);
    assert.equal(q.text.includes('OR 1=1'), false);
    console.log('PASS parameterized SQL helper');

    // 5. Caching hit on repeat call
    const r1 = await (await fetch(`${base}/api/repurpose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript: sample, topic: 'sales', voice: 'creator' })
    })).json();
    const r2 = await (await fetch(`${base}/api/repurpose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript: sample, topic: 'sales', voice: 'creator' })
    })).json();
    assert.equal(r1.cached, false);
    assert.equal(r2.cached, true);
    console.log('PASS cache miss -> cache hit');

    // 6. Background queue + Idempotency-Key
    const j1 = await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Idempotency-Key': 'req-123' },
      body: JSON.stringify({ transcript: sample, topic: 'sales' })
    });
    assert.equal(j1.status, 202);
    const j1Json = await j1.json();
    const j2Json = await (await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Idempotency-Key': 'req-123' },
      body: JSON.stringify({ transcript: sample, topic: 'sales' })
    })).json();
    assert.equal(j2Json.idempotentReplay, true);
    assert.equal(j2Json.job.id, j1Json.job.id);

    await new Promise((r) => setTimeout(r, 260));
    const poll = await (await fetch(`${base}/api/jobs/${j1Json.job.id}`, { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.equal(poll.job.status, 'completed');
    assert.equal(fs.existsSync(tmpBackup), true, 'Atomic backup file should be written');
    console.log('PASS background queue + idempotency + atomic backup');

    // 7. Circuit breaker opens after threshold failures
    const failApp = createApp({
      port: 0,
      rateLimitMax: 20,
      backupFile: `${tmpBackup}.fail`,
      upstreamHandler: async () => { throw new Error('upstream down'); }
    });
    await new Promise((r) => failApp.server.listen(0, '127.0.0.1', r));
    const fBase = `http://127.0.0.1:${failApp.server.address().port}`;
    for (let i = 0; i < 3; i++) {
      await fetch(`${fBase}/api/repurpose`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transcript: `${sample} run ${i}` })
      });
    }
    const openRes = await fetch(`${fBase}/api/repurpose`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript: `${sample} run 99` })
    });
    assert.equal(openRes.status, 503);
    failApp.server.close();
    console.log('PASS circuit breaker OPEN (503 fast-fail)');

    // 8. Rate limiter returns 429
    const rlApp = createApp({ port: 0, rateLimitMax: 2, backupFile: `${tmpBackup}.rl` });
    await new Promise((r) => rlApp.server.listen(0, '127.0.0.1', r));
    const rBase = `http://127.0.0.1:${rlApp.server.address().port}`;
    await fetch(`${rBase}/api/repurpose`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transcript: sample }) });
    await fetch(`${rBase}/api/repurpose`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transcript: sample }) });
    const rl3 = await fetch(`${rBase}/api/repurpose`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transcript: sample }) });
    assert.equal(rl3.status, 429);
    assert.ok(rl3.headers.get('retry-after'));
    rlApp.server.close();
    console.log('PASS rate limiting (429 + Retry-After)');

    console.log('\nALL 8 BACKEND CHECKS PASSED!');
  } finally {
    app.server.close();
    for (const f of [tmpBackup, `${tmpBackup}.waitlist`, `${tmpBackup}.fail`, `${tmpBackup}.rl`]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
}

run().catch((err) => { console.error(err); process.exit(1); });
