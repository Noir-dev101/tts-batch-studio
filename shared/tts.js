// Shared tts.ai client. Runs in Node (local dev) and in the Cloudflare Worker.

export const API = "https://api.tts.ai";
// OpenAI-compatible endpoint (the one the official tts.ai SDK uses). It returns
// the MP3 bytes in one request, so a key needs only one fetch per piece.
export const SYNC_API = "https://tts.ai/v1/audio/speech";

// tts.ai caps a request at 500 chars (anonymous) or 5,000 (free account).
export const ANON_LIMIT = 480;
export const KEY_LIMIT = 4000;
export const ANON_CHARS = 5000;
export const KEY_CHARS = 15000;

export const FALLBACK_VOICES = [
  { id: "am_michael", name: "Michael", gender: "male" },
  { id: "am_adam", name: "Adam", gender: "male" },
  { id: "bm_george", name: "George (British)", gender: "male" },
  { id: "bm_lewis", name: "Lewis (British)", gender: "male" },
  { id: "af_bella", name: "Bella", gender: "female" },
  { id: "af_heart", name: "Heart", gender: "female" },
  { id: "bf_emma", name: "Emma (British)", gender: "female" },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function fail(status, message, hint) {
  const err = new Error(message);
  err.status = status;
  err.hint = hint;
  return err;
}

/** Read the code and message from the error shapes tts.ai uses. */
function errorInfo(body) {
  const raw = String(body || "");
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    /* not JSON */
  }
  let code = "";
  let message = "";
  let maxLength = 0;
  if (data && typeof data === "object") {
    if (data.error && typeof data.error === "object") {
      code = String(data.error.code || data.error.type || "");
      message = String(data.error.message || "");
      if (Number.isFinite(Number(data.error.max_length))) maxLength = Number(data.error.max_length);
    } else {
      code = typeof data.error === "string" ? data.error : String(data.code || "");
      if (typeof data.message === "string") message = data.message;
    }
    if (!message && typeof data.detail === "string") message = data.detail;
    if (Number.isFinite(Number(data.max_length))) maxLength = Number(data.max_length);
  }
  if (!message) message = raw.replace(/\s+/g, " ").slice(0, 160);
  return { code, message, maxLength };
}

function withKind(err, kind, reason) {
  err.kind = kind;
  if (reason) err.reason = reason;
  return err;
}

/** A 429 that is really a used-up allowance (not a short rate limit). */
function isQuotaText(info) {
  return /character|credit|quota|daily|insufficient/i.test(`${info.code} ${info.message}`);
}

/** tts.ai said the text is over the per-request cap for this key's plan. */
function isLongText(info) {
  return (
    Number(info.maxLength) > 0 ||
    /too long|text_too_long|max_length|max length|character limit/i.test(`${info.code} ${info.message}`)
  );
}

/**
 * Turn a tts.ai error response into an Error with a clear message.
 * kind: "key" (this key cannot work: quota or auth), "rate" (temporary limit),
 * "long" (text over the plan's per-request cap), or "server" (try again).
 * reason: "quota" or "auth" when kind is "key".
 */
export function apiFail(status, body) {
  const info = errorInfo(body);
  const said = info.message ? ` (${info.message})` : "";

  if (status === 401 || status === 403) {
    return withKind(fail(401, "tts.ai rejected this key.", "Check the key, or add another key."), "key", "auth");
  }
  if (status === 402) {
    return withKind(
      fail(402, "This tts.ai key has no characters left.", "Add a new key, or get more characters at tts.ai."),
      "key",
      "quota",
    );
  }
  if (status === 429) {
    // A used-up daily allowance can also come back as 429, not only as 402.
    if (isQuotaText(info)) {
      return withKind(
        fail(429, "This tts.ai key has no characters left for now.", "Add a new key, or try again later."),
        "key",
        "quota",
      );
    }
    return withKind(
      fail(429, "tts.ai is rate limiting this key right now.", "Wait about a minute, then press Continue."),
      "rate",
    );
  }
  if (status === 413 || ((status === 400 || status === 422) && isLongText(info))) {
    const err = withKind(fail(status === 413 ? 413 : 400, "tts.ai says this text is too long for one request.", ""), "long");
    err.maxLength = info.maxLength;
    return err;
  }
  if (status === 400 || status === 422) {
    return withKind(fail(502, `tts.ai did not accept this text${said}.`, "Try shorter paragraphs."), "server");
  }
  return withKind(fail(502, `tts.ai had a server error (${status}).`, "The site will try again in a moment."), "server");
}

