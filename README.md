# youtube-live-poc

Research proof-of-concept: **can a Cloudflare Worker retrieve and inspect a
public YouTube Live stream's manifest and first media segment?**

This is intentionally minimal. It does **not** proxy video, cache anything,
rewrite URLs, or build a player. It runs a 6-step pipeline and reports,
truthfully, exactly where it succeeds or fails.

---

## What this actually does (read before testing)

YouTube does not publish an official API for extracting live-stream manifest
URLs. Step 2 of this pipeline uses a **reverse-engineered, publicly known**
technique (the same one used by open-source tools like yt-dlp and Invidious):
call YouTube's internal `/youtubei/v1/player` endpoint while presenting the
public identity of YouTube's own Android app client. This is not an official
Google API and is not guaranteed to keep working. Specifically:

- **IP reputation**: Cloudflare Workers egress from shared datacenter IP
  ranges. YouTube's anti-abuse systems are known to treat datacenter IPs
  with more suspicion than residential/mobile IPs, and may 403/429 or
  return a degraded response.
- **PoToken**: since 2024, YouTube has rolled out a "Proof of Origin Token"
  requirement for several client types. There is no publicly documented way
  to mint a valid PoToken from a server-side environment like a Worker
  without a real browser/JS challenge context. If the player response comes
  back but is missing/limited `streamingData`, this is the likely cause.
- **CDN URL binding**: URLs inside `streamingData` (and inside HLS/DASH
  manifests) often carry expiry and may be bound to request context.
  Fetching them from a different network context/IP than the one that
  requested them can fail even when the underlying stream is public.
- **Terms of Service**: this technique is not sanctioned by YouTube's ToS
  for automated access. This project is a feasibility test on public
  streams for research purposes, not a tool intended to circumvent access
  restrictions.

The code reports which of these (or something else) caused a failure at
each step, rather than silently working around it.

---

## Project structure

```
youtube-live-poc/
├── wrangler.jsonc
├── package.json
├── src/
│   └── index.js
└── README.md
```

## Endpoint

```
GET /test?url=<youtube_live_url>
```

Accepts `youtube.com/watch?v=`, `youtu.be/`, `youtube.com/live/`, and
`youtube.com/embed/` URL forms.

---

## Deploy

1. Install dependencies:
   ```bash
   npm install
   ```
2. Authenticate Wrangler with your Cloudflare account (one-time):
   ```bash
   npx wrangler login
   ```
3. Run locally for testing:
   ```bash
   npm run dev
   ```
   This starts a local dev server (default `http://localhost:8787`).
4. Deploy to Cloudflare:
   ```bash
   npm run deploy
   ```

## Test

Local:
```bash
curl "http://localhost:8787/test?url=https://www.youtube.com/watch?v=VIDEO_ID"
```

Deployed:
```bash
curl "https://youtube-live-poc.<your-subdomain>.workers.dev/test?url=https://www.youtube.com/watch?v=VIDEO_ID"
```

Tail live logs (every step is also logged server-side):
```bash
npm run tail
```

Replace `VIDEO_ID` with the ID of a **currently live, public** YouTube
broadcast. If the stream is not live, Step 4 will report no `streamingData`.

---

## Reading the response

The JSON response always includes a `pipeline.steps` array logging every
stage attempted, each with `ok: true/false` and diagnostic detail (HTTP
status, headers, body previews). If the pipeline stops early, the top-level
response includes:

- `failedAt` — which step failed
- `explanation` — the most likely cause(s), in plain language
- all raw data collected up to that point (nothing hidden)

If it completes all 6 steps, the response includes, **exactly as received,
with no rewriting**:

- `streamingData.adaptiveFormats`
- `streamingData.formats`
- `streamingData.dashManifestUrl`
- `streamingData.hlsManifestUrl`
- the manifest's HTTP status, content-type, response length, and first 100 lines
- the first media segment's HTTP status, headers, and content-length only
  (the segment body itself is never read into the Worker or returned)

---

## Expected realistic outcomes

Given the caveats above, plausible results from real testing include:

1. **Step 2 fails outright (403/429)** — YouTube's bot detection blocked the
   Worker's IP. This would indicate Cloudflare Workers, as a shared
   datacenter egress, is not currently viable for this technique without
   an additional IP/residential-proxy or PoToken solution (out of scope —
   this PoC deliberately does not attempt to defeat bot detection).
2. **Step 2 succeeds, but `streamingData` is missing or partial** — likely a
   PoToken requirement for this client type.
3. **Steps 2–4 succeed, Step 5 fails** — manifest URL expired or is bound to
   request context that changed between Steps 2 and 5.
4. **All 6 steps succeed** — confirms the pipeline is technically viable
   from Workers for this specific video at this specific time; it does not
   guarantee durability, since YouTube can change any part of this
   undocumented surface at any time.

Whatever happens, treat the `pipeline.steps` log as the actual research
result — that's the point of this PoC.
