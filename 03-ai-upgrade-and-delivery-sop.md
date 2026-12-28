# PostLoop — Delivery SOP & SaaS Upgrade Roadmap

---

## 1. Done-For-You Client Delivery SOP (20–30 Mins per Video)
1. **Receive raw input:** Client drops YouTube link, Google Drive video, or podcast MP3 every Friday.
2. **Transcribe:** Export YouTube captions (`.srt`/`.vtt`) or run local Whisper transcription.
3. **First-Pass Pack:** Paste transcript into **PostLoop** (`index.html`), set client voice + keyword + CTA, download `.md` pack.
4. **Human Polish (This is why clients pay you!):**
   - Tighten the first line of every hook (cut fluff words, lead with curiosity/numbers/contrast).
   - Remove any robotic phrasing — keep 2–3 exact phrases the creator actually said on camera.
   - Verify factual accuracy (never invent numbers the creator didn't say!).
   - Match platform formatting (short paragraphs for LinkedIn, crisp ≤280-char tweets for X).
5. **Deliver every Monday 9 AM** in a clean Notion page / Google Doc with checkboxes (`Draft → Approved → Posted`).

---

## 2. SaaS Phase 2 Upgrade Roadmap (After 3 Paying Clients or 50+ Free Users)
1. **Automated Ingestion:** Backend endpoint accepting YouTube URLs / audio uploads (Whisper API / faster-whisper).
2. **AI Brand-Voice Engine:** Pass cleaned transcript + 3 sample client posts to an LLM API returning structured JSON for all 10 assets.
3. **Visual Carousel Export:** Render 7-slide HTML/CSS carousel slides → downloadable PNG pack (huge perceived value!).
4. **Direct Scheduler Integration:** Export directly to Typefully / Buffer / Notion API.
5. **Global + India Billing:**
   - Global USD: **Dodo Payments / Lemon Squeezy / Paddle** (Merchant of Record)
   - India INR: **Razorpay**

---

## 3. Pre-Launch QA Checklist
- [ ] Test both sample buttons (`AI & Freelancing`, `Client Sales Tips`) in `index.html`
- [ ] Test `.srt` / `.vtt` timestamp stripping by uploading a caption file
- [ ] Test Voice selector (`Punchy Creator`, `B2B Founder`, `Hinglish`, `Clear Educator`)
- [ ] Test filter tabs (`All`, `Video & Shorts`, `X / LinkedIn / IG`, `Email / SEO / Plan`)
- [ ] Test **Copy**, **Copy All 10 Assets**, and **Download .MD Pack**
- [ ] Test **USD / INR** pricing toggle
- [ ] Replace placeholder toast buttons with real Tally/Formspree waitlist & booking link
- [ ] Deploy `postloop-kit/` on Cloudflare Pages / Vercel (free tier)