/** Split text into pieces no longer than max, at sentence or word boundaries. */
export function splitText(text, max) {
  const clean = text.trim();
  if (clean.length <= max) return [clean];

  const sentences = clean.match(/[^.!?]+[.!?]*\s*/g) || [clean];
  const out = [];
  let current = "";
  const flush = () => {
    if (current.trim()) out.push(current.trim());
    current = "";
  };

  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence) continue;

    if (sentence.length > max) {
      flush();
      let piece = "";
      for (const word of sentence.split(/\s+/)) {
        if ((piece + " " + word).trim().length > max) {
          if (piece.trim()) out.push(piece.trim());
          piece = word;
        } else {
          piece = piece ? piece + " " + word : word;
        }
      }
      if (piece.trim()) current = piece.trim();
      continue;
    }

    if ((current + " " + sentence).trim().length > max) flush();
    current = current ? current + " " + sentence : sentence;
  }

  flush();
  return out.length ? out : [clean.slice(0, max)];
}

// tts.ai allows two open jobs at a time per account (key). Each key has its
// own slots, so different keys can work at the same time.
const MAX_OPEN_PER_KEY = 2;
const slots = new Map();

async function withSlot(key, task) {
  const id = key || "";
  let slot = slots.get(id);
  if (!slot) {
    slot = { active: 0, waiting: [] };
    slots.set(id, slot);
  }

  if (slot.active >= MAX_OPEN_PER_KEY) {
    await new Promise((resolve) => slot.waiting.push(resolve));
  } else {
    slot.active += 1;
  }

  try {
    return await task();
  } finally {
    const next = slot.waiting.shift();
    if (next) next();
    else slot.active -= 1;
  }
}

/** Without a key, a used-up allowance is the server's shared free limit, not a user key. */
function describeForCaller(err, key) {
  if (key || !err || err.kind !== "key" || err.reason !== "quota") return err;
  return withKind(
    fail(402, "The free tts.ai limit for this server is used up.", "Add your tts.ai key below, then press Continue."),
    "key",
    "quota",
  );
}

/** How long to wait before a retry, from the response headers when tts.ai sends them. */
function retryDelayMs(res) {
  const after = res.headers.get("retry-after");
  if (after) {
    const secs = Number(after);
    if (Number.isFinite(secs) && secs > 0) return Math.min(6000, Math.ceil(secs * 1000));
    const at = Date.parse(after);
    if (Number.isFinite(at)) return Math.min(6000, Math.max(0, at - Date.now()));
  }
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) {
    const ms = reset > 1e9 ? reset * 1000 - Date.now() : reset * 1000;
    if (ms > 0) return Math.min(6000, Math.ceil(ms));
  }
  return 0;
}

