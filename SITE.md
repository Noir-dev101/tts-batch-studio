# Site

- Site ID: `b8f4c2d6-3a71-4e58-9f2b-6c0d7e1a4b93`
- Preview: https://tts-batch-studio-ry19xg-preview.freebuff.site
- Production: https://tts-batch-studio-ry19xg.freebuff.site

The API runs in `worker/index.js` (Cloudflare Worker). `server.js` is only for local development.

- MCP endpoint: `/mcp` on the same origin (Streamable HTTP, JSON-RPC 2.0; see `shared/mcp.js`). Supports protocol versions `2026-07-28` and the legacy `initialize` handshake (up to `2025-11-25`).
- Key usage page: `/keys.html`, linked at the bottom of the main page. It reads the keys saved in the browser (`localStorage` `ttsai_keys`) and checks each key with `GET /api/key-check`. The server asks tts.ai's own MCP server (`https://tts.ai/mcp`, `Authorization: Bearer <key>`, tool `get_account`) for the account balance, so the number is the real characters left from tts.ai and the check spends no characters. Reply: `{ ok, remaining, plan?, message, retry? }`. `remaining` is a number only when tts.ai reported it, otherwise `null` (never a guessed 0). `retry: true` means the check itself could not run now; the page keeps the last real number and shows the reason. A manual check (`?probe=1`) falls back to a ~10-character test line only when the account tool answers in an unusable way; an invalid key is rejected with 401 and no number.

## Power (sleep and wake)

The site is always online. Power state lives in the D1 table `app_state` and is handled by `shared/power.js`.

- Awake: all functions work. Any use refreshes the idle timer.
- Asleep: after 30 minutes without use (and with no active job). Only the page files, `GET /api/status`, `GET /api/config`, `GET /api/jobs/:id`, `GET /api/jobs/:id/audio/:n` and the `/mcp` sensor stay on. Those reads do not wake the site.
- Wakers (they turn every function on): any request to `/mcp`, whatever the method or body (a GET, an OPTIONS preflight, or a POST from an MCP client trying to connect); `POST /api/wake` (used by the pages at boot); and any work request (`POST /api/jobs`, `POST /api/jobs/:id/cancel`, `POST /api/jobs/:id/run` without `auto`, `GET /api/voices`, `GET /api/key-check`, `POST /api/tts`). A work request that arrives while asleep wakes the site and then runs.
- Background job chains (`POST /api/jobs/:id/run` with `auto: true`) do not wake a sleeping site; they answer `503` with `{ "asleep": true }` and the job pauses as resumable until a request wakes the site.
- Env `SLEEP_AFTER_MS` (milliseconds, >= 1000) overrides the 30 minute idle time.

## Speed

- One run can use up to 40 fetches to other servers (the free Worker limit is 50). When it reaches that cap it starts a new run by itself (`POST /api/jobs/:id/run` with `auto: true`).
- Keyed jobs split text into equal waves, one per lane, so long paragraphs finish on all keys together. `shared/tts.js` keeps the fast one-request path when tts.ai says a key's per-request cap is smaller, and remembers the cap per key.
- A job view (job, parts and pieces), job start and piece claim use single database batches or statements. `viewData`, `takeLease` and `claimNextChunk` in `shared/store-d1.js` hold these queries. Polling is 500 ms while a job runs.
