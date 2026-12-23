// D1 + R2 storage for background jobs (Cloudflare Worker).

let schemaPromise = null;

function ensureSchema(db) {
  if (!schemaPromise) {
    schemaPromise = db
      .batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS jobs (
          id TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL,
          voice TEXT NOT NULL,
          model TEXT NOT NULL,
          status TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          lease_until INTEGER NOT NULL DEFAULT 0,
          lease_token TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS jobs_fingerprint ON jobs (fingerprint)"),
        db.prepare("CREATE INDEX IF NOT EXISTS jobs_created ON jobs (created_at)"),
        db.prepare("CREATE INDEX IF NOT EXISTS jobs_status_lease ON jobs (status, lease_until)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS parts (
          job_id TEXT NOT NULL,
          n INTEGER NOT NULL,
          text TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          error TEXT NOT NULL DEFAULT '',
          attempts INTEGER NOT NULL DEFAULT 0,
          file_key TEXT,
          pieces INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (job_id, n)
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS parts_job_status ON parts (job_id, status, n)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS chunks (
          job_id TEXT NOT NULL,
          n INTEGER NOT NULL,
          c INTEGER NOT NULL,
          text TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          error TEXT NOT NULL DEFAULT '',
          attempts INTEGER NOT NULL DEFAULT 0,
          file_key TEXT,
          key_label TEXT NOT NULL DEFAULT '',
          pieces INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (job_id, n, c)
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS chunks_job_status ON chunks (job_id, status, n, c)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS app_state (
          id INTEGER PRIMARY KEY,
          mode TEXT NOT NULL DEFAULT 'asleep',
          last_active INTEGER NOT NULL DEFAULT 0,
          asleep_since INTEGER NOT NULL DEFAULT 0,
          wakes INTEGER NOT NULL DEFAULT 0,
          last_wake_source TEXT NOT NULL DEFAULT '',
          last_wake_at INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0
        )`),
      ])
      .then(() =>
        // Older databases were made before key_state existed. Add it once; a
        // second try only says the column is already there.
        db
          .prepare("ALTER TABLE jobs ADD COLUMN key_state TEXT NOT NULL DEFAULT ''")
          .run()
          .catch(() => {}),
      )
      .then(() =>
        db
          .prepare("ALTER TABLE jobs ADD COLUMN lease_token TEXT NOT NULL DEFAULT ''")
          .run()
          .catch(() => {}),
      )
      .then(() =>
        db
          .prepare("ALTER TABLE parts ADD COLUMN pieces INTEGER NOT NULL DEFAULT 0")
          .run()
          .catch(() => {}),
      )
      .then(() =>
        db
          .prepare("ALTER TABLE chunks ADD COLUMN pieces INTEGER NOT NULL DEFAULT 0")
          .run()
          .catch(() => {}),
      )
      .catch((err) => {
        schemaPromise = null;
        throw err;
      });
  }
  return schemaPromise;
}

export class D1Store {
  constructor(env) {
    this.db = env.DB;
    this.files = env.FILES;
  }

  async init() {
    await ensureSchema(this.db);
  }

  async job(id) {
    return this.db.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first();
  }

  async jobByFingerprint(fingerprint) {
    return this.db
      .prepare("SELECT * FROM jobs WHERE fingerprint = ? ORDER BY created_at DESC LIMIT 1")
      .bind(fingerprint)
      .first();
  }

  /** Job row, part rows and piece rows in one database round trip. */
  async viewData(id) {
    const [jobRes, partsRes, chunksRes] = await this.db.batch([
      this.db.prepare("SELECT * FROM jobs WHERE id = ?").bind(id),
      this.db.prepare("SELECT * FROM parts WHERE job_id = ? ORDER BY n").bind(id),
      this.db.prepare("SELECT * FROM chunks WHERE job_id = ? ORDER BY n, c").bind(id),
    ]);
    const job = jobRes && jobRes.results && jobRes.results[0] ? jobRes.results[0] : null;
    return {
      job,
      parts: (partsRes && partsRes.results) || [],
      chunks: (chunksRes && chunksRes.results) || [],
    };
  }

  async insertJob(job, parts, chunks = []) {
    const statements = [
      this.db
        .prepare(
          "INSERT INTO jobs (id, fingerprint, voice, model, status, note, key_state, lease_until, lease_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(job.id, job.fingerprint, job.voice, job.model, job.status, job.note || "", job.key_state || "", job.lease_until, job.lease_token || "", job.created_at, job.updated_at),
      ...parts.map((part) =>
        this.db
          .prepare(
            "INSERT INTO parts (job_id, n, text, status, error, attempts, file_key, pieces, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(job.id, part.n, part.text, part.status, part.error, part.attempts, part.file_key, part.pieces || 0, part.updated_at),
      ),
      ...chunks.map((chunk) =>
        this.db
          .prepare(
            "INSERT INTO chunks (job_id, n, c, text, status, error, attempts, file_key, key_label, pieces, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(job.id, chunk.n, chunk.c, chunk.text, chunk.status, chunk.error, chunk.attempts, chunk.file_key, chunk.key_label, chunk.pieces || 0, chunk.updated_at),
      ),
    ];
    await this.db.batch(statements);
  }

  async parts(jobId) {
    const { results } = await this.db.prepare("SELECT * FROM parts WHERE job_id = ? ORDER BY n").bind(jobId).all();
    return results || [];
  }

  async chunks(jobId) {
    const { results } = await this.db.prepare("SELECT * FROM chunks WHERE job_id = ? ORDER BY n, c").bind(jobId).all();
    return results || [];
  }

  async partChunks(jobId, n) {
    const { results } = await this.db
      .prepare("SELECT * FROM chunks WHERE job_id = ? AND n = ? ORDER BY c")
      .bind(jobId, n)
      .all();
    return results || [];
  }

  async unfinishedParts(jobId) {
    const { results } = await this.db
      .prepare("SELECT n, status, error FROM parts WHERE job_id = ? AND status IN ('pending', 'working') ORDER BY n")
      .bind(jobId)
      .all();
    return results || [];
  }

  async partsWithoutChunks(jobId) {
    const { results } = await this.db
      .prepare(
        "SELECT p.n, p.text, p.status FROM parts p WHERE p.job_id = ? AND p.status != 'done' AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.job_id = p.job_id AND c.n = p.n) ORDER BY p.n",
      )
      .bind(jobId)
      .all();
    return results || [];
  }

  async insertChunks(jobId, rows) {
    if (!rows.length) return;
    await this.db.batch(
      rows.map((chunk) =>
        this.db
          .prepare(
            "INSERT INTO chunks (job_id, n, c, text, status, error, attempts, file_key, key_label, pieces, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(jobId, chunk.n, chunk.c, chunk.text, chunk.status, chunk.error, chunk.attempts, chunk.file_key, chunk.key_label, chunk.pieces || 0, chunk.updated_at),
      ),
    );
  }

  async setPart(jobId, n, fields) {
    const allowed = ["status", "error", "attempts", "file_key", "pieces", "updated_at"];
    const sets = [];
    const values = [];
    for (const key of allowed) {
      if (key in fields) {
        sets.push(`${key} = ?`);
        values.push(fields[key]);
      }
    }
    if (!sets.length) return;
    await this.db
      .prepare(`UPDATE parts SET ${sets.join(", ")} WHERE job_id = ? AND n = ?`)
      .bind(...values, jobId, n)
      .run();
  }

  async setChunk(jobId, n, c, fields) {
    const allowed = ["status", "error", "attempts", "file_key", "key_label", "updated_at"];
    const sets = [];
    const values = [];
    for (const key of allowed) {
      if (key in fields) {
        sets.push(`${key} = ?`);
        values.push(fields[key]);
      }
    }
    if (!sets.length) return;
    await this.db
      .prepare(`UPDATE chunks SET ${sets.join(", ")} WHERE job_id = ? AND n = ? AND c = ?`)
      .bind(...values, jobId, n, c)
      .run();
  }

  /** Pick the next pending piece and mark it working (with its key label) in one safe step. */
  async claimNextChunk(jobId, at, label = "") {
    const now = at || Date.now();
    // One statement claims the piece and returns it. If the database does not
    // support RETURNING, fall back to the old select-then-update loop below.
    if (!this._noReturning) {
      try {
        const { results } = await this.db
          .prepare(
            "UPDATE chunks SET status = 'working', error = '', key_label = ?, updated_at = ? " +
              "WHERE job_id = ? AND status = 'pending' AND (n, c) = (" +
              "SELECT c.n, c.c FROM chunks c JOIN parts p ON p.job_id = c.job_id AND p.n = c.n " +
              "WHERE c.job_id = ? AND c.status = 'pending' AND p.status IN ('pending', 'working') " +
              "ORDER BY c.n, c.c LIMIT 1) " +
              "RETURNING n, c, text, attempts, pieces",
          )
          .bind(label || "", now, jobId, jobId)
          .all();
        const row = results && results[0];
        return row
          ? { n: row.n, c: row.c, text: row.text, attempts: row.attempts, pieces: Number(row.pieces) || 0 }
          : null;
      } catch {
        this._noReturning = true;
      }
    }
    for (let tries = 0; tries < 25; tries += 1) {
      const chunk = await this.db
        .prepare(
          "SELECT c.n, c.c, c.text, c.attempts, p.pieces AS pieces FROM chunks c JOIN parts p ON p.job_id = c.job_id AND p.n = c.n WHERE c.job_id = ? AND c.status = 'pending' AND p.status IN ('pending', 'working') ORDER BY c.n, c.c LIMIT 1",
        )
        .bind(jobId)
        .first();
      if (!chunk) return null;
      const res = await this.db
        .prepare(
          "UPDATE chunks SET status = 'working', error = '', key_label = ?, updated_at = ? WHERE job_id = ? AND n = ? AND c = ? AND status = 'pending'",
        )
        .bind(label || "", now, jobId, chunk.n, chunk.c)
        .run();
      if (res.meta && res.meta.changes) {
        return { n: chunk.n, c: chunk.c, text: chunk.text, attempts: chunk.attempts, pieces: Number(chunk.pieces) || 0 };
      }
    }
    return null;
  }

  async setJob(id, fields) {
    const sets = [];
    const values = [];
    if ("status" in fields) {
      sets.push("status = ?");
      values.push(fields.status);
    }
    if ("note" in fields) {
      sets.push("note = ?");
      values.push(fields.note || "");
    }
    if ("key_state" in fields) {
      sets.push("key_state = ?");
      values.push(fields.key_state || "");
    }
    sets.push("lease_until = 0");
    sets.push("updated_at = ?");
    values.push(Date.now());
    await this.db
      .prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`)
      .bind(...values, id)
      .run();
  }

  async setJobKeyState(id, text) {
    await this.db
      .prepare("UPDATE jobs SET key_state = ?, updated_at = ? WHERE id = ?")
      .bind(text || "", Date.now(), id)
      .run();
  }

  async takeLease(id, until) {
    const now = Date.now();
    // A unique token marks this lease. The same batch resets stale working
    // rows only when this lease was really taken, so an active run is safe.
    const token = crypto.randomUUID();
    const guard = "EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status = 'running' AND lease_token = ?)";
    const [res] = await this.db.batch([
      this.db
        .prepare(
          "UPDATE jobs SET status = 'running', lease_until = ?, lease_token = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'running') AND lease_until <= ?",
        )
        .bind(until, token, now, id, now),
      this.db.prepare(`UPDATE parts SET status = 'pending' WHERE job_id = ? AND status = 'working' AND ${guard}`).bind(id, id, token),
      this.db.prepare(`UPDATE chunks SET status = 'pending', key_label = '' WHERE job_id = ? AND status = 'working' AND ${guard}`).bind(id, id, token),
    ]);
    return Boolean(res && res.meta && res.meta.changes);
  }

  async renewLease(id, until) {
    await this.db
      .prepare("UPDATE jobs SET lease_until = ?, updated_at = ? WHERE id = ? AND status = 'running'")
      .bind(until, Date.now(), id)
      .run();
  }

  async releaseLease(id) {
    await this.db.prepare("UPDATE jobs SET lease_until = 0, lease_token = '', updated_at = ? WHERE id = ?").bind(Date.now(), id).run();
  }

  async retryFailed(id) {
    const [res] = await this.db.batch([
      this.db
        .prepare("UPDATE parts SET status = 'pending', error = '', attempts = 0 WHERE job_id = ? AND status = 'error'")
        .bind(id),
      this.db
        .prepare("UPDATE chunks SET status = 'pending', error = '', attempts = 0 WHERE job_id = ? AND status = 'error'")
        .bind(id),
    ]);
    return Boolean(res && res.meta && res.meta.changes);
  }

  async putFile(key, bytes) {
    await this.files.put(key, bytes, { httpMetadata: { contentType: "audio/mpeg" } });
  }

  async getFile(key) {
    return this.files.get(key);
  }

  /* ---------- power state (awake / asleep) ---------- */

  async powerGet() {
    return this.db.prepare("SELECT * FROM app_state WHERE id = 1").first();
  }

  async powerCreate(at) {
    await this.db
      .prepare(
        "INSERT OR IGNORE INTO app_state (id, mode, last_active, asleep_since, wakes, last_wake_source, last_wake_at, updated_at) VALUES (1, 'asleep', 0, ?, 0, '', 0, ?)",
      )
      .bind(at, at)
      .run();
  }

  async powerSave(row) {
    await this.db
      .prepare(
        "UPDATE app_state SET mode = ?, last_active = ?, asleep_since = ?, wakes = ?, last_wake_source = ?, last_wake_at = ?, updated_at = ? WHERE id = 1",
      )
      .bind(
        row.mode,
        row.last_active || 0,
        row.asleep_since || 0,
        row.wakes || 0,
        row.last_wake_source || "",
        row.last_wake_at || 0,
        row.updated_at || 0,
      )
      .run();
  }

  async hasActiveJob(at) {
    const now = at || Date.now();
    const row = await this.db
      .prepare("SELECT 1 AS busy FROM jobs WHERE status = 'running' AND lease_until > ? LIMIT 1")
      .bind(now)
      .first();
    return Boolean(row);
  }

  async cleanup(cutoff) {
    const { results } = await this.db.prepare("SELECT id FROM jobs WHERE created_at < ? LIMIT 10").bind(cutoff).all();
    for (const row of results || []) {
      const keys = [];
      const { results: partFiles } = await this.db
        .prepare("SELECT file_key FROM parts WHERE job_id = ? AND file_key IS NOT NULL")
        .bind(row.id)
        .all();
      for (const file of partFiles || []) if (file.file_key) keys.push(file.file_key);
      const { results: chunkFiles } = await this.db
        .prepare("SELECT file_key FROM chunks WHERE job_id = ? AND file_key IS NOT NULL")
        .bind(row.id)
        .all();
      for (const file of chunkFiles || []) if (file.file_key) keys.push(file.file_key);
      if (keys.length && this.files) {
        try {
          await this.files.delete(keys);
        } catch {
          /* ignore */
        }
      }
      await this.db.batch([
        this.db.prepare("DELETE FROM chunks WHERE job_id = ?").bind(row.id),
        this.db.prepare("DELETE FROM parts WHERE job_id = ?").bind(row.id),
        this.db.prepare("DELETE FROM jobs WHERE id = ?").bind(row.id),
      ]);
    }
  }
}