function authHeaders(key, json = true) {
  const headers = json ? { "Content-Type": "application/json" } : {};
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

/** External calls go through the job's fetch budget when a budget is given. */
function netFetch(net, url, init) {
  return net && typeof net.fetch === "function" ? net.fetch(url, init) : fetch(url, init);
}

/* ---------- the fast key path: one request, audio comes back ---------- */

// If tts.ai does not answer the fast endpoint as expected, use the async
// endpoint for a while instead of trying the fast one again and again.
const SYNC_RETRY_MS = 2 * 60 * 1000;
let syncDownUntil = 0;

/** True when keyed pieces may use the one-request endpoint. */
export function syncAvailable() {
  return Date.now() >= syncDownUntil;
}

function markSyncDown() {
  syncDownUntil = Date.now() + SYNC_RETRY_MS;
}

// Largest request tts.ai has accepted for each key. When a key has a lower
// per-request cap (for example 500 chars), its "too long" reply lowers the cap
// here, so later pieces go straight to the right size and stay on the fast path.
const keyLimits = new Map();

/** Largest piece to send for this key (or for no key). */
export function keyLimitFor(key) {
  const clean = String(key || "").trim();
  if (!clean) return ANON_LIMIT;
  return keyLimits.get(clean) || KEY_LIMIT;
}

function learnKeyLimit(key, limit) {
  const clean = String(key || "").trim();
  const n = Math.floor(Number(limit) || 0);
  if (!clean || n < 40) return;
  const prev = keyLimits.get(clean) || KEY_LIMIT;
  if (n < prev) keyLimits.set(clean, n);
}

/** Smaller size to retry with after tts.ai says a piece is too long. */
function smallerLimit(chunkLength, err, current) {
  const given = Math.floor(Number(err && err.maxLength) || 0);
  if (given >= 40 && given < chunkLength) return given;
  // Free keys are commonly capped at 500 characters per request. If tts.ai
  // did not send the cap, go to 500 first; halve again only if that is still long.
  if (current > 1000 && chunkLength > 1000) return 500;
  return Math.max(40, Math.floor(chunkLength / 2));
}

/** Only real MP3 bytes count; anything else means "use the other endpoint". */
function looksLikeMp3(buf) {
  if (!buf || buf.length < 200) return false;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true; // "ID3"
  return buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0; // MPEG frame sync
}

async function synthesizeSyncPiece(text, voice, model, key, net) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let res;
    try {
      res = await netFetch(net, SYNC_API, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, input: text, voice, response_format: "mp3" }),
        signal: AbortSignal.timeout(60000),
      });
    } catch (err) {
      if (err && err.kind === "budget") throw err;
      if (attempt === 3) throw withKind(fail(502, "tts.ai could not be reached."), "fallback");
      await sleep(400 * attempt);
      continue;
    }

    if (res.ok) {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (looksLikeMp3(buf)) return buf;
      throw withKind(fail(502, "tts.ai did not send audio on the fast path."), "fallback");
    }

    const body = await res.text().catch(() => "");
    const info = errorInfo(body);
    if (res.status === 429) {
      if (isQuotaText(info)) {
        throw withKind(
          fail(429, "This tts.ai key has no characters left for now.", "Add a new key, or try again later."),
          "key",
          "quota",
        );
      }
      if (attempt < 3) {
        await sleep(retryDelayMs(res) || 500 * attempt);
        continue;
      }
      throw withKind(
        fail(429, "tts.ai is rate limiting this key right now.", "Wait about a minute, then press Continue."),
        "rate",
      );
    }
    if (res.status >= 500 && attempt < 3) {
      await sleep(600 * attempt);
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw withKind(fail(401, "tts.ai rejected this key.", "Check the key, or add another key."), "key", "auth");
    }
    if (res.status === 402) {
      throw withKind(
        fail(402, "This tts.ai key has no characters left.", "Add a new key, or get more characters at tts.ai."),
        "key",
        "quota",
      );
    }
    if (res.status === 413 || ((res.status === 400 || res.status === 422) && isLongText(info))) {
      const err = withKind(fail(400, "tts.ai says this text is too long for one request.", ""), "long");
      err.maxLength = info.maxLength;
      throw err;
    }
    // Any other answer: use the normal async endpoint instead.
    throw withKind(fail(502, `tts.ai answered ${res.status} on the fast path.`), "fallback");
  }
  throw withKind(fail(502, "tts.ai did not answer on the fast path."), "fallback");
}

/* ---------- the async endpoint: submit, poll, download ---------- */

/** How long to wait before each poll. Short text is often ready at the first check. */
export function pollWait(len, polls) {
  if (polls === 0) return Math.min(1400, Math.max(750, Math.round(850 + len * 0.13)));
  if (polls < 4) return 320;
  return Math.min(800, 320 + (polls - 3) * 90);
}

/** How many external fetches one async piece will likely need (submit + polls + download). */
export function asyncFetchCost(len) {
  const generation = 1150 + 0.7 * len;
  let t = 0;
  let polls = 0;
  while (t < generation && polls < 24) {
    t += pollWait(len, polls);
    polls += 1;
  }
  return 2 + Math.max(1, polls);
}

