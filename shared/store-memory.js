// In-memory storage for local dev (server.js). Same methods as D1Store.

export class MemoryStore {
  constructor() {
    this.jobs = new Map();
    this.partRows = new Map();
    this.chunkRows = new Map();
    this.files = new Map();
    this.power = null;
  }

  async init() {}

  async job(id) {
    return this.jobs.get(id) || null;
  }

  async jobByFingerprint(fingerprint) {
    let best = null;
    for (const job of this.jobs.values()) {
      if (job.fingerprint === fingerprint && (!best || job.created_at > best.created_at)) best = job;
    }
    return best;
  }

  async viewData(id) {
    const job = await this.job(id);
    if (!job) return { job: null, parts: [], chunks: [] };
    return { job, parts: await this.parts(id), chunks: await this.chunks(id) };
  }

  async insertJob(job, parts, chunks = []) {
    this.jobs.set(job.id, { key_state: "", ...job });
    const map = new Map();
    for (const part of parts) map.set(part.n, { ...part, job_id: job.id });
    this.partRows.set(job.id, map);
    const cmap = new Map();
    for (const chunk of chunks || []) cmap.set(`${chunk.n}:${chunk.c}`, { ...chunk, job_id: job.id });
    this.chunkRows.set(job.id, cmap);
  }

  async parts(jobId) {
    const map = this.partRows.get(jobId);
    if (!map) return [];
    return [...map.values()].sort((a, b) => a.n - b.n).map((part) => ({ ...part }));
  }

  async chunks(jobId) {
    const map = this.chunkRows.get(jobId);
    if (!map) return [];
    return [...map.values()].sort((a, b) => a.n - b.n || a.c - b.c).map((chunk) => ({ ...chunk }));
  }

  async partChunks(jobId, n) {
    const map = this.chunkRows.get(jobId);
    if (!map) return [];
    return [...map.values()]
      .filter((chunk) => chunk.n === n)
      .sort((a, b) => a.c - b.c)
      .map((chunk) => ({ ...chunk }));
  }

  async unfinishedParts(jobId) {
    const map = this.partRows.get(jobId);
    if (!map) return [];
    return [...map.values()]
      .filter((part) => part.status === "pending" || part.status === "working")
      .sort((a, b) => a.n - b.n)
      .map((part) => ({ n: part.n, status: part.status, error: part.error }));
  }

  async partsWithoutChunks(jobId) {
    const map = this.partRows.get(jobId);
    if (!map) return [];
    const cmap = this.chunkRows.get(jobId);
    const have = new Set();
    if (cmap) for (const chunk of cmap.values()) have.add(chunk.n);
    return [...map.values()]
      .filter((part) => part.status !== "done" && !have.has(part.n))
      .sort((a, b) => a.n - b.n)
      .map((part) => ({ n: part.n, text: part.text, status: part.status }));
  }

  async insertChunks(jobId, rows) {
    let map = this.chunkRows.get(jobId);
    if (!map) {
      map = new Map();
      this.chunkRows.set(jobId, map);
    }
    for (const row of rows) map.set(`${row.n}:${row.c}`, { ...row, job_id: jobId });
  }

  async setPart(jobId, n, fields) {
    const map = this.partRows.get(jobId);
    if (!map || !map.has(n)) return;
    Object.assign(map.get(n), fields);
  }

  async setChunk(jobId, n, c, fields) {
    const map = this.chunkRows.get(jobId);
    const chunk = map && map.get(`${n}:${c}`);
    if (!chunk) return;
    Object.assign(chunk, fields);
  }

