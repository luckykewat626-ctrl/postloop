import { fetchWithTimeout } from './resilience.js';

/**
 * Optional LLM rewriting adapter (OpenAI-compatible chat completions endpoint).
 * Set LLM_API_KEY (+ optional LLM_API_URL & LLM_MODEL) in backend `.env`.
 * Never exposes keys to the frontend. Returns null if unconfigured so caller falls back safely.
 */
export async function rewriteWithLLM({ transcript, topic = '', voice = 'creator', timeoutMs = 15_000 }) {
  const apiKey = process.env.LLM_API_KEY;
  if (!apiKey) return null;

  const apiUrl = process.env.LLM_API_URL || 'https://api.openai.com/v1/chat/completions';
  const model = process.env.LLM_MODEL || 'gpt-4o-mini';

  const systemPrompt = [
    'You are a sharp content repurposing editor.',
    `Voice style: ${voice}. Topic: ${topic || 'infer from transcript'}.`,
    'Never invent facts or numbers not present in the transcript.',
    'Return ONLY valid JSON with keys: hooks, x_thread, linkedin, newsletter (each a string).'
  ].join(' ');

  const res = await fetchWithTimeout(apiUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      temperature: 0.7,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: String(transcript).slice(0, 12_000) }
      ]
    })
  }, timeoutMs);

  if (!res.ok) {
    throw new Error(`LLM HTTP ${res.status}`);
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('Empty LLM response');

  const parsed = JSON.parse(content);
  return {
    provider: 'llm',
    model,
    voice,
    topic: topic || 'general',
    assets: [
      { id: 1, type: 'hooks', content: String(parsed.hooks || '') },
      { id: 2, type: 'x_thread', content: String(parsed.x_thread || '') },
      { id: 3, type: 'linkedin', content: String(parsed.linkedin || '') },
      { id: 4, type: 'newsletter', content: String(parsed.newsletter || '') }
    ]
  };
}

/**
 * Extract YouTube video ID cleanly from standard / short URLs.
 */
export function extractYouTubeId(url) {
  if (typeof url !== 'string') return null;
  const m = url.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

/**
 * Best-effort YouTube caption track fetch.
 * Honest note: many videos restrict automated caption scraping; in production use
 * official YouTube Data API / OAuth (for user's own videos) or audio upload + Whisper.
 */
export async function fetchYouTubeCaptions(videoUrl, timeoutMs = 8_000) {
  const id = extractYouTubeId(videoUrl);
  if (!id) throw new Error('Invalid YouTube URL');
  const pageRes = await fetchWithTimeout(`https://www.youtube.com/watch?v=${id}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' }
  }, timeoutMs);
  if (!pageRes.ok) throw new Error(`YouTube HTTP ${pageRes.status}`);
  const html = await pageRes.text();
  const trackMatch = html.match(/"baseUrl":"(https:\/\/www\.youtube\.com\/api\/timedtext[^"]+)"/);
  if (!trackMatch) {
    throw new Error('No public captions available — please export .SRT or paste transcript manually.');
  }
  const captionUrl = trackMatch[1].replace(/\\u0026/g, '&');
  const capRes = await fetchWithTimeout(captionUrl, {}, timeoutMs);
  if (!capRes.ok) throw new Error('Could not fetch caption XML');
  const xml = await capRes.text();
  const text = xml
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length < 30) throw new Error('Caption track was empty');
  return { videoId: id, transcript: text };
}