/** Ask tts.ai for one piece of audio and return its MP3 bytes. */
async function synthesizePiece(text, voice, model, key, net) {
  let job = null;

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    let res;
    try {
      res = await netFetch(net, `${API}/v1/tts/`, {
        method: "POST",
        headers: authHeaders(key),
        body: JSON.stringify({ text, voice, model, format: "mp3" }),
        signal: AbortSignal.timeout(60000),
      });
    } catch (err) {
      if (err && err.kind === "budget") throw err;
      if (attempt === 4) throw fail(504, `Could not reach tts.ai: ${err.message}`, "Check the network and try again.");
      await sleep(1000 * attempt);
      continue;
    }

    if (res.ok) {
      const type = res.headers.get("content-type") || "";
      if (/^audio\//i.test(type)) {
        // Some answers come back as the audio file itself, with no job to poll.
        return new Uint8Array(await res.arrayBuffer());
      }
      job = await res.json().catch(() => null);
      break;
    }

    const body = await res.text().catch(() => "");
    if (res.status === 429 && attempt < 3) {
      await sleep(retryDelayMs(res) || 3000 * attempt);
      continue;
    }
    if (res.status >= 500 && attempt < 3) {
      await sleep(1500 * attempt);
      continue;
    }
    throw describeForCaller(apiFail(res.status, body), key);
  }

  if (!job || !(job.uuid || job.result_url || job.url || job.audio_url)) {
    throw fail(502, "tts.ai did not return a job id.", "Try again in a moment.");
  }

  // A repeated text can come back already made, with no polling needed.
  let resultUrl = job.result_url || job.url || job.audio_url || "";
  if (job.status !== "completed" || !resultUrl) {
    const deadline = Date.now() + 180000;
    let polls = 0;

    while (Date.now() < deadline && !resultUrl) {
      await sleep(pollWait(text.length, polls));
      polls += 1;
      let res;
      try {
        res = await netFetch(net, `${API}/v1/speech/results/?uuid=${encodeURIComponent(job.uuid)}`, {
          headers: authHeaders(key, false),
          signal: AbortSignal.timeout(30000),
        });
      } catch (err) {
        if (err && err.kind === "budget") throw err;
        continue;
      }

      if (!res.ok) {
        if (res.status === 404) continue;
        if (res.status === 429) {
          await sleep(1500);
          continue;
        }
        if (res.status >= 500) {
          await sleep(1000);
          continue;
        }
        const body = await res.text().catch(() => "");
        throw describeForCaller(apiFail(res.status, body), key);
      }

      const data = await res.json();
      if (data.status === "completed") {
        resultUrl = data.result_url || data.url || data.audio_url || "";
        break;
      }
      if (data.status === "failed" || data.status === "error") {
        throw fail(
          502,
          `tts.ai could not make this audio${data.error ? `: ${data.error}` : "."}`,
          "Try again, or use a shorter paragraph.",
        );
      }
    }
  }

  if (!resultUrl) throw fail(504, "tts.ai took too long to make this audio.", "Try again in a moment.");

  let file;
  try {
    file = await netFetch(net, resultUrl, { signal: AbortSignal.timeout(60000) });
  } catch (err) {
    if (err && err.kind === "budget") throw err;
    throw fail(504, "Could not download the audio.", "Try again in a moment.");
  }
  if (!file.ok) throw fail(502, `Could not download the audio (${file.status}).`, "Try again in a moment.");

  return new Uint8Array(await file.arrayBuffer());
}

/**
 * Make the MP3 for one piece of text.
 * With a key, first try the one-request endpoint (returns in one fetch).
 * Otherwise (or when that endpoint fails oddly) use submit + poll + download.
 * `net` is the job's shared fetch budget; each external call goes through it.
 */