  async claimNextChunk(jobId, at, label = "") {
    const cmap = this.chunkRows.get(jobId);
    const pmap = this.partRows.get(jobId);
    if (!cmap || !pmap) return null;
    const chunk = [...cmap.values()]
      .sort((a, b) => a.n - b.n || a.c - b.c)
      .find((item) => {
        if (item.status !== "pending") return false;
        const part = pmap.get(item.n);
        return part && (part.status === "pending" || part.status === "working");
      });
    if (!chunk) return null;
    chunk.status = "working";
    chunk.error = "";
    chunk.key_label = label || "";
    chunk.updated_at = at || Date.now();
    const part = pmap.get(chunk.n);
    return {
      n: chunk.n,
      c: chunk.c,
      text: chunk.text,
      attempts: chunk.attempts,
      pieces: Number(chunk.pieces) || Number((part && part.pieces) || 0),
    };
  }

  async setJob(id, fields) {
    const job = this.jobs.get(id);
    if (!job) return;
    if ("status" in fields) job.status = fields.status;
    if ("note" in fields) job.note = fields.note || "";
    if ("key_state" in fields) job.key_state = fields.key_state || "";
    job.lease_until = 0;
    job.updated_at = Date.now();
  }

  async setJobKeyState(id, text) {
    const job = this.jobs.get(id);
    if (!job) return;
    job.key_state = text || "";
    job.updated_at = Date.now();
  }

  async takeLease(id, until) {
    const job = this.jobs.get(id);
    const now = Date.now();
    if (!job || (job.status !== "pending" && job.status !== "running") || job.lease_until > now) return false;
    job.status = "running";
    job.lease_until = until;
    job.updated_at = now;
    const pmap = this.partRows.get(id);
    if (pmap) {
      for (const part of pmap.values()) {
        if (part.status === "working") part.status = "pending";
      }
    }
    const cmap = this.chunkRows.get(id);
    if (cmap) {
      for (const chunk of cmap.values()) {
        if (chunk.status === "working") {
          chunk.status = "pending";
          chunk.key_label = "";
        }
      }
    }
    return true;
  }

  async renewLease(id, until) {
    const job = this.jobs.get(id);
    if (job && job.status === "running") {
      job.lease_until = until;
      job.updated_at = Date.now();
    }
  }

  async releaseLease(id) {
    const job = this.jobs.get(id);
    if (job) {
      job.lease_until = 0;
      job.updated_at = Date.now();
    }
  }

  async retryFailed(id) {
    let changed = false;
    const pmap = this.partRows.get(id);
    if (pmap) {
      for (const part of pmap.values()) {
        if (part.status === "error") {
          part.status = "pending";
          part.error = "";
          part.attempts = 0;
          changed = true;
        }
      }
    }
    const cmap = this.chunkRows.get(id);
    if (cmap) {
      for (const chunk of cmap.values()) {
        if (chunk.status === "error") {
          chunk.status = "pending";
          chunk.error = "";
          chunk.attempts = 0;
        }
      }
    }
    return changed;
  }

  async putFile(key, bytes) {
    this.files.set(key, bytes);
  }

  async getFile(key) {
    return this.files.get(key) || null;
  }

  /* ---------- power state (awake / asleep) ---------- */

  async powerGet() {
    return this.power ? { ...this.power } : null;
  }

  async powerCreate(at) {
    if (this.power) return;
    this.power = {
      id: 1,
      mode: "asleep",
      last_active: 0,
      asleep_since: at,
      wakes: 0,
      last_wake_source: "",
      last_wake_at: 0,
      updated_at: at,
    };
  }

  async powerSave(row) {
    this.power = { ...row, id: 1 };
  }

  async hasActiveJob(at) {
    const now = at || Date.now();
    for (const job of this.jobs.values()) {
      if (job.status === "running" && (job.lease_until || 0) > now) return true;
    }
    return false;
  }

  async cleanup(cutoff) {
    for (const [id, job] of [...this.jobs]) {
      if (job.created_at < cutoff) {
        this.jobs.delete(id);
        this.partRows.delete(id);
        this.chunkRows.delete(id);
        for (const key of [...this.files.keys()]) {
          if (key.startsWith(`${id}/`)) this.files.delete(key);
        }
      }
    }
  }
}
