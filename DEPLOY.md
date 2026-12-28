# PostLoop — Final Launch & Deployment Guide

Everything you can build locally is now complete in `postloop-kit/`. Only your personal accounts/keys remain to go live:

## 1. Replace Placeholders (2 Minutes)
- `legal.html`: contact email & WhatsApp are already set (`luckykewat626@gmail.com` / `+91 6264927410`); update `[Your Name / Business Name]` & `[City, Country]` if needed
- `index.html`: `CONTACT_EMAIL` & `WHATSAPP_NUMBER` are already set; update `API_BASE` once your backend is live
- `banners.html` / `carousel.html`: type your real `@handle` and live site URL

## 2. Deploy Frontend Free (Cloudflare Pages or Vercel — ₹0)
1. Push the `postloop-kit/` folder to a GitHub repo.
2. **Cloudflare Pages** → Create project → Connect GitHub → Build command: *(blank)* → Output directory: *(blank / root)*. `_headers` auto-applies security headers!
   *(OR **Vercel** → Import repo → `vercel.json` auto-applies clean URLs & headers.)*
3. Optional free analytics: Enable **Cloudflare Web Analytics** (1 click, zero cookie banner).

## 3. Deploy Backend Optional (Render / Railway / Fly.io)
- Root Directory: `backend` · Start Command: `pnpm start` · Health Check: `/health`
- Add env vars from `backend/.env.example`:
  - `SESSION_SECRET` (random 32+ chars)
  - Optional `REDIS_REST_URL` & `REDIS_REST_TOKEN` (Upstash free Redis)
  - Optional `LLM_API_KEY`, `LLM_API_URL`, `LLM_MODEL` (enables real AI rewriting automatically)
- Failed `/health` checks keep your previous working release live (**auto-rollback**).

## 4. Connect Payments (When Ready to Charge)
- **India (INR):** Razorpay Payment Links / UPI (`₹299/mo` Pro or `₹7,999/mo` Retainer)
- **Global (USD):** Dodo Payments / Lemon Squeezy / Paddle (`$9/mo` Pro or `$199/mo` Retainer)
