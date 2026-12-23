// Power state of the site: "awake" (all functions on) or "asleep".
//
// The site stays online all the time. When nobody uses it for 30 minutes it
// goes to sleep: the page, MP3 downloads, status and the MCP sensor stay on,
// but the work functions (making audio, voices, key checks, running jobs) wait
// until the site wakes.
//
// These wake the site and turn everything on:
//   - any request to /mcp (an MCP client is connecting or trying to use it),
//     whatever the HTTP method or body
//   - POST /api/wake (the pages send it when they open)
//   - any normal work request (making audio, voices, key checks, job start,
//     cancel, or a manual job run)
//
// Background job chains (POST /api/jobs/:id/run with auto: true) do not wake
// a sleeping site: the job pauses as resumable and waits for the next request.
//
// The state lives in the store (D1 table app_state in the Worker, memory in
// local dev) so every request sees the same mode.

export const SLEEP_AFTER_MS = 30 * 60 * 1000;
// Do not write last_active on every call; once every 15 s is enough.
export const ACTIVE_TOUCH_MS = 15 * 1000;

export const ASLEEP_ERROR = "The app is asleep.";
export const ASLEEP_HINT =
  "It stays online, but its work functions are off. Send a request, or connect to /mcp, to turn everything on.";

/** Idle time before sleep: an env value in milliseconds, or the default (30 min). */
export function sleepAfterOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1000 ? Math.floor(n) : SLEEP_AFTER_MS;
}

/** Body for a work request that arrives while the site is asleep. */
export function asleepPayload() {
  return {
    error: ASLEEP_ERROR,
    asleep: true,
    mode: "asleep",
    online: true,
    hint: ASLEEP_HINT,
  };
}

export class Power {
  constructor(store, options = {}) {
    this.store = store;
    this.now = options.now || (() => Date.now());
    this.sleepAfter = sleepAfterOf(options.sleepAfter);
  }

  async init() {
    await this.store.init();
  }

  _view(row) {
    const asleep = row.mode === "asleep";
    return {
      online: true,
      mode: asleep ? "asleep" : "awake",
      asleep,
      sleepAfterSeconds: Math.round(this.sleepAfter / 1000),
      lastActiveAt: row.last_active || 0,
      asleepSince: asleep ? row.asleep_since || 0 : 0,
      wakes: row.wakes || 0,
      lastWakeSource: row.last_wake_source || "",
      lastWakeAt: row.last_wake_at || 0,
      woken: false,
    };
  }

  async _row(now) {
    await this.init();
    let row = await this.store.powerGet();
    if (!row) {
      // A site that was never used starts asleep: online, work functions off.
      await this.store.powerCreate(now);
      row = await this.store.powerGet();
    }
    return row;
  }

  async _sleep(row, now) {
    const next = {
      ...row,
      mode: "asleep",
      asleep_since: (row.last_active || 0) + this.sleepAfter,
      updated_at: now,
    };
    await this.store.powerSave(next);
    return this._view(next);
  }

  async _touch(row, now) {
    const next = { ...row, last_active: now, updated_at: now };
    await this.store.powerSave(next);
    return this._view(next);
  }

  async _wake(row, source, now) {
    const next = {
      ...row,
      mode: "awake",
      last_active: now,
      asleep_since: 0,
      wakes: (row.wakes || 0) + 1,
      last_wake_source: String(source || "page"),
      last_wake_at: now,
      updated_at: now,
    };
    await this.store.powerSave(next);
    const view = this._view(next);
    view.woken = true;
    return view;
  }

  /** Read the state. An idle, awake site flips to asleep here. Never wakes. */
  async snapshot() {
    const now = this.now();
    const row = await this._row(now);
    if (row.mode !== "awake") return this._view(row);
    if (now - (row.last_active || 0) < this.sleepAfter) return this._view(row);
    if (await this.store.hasActiveJob(now)) return this._touch(row, now);
    return this._sleep(row, now);
  }

  /**
   * Keep an awake site awake, but never wake a sleeping site. Background job
   * chains use this. Check `.asleep` on the result.
   */
  async heartbeat() {
    const now = this.now();
    const row = await this._row(now);
    if (row.mode !== "awake") return this._view(row);
    const idleFor = now - (row.last_active || 0);
    if (idleFor >= this.sleepAfter) {
      // A job that is still working keeps the site awake.
      if (!(await this.store.hasActiveJob(now))) return this._sleep(row, now);
      return this._touch(row, now);
    }
    if (idleFor >= ACTIVE_TOUCH_MS) return this._touch(row, now);
    return this._view(row);
  }

  /** A request or sensor fired: wake the site (or keep it awake) and turn everything on. */
  async use(source = "page") {
    const now = this.now();
    const row = await this._row(now);
    if (row.mode === "asleep") return this._wake(row, source, now);
    const idleFor = now - (row.last_active || 0);
    if (idleFor >= this.sleepAfter && !(await this.store.hasActiveJob(now))) {
      // It was idle long enough to be asleep already.
      return this._wake({ ...row, asleep_since: (row.last_active || 0) + this.sleepAfter }, source, now);
    }
    if (idleFor >= ACTIVE_TOUCH_MS) return this._touch(row, now);
    return this._view(row);
  }
}