export async function synthesizeText(text, voice, model, key, net = null, opts = {}) {
  return withSlot(key, async () => {
    const clean = String(text || "").trim();
    const pieces = [];
    let size = 0;
    let chunks = 0;

    const keep = (audio) => {
      pieces.push(audio);
      size += audio.length;
      chunks += 1;
    };

    // 1. Fast path: one request per piece, audio comes back at once. Pieces
    // are split to the largest size tts.ai has accepted for this key.
    const syncOn = Boolean(key && clean && opts.allowSync !== false && syncAvailable());
    let pending = syncOn ? splitText(clean, keyLimitFor(key)) : [];

    while (syncOn && pending.length) {
      const chunk = pending.shift();
      if (!syncAvailable()) {
        pending.unshift(chunk);
        break;
      }
      try {
        keep(await synthesizeSyncPiece(chunk, voice, model, key, net));
      } catch (err) {
        if (!err || err.kind === "budget") throw err;
        if (err.kind === "long") {
          // Shrink this piece and the rest of the queue, then stay on the fast path.
          const limit = smallerLimit(chunk.length, err, keyLimitFor(key));
          learnKeyLimit(key, limit);
          const parts = splitText(chunk, limit);
          if (parts.length > 1) {
            const rest = pending.flatMap((more) => (more.length > limit ? splitText(more, limit) : [more]));
            pending = [...parts, ...rest];
            continue;
          }
          // It cannot be split smaller: let the async path try.
          pending.unshift(chunk);
          break;
        }
        if (err.kind === "fallback") {
          markSyncDown();
          pending.unshift(chunk);
          break;
        }
        throw err;
      }
    }

    // 2. Async path: submit, poll, download. Used without a key and as fallback.
    if (!syncOn || pending.length) {
      if (!pending.length) pending = splitText(clean, key ? keyLimitFor(key) : ANON_LIMIT);
      while (pending.length) {
        const chunk = pending.shift();
        try {
          keep(await synthesizePiece(chunk, voice, model, key, net));
        } catch (err) {
          // If tts.ai says the text is over this key's cap, split it smaller and keep going.
          if (err && err.kind === "long") {
            const limit = smallerLimit(chunk.length, err, key ? keyLimitFor(key) : ANON_LIMIT);
            learnKeyLimit(key, limit);
            const parts = splitText(chunk, limit);
            if (parts.length > 1) {
              const rest = pending.flatMap((more) => (more.length > limit ? splitText(more, limit) : [more]));
              pending = [...parts, ...rest];
              continue;
            }
          }
          throw err;
        }
      }
    }

    const joined = new Uint8Array(size);
    let at = 0;
    for (const piece of pieces) {
      joined.set(piece, at);
      at += piece.length;
    }
    return { audio: joined, chunks };
  });
}

const fmtCount = (n) => Number(n).toLocaleString("en-US");

/** Characters left, from the fields tts.ai puts in its responses. */
function remainingOf(data) {
  if (!data || typeof data !== "object") return null;
  const sources = [data];
  if (data.error && typeof data.error === "object") sources.push(data.error);
  for (const source of sources) {
    for (const field of ["credits_remaining", "characters_remaining", "characters_available", "remaining"]) {
      const value = source[field];
      if (value === undefined || value === null || value === "") continue;
      const n = Number(value);
      if (Number.isFinite(n)) return Math.max(0, Math.round(n));
    }
  }
  return null;
}

/* ---------- the real balance: tts.ai's own account tool ---------- */

// tts.ai's MCP server knows the account behind an API key and accepts the key
// as a Bearer token. Its `get_account` tool returns the plan, billing date and
// characters left. It only reads: no audio is made, so no characters are spent.
export const TTS_MCP_URL = "https://tts.ai/mcp";
const MCP_PROTOCOL = "2025-06-18";
const MCP_CLIENT = { name: "tts-batch-studio", version: "1.0" };

/** JSON-RPC messages in an MCP reply: plain JSON or a text/event-stream. */
function mcpMessages(res, raw) {
  const type = String(res.headers.get("content-type") || "").toLowerCase();
  const messages = [];
  const fromSse = (text) => {
    for (const line of String(text).split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const data = JSON.parse(payload);
        if (Array.isArray(data)) messages.push(...data);
        else messages.push(data);
      } catch {
        /* skip a bad event */
      }
    }
  };
  if (type.includes("text/event-stream")) {
    fromSse(raw);
  } else {
    try {
      const data = JSON.parse(raw);
      if (Array.isArray(data)) messages.push(...data);
      else messages.push(data);
    } catch {
      fromSse(raw);
    }
  }
  return messages.filter((m) => m && typeof m === "object");
}

