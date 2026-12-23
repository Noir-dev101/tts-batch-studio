// Background jobs: one job is one batch of paragraphs.
// The server makes each MP3, saves it, and keeps going after the page closes.
//
// Work units are pieces ("chunks") of a paragraph. Every tts.ai key gets two
// lanes, and an anonymous run gets two lanes too. All lanes take pieces from
// one shared queue, so keys work at the same time: on different paragraphs,
// and on the same long paragraph too. When one key runs out, the other keys
// keep going and finish the rest, including the rest of the paragraph it was
// making.
//
// A Worker invocation on the free plan can make 50 fetches to other servers.
// Each run counts its fetches, stops taking new pieces in time, and then calls
// itself to start the next run with a fresh allowance. That way a job keeps
// going with no page open, with far fewer handoffs.

import {
  synthesizeText,
  splitText,
  fail,
  KEY_LIMIT,
  ANON_LIMIT,
  syncAvailable,
  asyncFetchCost,
  keyLimitFor,
} from "./tts.js";

export const PUMP_BUDGET_MS = 18000;
export const LEASE_MS = 30000;
export const MAX_PARTS = 1000;
export const MAX_TOTAL_CHARS = 200000;
export const KEEP_MS = 7 * 24 * 3600 * 1000;
export const MAX_ATTEMPTS = 3;
export const MAX_LANES = 12;
export const LANES_PER_KEY = 2;
export const ANON_LANES = 2;
export const MAX_KEYS_PER_PUMP = MAX_LANES / LANES_PER_KEY;
export const MIN_PIECE_CHARS = 200;

// Fetch budget for one run. A free Worker invocation may make 50 external
// fetches. 42 are kept for audio work; the rest leave room for calling the
// next run and for redirects.
export const WORK_FETCHES = 42;
export const ADMIT_FETCHES = 40;

export const PAUSE_NOTE = "The server paused here. Press Continue to finish the rest.";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Turn one key or a list of keys into an ordered list. An empty list means anonymous. */
export function keyList(keys) {
  const list = (Array.isArray(keys) ? keys : [keys])
    .map((key) => String(key ?? "").trim())
    .filter(Boolean);
  return [...new Set(list)];
}

/** Short label for a key: the same mask the page shows. It is never the full key. */
export function labelOf(key) {
  const clean = String(key || "").trim();
  if (!clean) return "free";
  if (clean.length <= 4) return `…${clean.slice(-1)}`;
  if (clean.length <= 10) return `${clean.slice(0, 2)}…${clean.slice(-2)}`;
  return `${clean.slice(0, 5)}…${clean.slice(-4)}`;
}

/** Lanes for this run: two per key (up to the lane cap), or two for anonymous. */
export function lanePool(keys) {
  const list = keyList(keys);
  if (!list.length) return Array.from({ length: ANON_LANES }, () => "");
  const pool = [];
  for (const key of list.slice(0, MAX_KEYS_PER_PUMP)) {
    for (let i = 0; i < LANES_PER_KEY; i += 1) pool.push(key);
  }
  return pool.slice(0, MAX_LANES);
}

/** How many lanes a run with these keys will have. */
export function lanesFor(keys) {
  return lanePool(keys).length;
}

/**
 * Size of one piece when a job is made. Keyed jobs split into one wave of
 * pieces per lane, so every lane gets about the same amount of text and long
 * paragraphs finish on all keys at the same time. Anonymous jobs use the
 * anonymous per-request cap.
 */
export function chunkSizeFor(texts, { keyed = false, lanes = ANON_LANES } = {}) {
  if (!keyed) return ANON_LIMIT;
  const total = texts.reduce((sum, text) => sum + String(text || "").length, 0);
  if (!total) return MIN_PIECE_CHARS;
  const count = Math.max(1, lanes);
  const waves = Math.max(1, Math.ceil(total / (count * KEY_LIMIT)));
  const want = Math.ceil(total / (count * waves));
  return Math.min(KEY_LIMIT, Math.max(MIN_PIECE_CHARS, want));
}

