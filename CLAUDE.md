# MyCalendar — CLAUDE.md

## Project Overview
Personal calendar PWA for managing custody schedule (Ella), school holidays, work holidays, notifications and events.
Hosted on GitHub Pages. Data and notifications run on a Cloudflare Worker (D1 + cron), delivered as native Web Push.

## Architecture
- `index.html` — Single-page app shell
- `styles.css` — Dark theme styling
- `app.js` — All app logic: state, rendering, navigation, sync queue, events system
- `sw.js` — Service worker for PWA (bump `CACHE_NAME` version on every change)
- `worker/` — Cloudflare Worker: `index.js` (API, notifications), `schema.sql`, `wrangler.toml`. Deploy: `cd worker && npx wrangler deploy`
- `data/` — Legacy JSON from the GitHub-sync era, frozen 2026-12-25. Nothing reads it.

## Key Technical Details
- **Sync**: Every change is an idempotent op in a localStorage queue (`sync-queue`), sent to `POST /ops`. `GET /data` is applied only when the queue is empty. Status shows next to the Events title.
- **Notifications**: Worker cron runs every minute. Digests at 07:30 (today), 14:30 (school pickup), 20:00 (tomorrow) plus events with a `time`. Devices register through the "enable alerts" button (`subscriptions` table). `sent` table prevents duplicates; failed sends retry each minute. The service worker confirms each push (`/ack`); unconfirmed ones are resent with growing waits until they expire. Delivery log: `pushes` table.
- **Keys**: `API_KEY` and `VAPID_JWK` are Worker secrets, copy in gitignored `cloudflare_keys.txt`. Each device is set up once by opening the app with `#key=API_KEY`.
- **Timezone**: Europe/Madrid, resolved in the Worker with Intl. DST needs no changes.
- **Cache busting**: On every code change, bump `CACHE_NAME` in sw.js AND query strings (`?v=N`) in index.html for styles.css and app.js.
- **Desktop view**: 3×4 month grid, events in slide-in panel (left), FAB lock (right), year nav in header.
- **Mobile view**: Single month with swipe, events section below, expand/collapse calendar.
- **Events**: One-off (date + text) and recurring (day-of-month + text), both with optional time. Grid-based date pickers (mini-calendar with weekday headers). 24-month rolling window. Filter: ALL/1OFF/REC/DONE.

## Conventions
- **Language**: Communicate with user in **Spanish**. Code, commits, comments, and CLAUDE.md in **English**.
- **Commits**: Short descriptive message in English, always include `Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>`.
- **Code style**: Minimal — no unnecessary abstractions, no docstrings on obvious functions, no over-engineering.
- **Edits**: Prefer editing existing files. Never create new files unless strictly necessary.

## User Preferences
- Dark UI only — no white, no bright colors. Dark grey base, elegant, minimal.
- Always PERFORMANCE over design.
- Informal tone, minimal explanations mid-thought. Brief alignment check before coding, summary after.
- Challenge proposals, suggest crazy ideas — but validate alignment before big changes.
- No condescension, no constant praise, no filler. Sarcasm welcome.
- Loves productivity, efficiency, optimization.

## Common Pitfalls
- **ntfy.sh from Cloudflare**: Shared egress IPs exhaust the anonymous quota (429). That is why we use Web Push.
- **GitHub Actions cron**: Delays of several hours in practice. Never use it for reminders.
- **Service worker stale cache**: Forgetting to bump `CACHE_NAME` in sw.js means users see old code. Always bump on every change.
- **Desktop events panel state**: Persisted in localStorage (`events-panel-open`). Panel open/closed survives refresh.