const normalizeField = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");

// Names tts.ai may use for "characters left", best first. tts.ai calls
// characters "credits" in some places, so both count.
const REMAINING_FIELDS = [
  "charactersremaining",
  "remainingcharacters",
  "charactersleft",
  "leftcharacters",
  "remainingcharacterscount",
  "charactersbalance",
  "characterbalance",
  "charactersavailable",
  "availablecharacters",
  "charsremaining",
  "remainingchars",
  "creditsremaining",
  "remainingcredits",
  "creditsleft",
  "creditsbalance",
  "creditbalance",
  "creditsavailable",
  "availablecredits",
];
const REMAINING_RANK = new Map(REMAINING_FIELDS.map((name, index) => [name, index]));

function toCount(value) {
  if (typeof value === "number") return Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
  if (typeof value === "string" && /^\d[\d,]*$/.test(value.trim())) {
    const n = Number(value.trim().replace(/,/g, ""));
    return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
  }
  return null;
}

/**
 * Pull the characters-left number out of a get_account reply. The reply shape
 * is not fixed, so look at every field name tts.ai may use and at the text too.
 */
export function accountFromResult(result) {
  const found = new Map();
  const loose = [];
  const plans = [];
  let text = "";

  const scan = (value, context, depth, seen) => {
    if (value === null || value === undefined || depth > 8) return;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
        try {
          scan(JSON.parse(trimmed), context, depth + 1, seen);
          return;
        } catch {
          /* plain text, not JSON */
        }
      }
      text += `${value}\n`;
      return;
    }
    if (typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) scan(item, context, depth + 1, seen);
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      const field = normalizeField(key);
      if (typeof item === "string" && ["text", "content", "markdown", "message", "summary"].includes(field)) {
        text += `${item}\n`;
      }
      if (item !== null && typeof item !== "object") {
        const n = toCount(item);
        if (n !== null) {
          if (REMAINING_RANK.has(field) && !found.has(field)) found.set(field, n);
          else if (/character|credit|chars/.test(context) && ["remaining", "left", "available", "balance"].includes(field)) {
            loose.push({ context, value: n });
          }
        }
      }
      if (typeof item === "string" && item.trim() && item.trim().length <= 40) {
        if (["plan", "planname", "tier", "plantier", "subscription", "subscriptionplan"].includes(field)) plans.push(item.trim());
        else if (field === "name" && /plan|subscription|tier/.test(context)) plans.push(item.trim());
      }
      scan(item, `${context} ${field}`.trim(), depth + 1, seen);
    }
  };
  scan(result, "", 0, new Set());

  let remaining = null;
  let best = Infinity;
  for (const [field, value] of found) {
    const rank = REMAINING_RANK.get(field);
    if (rank !== undefined && rank < best) {
      best = rank;
      remaining = value;
    }
  }
  if (remaining === null) {
    const chars = loose.find((item) => /character|chars/.test(item.context));
    const credits = loose.find((item) => /credit/.test(item.context));
    if (chars) remaining = chars.value;
    else if (credits) remaining = credits.value;
  }
  if (remaining === null) {
    const patterns = [
      /(?:characters?|credits?)[\s_-]*(?:remaining|left|available)[\s"':=\-]*([\d][\d,]*)/i,
      /(?:remaining|left|available)[\s_-]*(?:characters?|credits?)[\s"':=\-]*([\d][\d,]*)/i,
      /([\d][\d,]*)\s*(?:characters?|credits?)[\s_-]*(?:remaining|left|available)/i,
    ];
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) {
        const n = toCount(match[1]);
        if (n !== null) {
          remaining = n;
          break;
        }
      }
    }
  }
  let plan = plans[0] || "";
  if (!plan) {
    const match = text.match(/(?:^|[\n.;])\s*(?:plan|tier|subscription)\s*[:\-]\s*([A-Za-z0-9][A-Za-z0-9 _-]{0,39})/i);
    if (match) plan = match[1].trim();
  }
  return { remaining, plan, text: text.trim().replace(/\s+/g, " ").slice(0, 200) };
}