async function fingerprintOf(parts, voice, model) {
  const data = new TextEncoder().encode(`${voice}\n${model}\n${parts.join("\n\u0001")}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const unique = (list) => [...new Set(list)];

/** Bytes of a saved file, from R2 (Worker) or the memory map (tests). */
async function fileBytes(store, key) {
  const file = await store.getFile(key);
  if (!file) return null;
  if (file instanceof Uint8Array) return file;
  if (typeof file.arrayBuffer === "function") return new Uint8Array(await file.arrayBuffer());
  if (file.body) return new Uint8Array(await new Response(file.body).arrayBuffer());
  return null;
}

/** Calls to outside servers (tts.ai, audio download) for one run, with a cap. */
function makeNet() {
  return {
    used: 0,
    fetches: 0,
    admit(cost) {
      if (this.used + cost > ADMIT_FETCHES) return false;
      this.used += cost;
      return true;
    },
    refund(cost, spent) {
      this.used = Math.max(0, this.used - Math.max(0, cost - spent));
    },
    async fetch(url, init) {
      if (this.fetches >= WORK_FETCHES) {
        const err = new Error("This run used all its fetches.");
        err.kind = "budget";
        throw err;
      }
      this.fetches += 1;
      return fetch(url, init);
    },
  };
}

/** Note shown when no key can make audio right now. */
function keyNote(stats) {
  if (stats.anonymous) {
    return stats.quota
      ? "The free tts.ai limit for this server is used up. Add your tts.ai key below, then press Continue."
      : "tts.ai could not make the audio without a key. Add your tts.ai key below, then press Continue.";
  }
  const many = stats.total > 1;
  if (stats.quota && !stats.auth) {
    return many
      ? "All keys were tried. They have no characters left. Add a new key, then press Continue."
      : "This tts.ai key has no characters left. Add a new key, then press Continue.";
  }
  if (stats.auth && !stats.quota) {
    return many
      ? "All keys were tried. tts.ai rejected them. Check your keys, then press Continue."
      : "tts.ai rejected this key. Check the key, then press Continue.";
  }
  return "All keys were tried. Add a working key, then press Continue.";
}

function rateNote(count, anonymous) {
  if (anonymous) return "tts.ai is rate limiting this server right now. Wait about a minute, then press Continue.";
  return count > 1
    ? "tts.ai is rate limiting your keys right now. Wait about a minute, then press Continue."
    : "tts.ai is rate limiting this key right now. Wait about a minute, then press Continue.";
}

export class Jobs {
  constructor(store, options = {}) {
    this.store = store;
    this.synthesize = options.synthesize || synthesizeText;
    this.now = options.now || (() => Date.now());
    this.ready = null;
  }

  init() {
    if (!this.ready) {
      this.ready = this.store.init().catch((err) => {
        this.ready = null;
        throw err;
      });
    }
    return this.ready;
  }

  /** Find the job for this text and voice, or make a new one. */
  async ensure({ parts, voice = "am_michael", model = "kokoro", keyed = false, lanes = ANON_LANES } = {}) {
    await this.init();

    const texts = (Array.isArray(parts) ? parts : []).map((text) => String(text ?? "").trim()).filter(Boolean);
    if (!texts.length) throw fail(400, "No paragraphs in the request.");
    if (texts.length > MAX_PARTS) throw fail(413, `Too many paragraphs (${texts.length}). The limit is ${MAX_PARTS}.`);

    const total = texts.reduce((sum, text) => sum + text.length, 0);
    if (total > MAX_TOTAL_CHARS) throw fail(413, `This text is too long (${total} characters). The limit is ${MAX_TOTAL_CHARS}.`);

    const fingerprint = await fingerprintOf(texts, voice, model);
    let job = await this.store.jobByFingerprint(fingerprint);
    let created = false;
    let rows = null;
    let chunks = null;

    if (!job) {
      const at = this.now();
      job = {
        id: crypto.randomUUID(),
        fingerprint,
        voice,
        model,
        status: "pending",
        note: "",
        key_state: "",
        lease_until: 0,
        created_at: at,
        updated_at: at,
      };
      // Each paragraph becomes one or more pieces.
      const size = chunkSizeFor(texts, { keyed, lanes });
      const plan = texts.map((text) => splitText(text, size));
      rows = texts.map((text, index) => ({
        n: index + 1,
        text,
        status: "pending",
        error: "",
        attempts: 0,
        file_key: null,
        pieces: plan[index].length,
        updated_at: at,
      }));
      chunks = [];
      plan.forEach((pieces, index) => {
        pieces.forEach((piece, c) => {
          chunks.push({
            n: index + 1,
            c,
            text: piece,
            status: "pending",
            error: "",
            attempts: 0,
            file_key: null,
            key_label: "",
            pieces: plan[index].length,
            updated_at: at,
          });
        });
      });
      await this.store.insertJob(job, rows, chunks);
      created = true;
      try {
        await this.store.cleanup(at - KEEP_MS);
      } catch {
        /* cleanup is not critical */
      }
    }

    if (created) {
      // Show the rows we just made; no extra database read is needed.
      return { created, view: this._viewOf(job, rows, chunks), job, rows, chunks };
    }
    return { created, view: await this.view(job.id) };
  }

  async view(id) {
    await this.init();
    if (typeof this.store.viewData === "function") {
      const data = await this.store.viewData(id);
      if (!data || !data.job) return null;
      return this._viewOf(data.job, data.parts || [], data.chunks || []);
    }
    const job = await this.store.job(id);
    if (!job) return null;
    const [rows, chunkRows] = await Promise.all([this.store.parts(id), this.store.chunks(id)]);
    return this._viewOf(job, rows, chunkRows);
  }

  /** Build the page's view of a job from its job row, part rows and piece rows. */
  _viewOf(job, rows, chunkRows) {
    const now = this.now();
    const running = job.status === "running" && (job.lease_until || 0) > now;

    const byPart = new Map();
    for (const chunk of chunkRows) {
      if (!byPart.has(chunk.n)) byPart.set(chunk.n, []);
      byPart.get(chunk.n).push(chunk);
    }

    const parts = rows.map((row) => {
      const mine = byPart.get(row.n) || [];
      const workingKeys = unique(mine.filter((c) => c.status === "working").map((c) => c.key_label || "free"));
      const usedKeys = unique(mine.filter((c) => c.status === "done").map((c) => c.key_label || "free"));
      const doneChunks = mine.filter((c) => c.status === "done").length;
      const allDone = mine.length > 0 && doneChunks === mine.length;
      const bad = mine.find((c) => c.status === "error");

      let status = row.status;
      if (status !== "done" && status !== "error") {
        if (workingKeys.length) status = "working";
        else if (bad && mine.every((c) => c.status === "done" || c.status === "error")) status = "error";
        else if (allDone) status = "working"; // pieces are ready; the file is being joined
        else status = "pending";
      }
      if (!running && status === "working") status = "pending";

      return {
        n: row.n,
        status,
        error: row.error || (bad && bad.error) || "",
        v: row.updated_at || job.updated_at || 0,
        working: status === "working" ? workingKeys : [],
        keys: usedKeys,
        chunks: mine.length,
        chunksDone: doneChunks,
      };
    });

    let keyStates = {};
    if (job.key_state) {
      try {
        keyStates = JSON.parse(job.key_state) || {};
      } catch {
        keyStates = {};
      }
    }

    const note = job.note || "";
    return {
      id: job.id,
      status: job.status,
      note,
      resumable: job.status === "paused" && note.startsWith("The server paused here."),
      voice: job.voice,
      active: running,
      total: parts.length,
      done: parts.filter((p) => p.status === "done").length,
      failed: parts.filter((p) => p.status === "error").length,
      parts,
      keyStates,
      updatedAt: job.updated_at,
    };
  }

  /** Start or continue a job. `keys` is an ordered list of tts.ai keys that work together. */
  async start(id, keys, { retryFailed = false, trigger = null, auto = false, seeded = null } = {}) {
    await this.init();
    // A brand-new job was just saved by ensure(); skip reading it back again.
    const canSeed = Boolean(
      seeded && seeded.job && seeded.job.id === id && !retryFailed && seeded.job.status === "pending" && !seeded.job.key_state,
    );
    let job = canSeed ? seeded.job : await this.store.job(id);
    if (!job) return { view: null, pump: Promise.resolve() };

    if (retryFailed) {
      const changed = await this.store.retryFailed(id);
      if (changed) await this.store.setJob(id, { status: "pending", note: "", key_state: "" });
      job = await this.store.job(id);
      if (!job) return { view: null, pump: Promise.resolve() };
    }

    let pump = Promise.resolve();
    let view = null;

    if (job.status !== "done") {
      if (job.status === "paused") {
        // A user action (Continue / Generate): start with fresh key labels.
        await this.store.setJob(id, { status: "pending", note: "", key_state: "" });
        job = { ...job, status: "pending", note: "", key_state: "" };
      } else if (!auto && job.status === "pending" && job.key_state) {
        await this.store.setJob(id, { status: "pending", note: job.note || "", key_state: "" });
        job = { ...job, key_state: "" };
      }
      const until = this.now() + LEASE_MS;
      const leased = await this.store.takeLease(id, until);
      if (leased) {
        pump = this._pump(id, keyList(keys), trigger);
        if (canSeed) {
          // New job: show the rows we just made. The next poll shows real progress.
          view = this._viewOf({ ...job, status: "running", lease_until: until, updated_at: this.now() }, seeded.rows, seeded.chunks);
        }
      }
    }

    if (!view) view = await this.view(id);
    return { view, pump };
  }

  async cancel(id) {
    await this.init();
    const job = await this.store.job(id);
    if (!job) return null;
    if (job.status !== "done") {
      await this.store.setJob(id, { status: "paused", note: "You stopped this run." });
    }
    return this.view(id);
  }

  /** Give older jobs (made before pieces were added) their pieces. */
  async _ensureChunks(id, opts = {}) {
    const missing = await this.store.partsWithoutChunks(id);
    if (!missing.length) return;
    const at = this.now();
    const size = chunkSizeFor(missing.map((part) => part.text), opts);
    const rows = [];
    for (const part of missing) {
      const pieces = splitText(part.text, size);
      pieces.forEach((text, c) => {
        rows.push({ n: part.n, c, text, status: "pending", error: "", attempts: 0, file_key: null, key_label: "", pieces: pieces.length, updated_at: at });
      });
      await this.store.setPart(id, part.n, { pieces: pieces.length });
    }
    if (rows.length) await this.store.insertChunks(id, rows);
  }

  /** Join the finished pieces of one paragraph into the final MP3. */
  async _joinPart(id, n, chunks) {
    // Read all saved pieces at the same time.
    const keys = chunks.map((chunk) => chunk.file_key || `${id}/${n}.${chunk.c}.mp3`);
    const found = await Promise.all(keys.map((key) => fileBytes(this.store, key)));
    const missing = [];
    const pieces = [];
    let size = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      const bytes = found[i];
      if (!bytes) {
        missing.push(chunks[i]);
        continue;
      }
      pieces.push(bytes);
      size += bytes.length;
    }
    if (missing.length) {
      // Saved pieces are gone; make them again.
      await Promise.all(
        missing.map((chunk) =>
          this.store
            .setChunk(id, n, chunk.c, { status: "pending", error: "", file_key: null, key_label: "", updated_at: this.now() })
            .catch(() => {}),
        ),
      );
      return false;
    }
    const joined = new Uint8Array(size);
    let at = 0;
    for (const piece of pieces) {
      joined.set(piece, at);
      at += piece.length;
    }
    const fileKey = `${id}/${n}.mp3`;
    await this.store.putFile(fileKey, joined);
    await this.store.setPart(id, n, { status: "done", error: "", file_key: fileKey, attempts: 1, updated_at: this.now() });
    return true;
  }

  /** Mark parts whose pieces all failed as failed, and join parts whose pieces are all done. */
  async _settle(id) {
    const unfinished = await this.store.unfinishedParts(id);
    for (const part of unfinished) {
      const chunks = await this.store.partChunks(id, part.n);
      if (!chunks.length) continue;
      const bad = chunks.find((c) => c.status === "error");
      if (bad) {
        await this.store.setPart(id, part.n, { status: "error", error: bad.error || "Could not make this file.", updated_at: this.now() });
      } else if (chunks.every((c) => c.status === "done")) {
        await this._joinPart(id, part.n, chunks);
      }
    }
  }

  /** Save what one key is doing for the page (quota / auth / rate). */
  async _noteState(id, states, label, value) {
    const prev = states[label] || "";
    if (value) {
      if (prev === value) return;
      states[label] = value;
    } else {
      if (!prev) return;
      delete states[label];
    }
    try {
      await this.store.setJobKeyState(id, Object.keys(states).length ? JSON.stringify(states) : "");
    } catch {
      /* the key labels are only for the page */
    }
  }

  /**
   * Make audio for pending pieces. Each key gets two lanes; all lanes take
   * pieces from one queue. A key that runs out stops its own lanes only.
   * The run stops taking new pieces before its fetch allowance is spent, then
   * calls `trigger` so a new run with a fresh allowance picks up the rest.
   */
  async _pump(id, keys, trigger) {
    const started = this.now();
    const pool = lanePool(keys);
    const labels = pool.map((key) => labelOf(key));
    const alive = new Set(pool.map((_, index) => index));
    const deadKeys = new Set();
    const counted = { quota: new Set(), auth: new Set(), rate: new Set() };
    const reason = new Map();
    const keyed = pool.some((key) => key);
    const stats = { total: keyList(keys).length || 1, anonymous: !keyed };
    const states = {};
    const net = makeNet();
    const useSync = keyed && syncAvailable();

    try {
      const first = await this.store.job(id);
      if (!first) return;
      if (first.key_state) {
        try {
          Object.assign(states, JSON.parse(first.key_state) || {});
        } catch {
          /* ignore bad state */
        }
      }
      await this._ensureChunks(id, { keyed, lanes: pool.length });
    } catch {
      /* lanes handle any storage problem on their own */
    }

    // Keep the job lease fresh while lanes wait on tts.ai.
    const heartbeat = setInterval(() => {
      this.store.renewLease(id, this.now() + LEASE_MS).catch(() => {});
    }, 8000);

    const lane = async (index) => {
      const key = pool[index];
      const label = labels[index];
      for (;;) {
        if (this.now() - started > PUMP_BUDGET_MS) {
          reason.set(index, "budget");
          return;
        }
        if (key && deadKeys.has(label)) {
          alive.delete(index);
          reason.set(index, "dead");
          return;
        }

        const job = await this.store.job(id);
        if (!job || job.status !== "running") {
          reason.set(index, "stopped");
          return;
        }

        const chunk = await this.store.claimNextChunk(id, this.now(), label);
        if (!chunk) {
          reason.set(index, "nopart");
          return;
        }

        const syncMode = useSync && Boolean(key) && syncAvailable();
        // Count the fetches this piece will really need after splitting it to
        // the key's known request cap. The heartbeat keeps the lease fresh.
        const limit = key ? keyLimitFor(key) : ANON_LIMIT;
        const subPieces = splitText(String(chunk.text || ""), limit);
        const cost = syncMode
          ? subPieces.length
          : subPieces.reduce((sum, part) => sum + asyncFetchCost(part.length), 0);
        if (!net.admit(cost)) {
          // Put the piece back untouched; the next run will take it.
          await this.store.setChunk(id, chunk.n, chunk.c, { status: "pending", error: "", key_label: "", updated_at: this.now() }).catch(() => {});
          reason.set(index, "budget");
          return;
        }
        const before = net.fetches;

        try {
          const { audio } = await this.synthesize(chunk.text, job.voice, job.model, key, net, { allowSync: syncMode });
          net.refund(cost, net.fetches - before);

          if (chunk.pieces === 1) {
            // This piece is the whole paragraph: save it as the final file.
            const fileKey = `${id}/${chunk.n}.mp3`;
            await this.store.putFile(fileKey, audio);
            await this.store.setChunk(id, chunk.n, chunk.c, {
              status: "done",
              error: "",
              file_key: fileKey,
              key_label: label,
              attempts: (chunk.attempts || 0) + 1,
              updated_at: this.now(),
            });
            await this.store.setPart(id, chunk.n, { status: "done", error: "", file_key: fileKey, attempts: 1, updated_at: this.now() });
          } else {
            const pieceKey = `${id}/${chunk.n}.${chunk.c}.mp3`;
            await this.store.putFile(pieceKey, audio);
            await this.store.setChunk(id, chunk.n, chunk.c, {
              status: "done",
              error: "",
              file_key: pieceKey,
              key_label: label,
              attempts: (chunk.attempts || 0) + 1,
              updated_at: this.now(),
            });
            // When every piece of a paragraph is ready, join them into one MP3.
            const mine = await this.store.partChunks(id, chunk.n);
            if (mine.length && mine.every((c) => c.status === "done")) {
              await this._joinPart(id, chunk.n, mine);
            }
          }
          if (key) await this._noteState(id, states, label, "");
        } catch (err) {
          net.refund(cost, net.fetches - before);
          const kind = (err && err.kind) || "server";

          if (kind === "budget") {
            // This run used all its fetches. Put the piece back for the next run.
            await this.store.setChunk(id, chunk.n, chunk.c, { status: "pending", error: "", key_label: "", updated_at: this.now() }).catch(() => {});
            reason.set(index, "budget");
            return;
          }

          if (kind === "key" || kind === "rate") {
            // Put the piece back so another key (or a later run) can make it.
            await this.store.setChunk(id, chunk.n, chunk.c, { status: "pending", error: "", key_label: "", updated_at: this.now() }).catch(() => {});
            if (kind === "key") {
              deadKeys.add(label);
              alive.delete(index);
              const bucket = err.reason === "auth" ? counted.auth : counted.quota;
              bucket.add(label);
              reason.set(index, "dead");
              if (key) await this._noteState(id, states, label, err.reason === "auth" ? "auth" : "quota");
            } else {
              counted.rate.add(label);
              reason.set(index, "rate");
              if (key) await this._noteState(id, states, label, "rate");
            }
            return;
          }

          // A problem with this piece or with tts.ai in general: try it again.
          const message = err && err.hint ? `${err.message} ${err.hint}` : (err && err.message) || "Something failed.";
          const attempts = (chunk.attempts || 0) + 1;
          const final = attempts >= MAX_ATTEMPTS;
          await this.store.setChunk(id, chunk.n, chunk.c, {
            status: final ? "error" : "pending",
            error: final ? message : "",
            key_label: final ? label : "",
            attempts,
            updated_at: this.now(),
          });
          if (final) {
            await this.store.setPart(id, chunk.n, { status: "error", error: message, updated_at: this.now() });
          } else {
            await sleep(400);
          }
        }

        // If the fast key path stopped working mid-run, take no new pieces in
        // this run; the next run will use the async path from the start.
        if (key && useSync && !syncAvailable()) {
          reason.set(index, "budget");
          return;
        }
      }
    };

    try {
      await Promise.all(pool.map((_, index) => lane(index).catch(() => {})));
    } finally {
      clearInterval(heartbeat);
      try {
        await this._settle(id);
        const job = await this.store.job(id);
        if (job && job.status === "running") {
          // A lane that ran out of pieces before its key was marked dead must
          // not keep that key in the job.
          for (const index of [...alive]) {
            if (pool[index] && deadKeys.has(labels[index])) alive.delete(index);
          }
          const left = await this.store.unfinishedParts(id);
          if (!left.length) {
            await this.store.setJob(id, { status: "done", note: "" });
          } else if (alive.size === 0) {
            await this.store.setJob(id, {
              status: "paused",
              note: keyNote({ total: stats.total, anonymous: stats.anonymous, quota: counted.quota.size, auth: counted.auth.size }),
            });
          } else if ([...alive].every((index) => reason.get(index) === "rate")) {
            await this.store.setJob(id, { status: "paused", note: rateNote(Math.max(1, counted.rate.size), stats.anonymous) });
          } else {
            await this.store.releaseLease(id);
            if (trigger) {
              const aliveKeys = keyList(pool.filter((key, index) => key && alive.has(index)));
              // Keys over the lane cap wait their turn on the next run.
              const next = keys.length ? [...keys.slice(MAX_KEYS_PER_PUMP), ...aliveKeys] : [];
              let handedOff = true;
              try {
                await trigger(id, next);
              } catch {
                handedOff = false;
              }
              if (!handedOff) {
                await this.store.setJob(id, { status: "paused", note: PAUSE_NOTE }).catch(() => {});
              }
            }
          }
        }
      } catch {
        /* leave the lease to expire; the page starts the job again on the next poll */
      }
    }
  }
}
