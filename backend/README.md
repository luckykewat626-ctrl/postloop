# PostLoop — Phase 2 Backend Starter

Zero-dependency runnable Node.js (`>=20`) backend covering the server-side production checklist items cleanly, ready to plug into Redis, Argon2id, Postgres, and an LLM API when you scale.

## Run Locally (No package installs needed)
```bash
cd /data/user/0/ai.antigem/files/home/postloop-kit/backend
pnpm start     # starts at http://127.0.0.1:8787
pnpm test      # runs all 8 verification tests
```

## Endpoints
- `GET /health` — Uptime, cache hit/miss, circuit-breaker state, queue depth (use for Load Balancer + Rollback gates)
- `POST /api/auth/register` — Registers user with salted hash (self-assigned admin blocked)
- `POST /api/auth/login` — Timing-safe verification, returns HMAC bearer token
- `POST /api/repurpose` — Cached, rate-limited, circuit-breaker-protected content generator
- `POST /api/jobs` — Auth required + `Idempotency-Key` header + async background queue
- `GET /api/jobs/:id` — Owner/admin only polling
- `GET /api/admin/metrics` — RBAC restricted to `agency_admin`

## Production Swap-Ins (Later, With Approval)
1. **Redis Cache:** Set `REDIS_REST_URL` & `REDIS_REST_TOKEN` (Upstash Redis REST) in `.env` — `lib/resilience.js` switches automatically.
2. **Argon2id Password Hashing:** After approving `pnpm add @node-rs/argon2`, replace `scryptSync` in `lib/security.js` (comments included). Default uses Node's memory-hard `scrypt` so it runs securely with zero installs.
3. **Database + SQL Safety:** Connect Postgres (`pg` / Supabase) using parameterized queries (`$1, $2` — see `buildFindUserQuery`).
4. **Load Balancer (#14) & Auto Rollback (#20):** Put Cloudflare / AWS ALB / Nginx in front checking `GET /health`. On Railway/Render/Fly/Vercel, failed `/health` checks automatically keep the previous healthy release live.
5. **Backups (#18):** Local queue auto-snapshots atomically to `data/backup.json`. In production, enable automated daily Postgres snapshots.