function accountFail(kind, message) {
  return { ok: false, kind, message };
}

/** Ask tts.ai's MCP server for the account behind this key. */
async function fetchTtsAccount(key, doFetch, url) {
  const baseHeaders = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MCP_PROTOCOL,
  };
  const post = async (body, headers = {}) => {
    const res = await doFetch(url, {
      method: "POST",
      headers: { ...baseHeaders, ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const raw = await res.text().catch(() => "");
    return { res, messages: mcpMessages(res, raw) };
  };

  let first;
  try {
    first = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL, capabilities: {}, clientInfo: MCP_CLIENT },
    });
  } catch (err) {
    return accountFail("down", `Could not reach tts.ai (${err.message || err}).`);
  }
  if (first.res.status === 401 || first.res.status === 403) return accountFail("auth", "tts.ai rejected this key.");
  if (first.res.status === 429) return accountFail("rate", "tts.ai is rate limiting checks right now.");
  if (!first.res.ok) return accountFail("down", `tts.ai answered ${first.res.status}.`);

  const session = first.res.headers.get("mcp-session-id");
  const sessionHeaders = session ? { "Mcp-Session-Id": session } : {};
  try {
    await doFetch(url, {
      method: "POST",
      headers: { ...baseHeaders, ...sessionHeaders },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    /* a server may not need this note */
  }

  let call;
  try {
    call = await post(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_account", arguments: {} } },
      sessionHeaders,
    );
  } catch (err) {
    return accountFail("down", `Could not reach tts.ai (${err.message || err}).`);
  }
  if (call.res.status === 401 || call.res.status === 403) return accountFail("auth", "tts.ai rejected this key.");
  if (call.res.status === 429) return accountFail("rate", "tts.ai is rate limiting checks right now.");
  if (!call.res.ok) return accountFail("down", `tts.ai answered ${call.res.status}.`);

  const reply =
    call.messages.find((m) => m.id === 2 && ("result" in m || "error" in m)) ||
    call.messages.find((m) => "result" in m || "error" in m) ||
    null;
  if (!reply) return accountFail("format", "tts.ai sent an answer this site could not read.");
  if (reply.error) {
    const detail = String(reply.error.message || "").trim();
    if (/key|auth|token|unauthor|forbidden|permission/i.test(detail)) return accountFail("auth", "tts.ai rejected this key.");
    return accountFail("format", `tts.ai's account check failed${detail ? `: ${detail}` : "."}`);
  }

  const result = reply.result && typeof reply.result === "object" ? reply.result : {};
  const account = accountFromResult(result);
  if (result.isError) {
    if (/key|auth|token|unauthor|forbidden|permission/i.test(account.text)) return accountFail("auth", "tts.ai rejected this key.");
    return accountFail("format", `tts.ai's account check failed${account.text ? `: ${account.text}` : "."}`);
  }
  if (account.remaining === null) return accountFail("format", "tts.ai did not report the characters left.");
  return { ok: true, remaining: account.remaining, plan: account.plan || "" };
}

/**
 * Old check: make a tiny test line and read the balance from that reply. Used
 * only on a manual check when the account tool did not work. A bad key can
 * look the same as an empty one here, so never claim "0" without tts.ai saying so.
 */
async function probeKey(key, doFetch) {
  const token = Math.random().toString(36).slice(2, 8);
  let res;
  try {
    res = await doFetch(`${API}/v1/tts/`, {
      method: "POST",
      headers: authHeaders(key),
      body: JSON.stringify({ text: `Hi ${token}.`, voice: "am_michael", model: "kokoro", format: "mp3" }),
      signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    return { ok: false, remaining: null, retry: true, message: `Could not reach tts.ai (${err.message || err}).` };
  }

  const raw = await res.text().catch(() => "");
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    /* not JSON */
  }

  if (res.ok) {
    let remaining = remainingOf(data);
    if (remaining === null) {
      for (const field of ["x-credits-remaining", "x-characters-remaining"]) {
        const value = res.headers.get(field);
        if (value !== null && value !== "" && Number.isFinite(Number(value))) {
          remaining = Math.max(0, Math.round(Number(value)));
          break;
        }
      }
    }
    return {
      ok: true,
      remaining,
      retry: false,
      message:
        remaining === null
          ? "The key works. tts.ai did not report the characters left."
          : `The key works. ${fmtCount(remaining)} characters left.`,
    };
  }

  const info = errorInfo(raw);
  const detail = info.message && info.message !== "undefined" ? info.message : "";
  const said = detail ? ` (${detail})` : "";
  const available = remainingOf(data);

  if (res.status === 401 || res.status === 403) {
    return { ok: false, remaining: null, retry: false, message: `tts.ai rejected this key.${said}` };
  }
  if (res.status === 402) {
    if (available !== null && available > 0) {
      return {
        ok: false,
        remaining: available,
        retry: false,
        message: `This key has ${fmtCount(available)} characters left. That is not enough for a test line.`,
      };
    }
    return {
      ok: false,
      remaining: null,
      retry: false,
      message: `tts.ai did not accept this key, or the account has no characters left.${said}`,
    };
  }
  if (res.status === 429) {
    return {
      ok: false,
      remaining: null,
      retry: true,
      message: `tts.ai is rate limiting checks right now. Try again in a minute.${said}`,
    };
  }
  return {
    ok: false,
    remaining: null,
    retry: true,
    message: `tts.ai answered ${res.status}.${detail ? ` ${detail}` : ""}`,
  };
}

/**
 * Check a key and read the real characters left from tts.ai.
 * `remaining` is a number only when tts.ai reported it; otherwise it is null.
 * `retry: true` means the check itself could not run now (not the key's fault).
 * `allowProbe` lets a manual check fall back to a tiny test line when the
 * account tool does not answer in a usable way.
 */
export async function checkKey(key, opts = {}) {
  const clean = String(key || "").trim();
  if (!clean) return { ok: false, remaining: null, retry: false, message: "No key to check." };
  const doFetch = opts.fetch || ((...args) => fetch(...args));
  const url = opts.mcpUrl || TTS_MCP_URL;

  const account = await fetchTtsAccount(clean, doFetch, url);
  if (account.ok) {
    return {
      ok: true,
      remaining: account.remaining,
      plan: account.plan || "",
      message: `The key works. ${fmtCount(account.remaining)} characters left.`,
    };
  }
  if (account.kind === "auth") {
    return { ok: false, remaining: null, retry: false, message: "tts.ai rejected this key. Check the key, or add another key." };
  }
  if (account.kind === "rate") {
    return { ok: false, remaining: null, retry: true, message: "tts.ai is rate limiting checks right now. Try again in a minute." };
  }
  if (account.kind === "format" && opts.allowProbe) {
    return probeKey(clean, doFetch);
  }
  return {
    ok: false,
    remaining: null,
    retry: true,
    message:
      account.kind === "down"
        ? `${account.message} Try again in a minute.`
        : "tts.ai did not report the characters left for this key. Try again in a minute.",
  };
}

const voiceCache = { list: null, at: 0 };

/** List the English Kokoro voices, with a short cache per server process. */
export async function listVoices() {
  if (voiceCache.list && Date.now() - voiceCache.at < 6 * 3600 * 1000) return voiceCache.list;

  try {
    const res = await fetch(`${API}/v1/voices/?model=kokoro&language=en`, {
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();

    const seen = new Set();
    const voices = (data.voices || [])
      .filter((v) => {
        if (!v.id || seen.has(v.id)) return false;
        if (v.model && v.model !== "kokoro") return false;
        return v.language === "en" || String(v.language || "").startsWith("en");
      })
      .map((v) => {
        seen.add(v.id);
        return { id: v.id, name: v.name, gender: v.gender || "neutral" };
      });

    if (!voices.length) throw new Error("empty voice list");
    voiceCache.list = voices;
    voiceCache.at = Date.now();
    return voices;
  } catch {
    return FALLBACK_VOICES;
  }
}
