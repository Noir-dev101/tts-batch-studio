import express from "express";
import { fileURLToPath } from "node:url";
import { ANON_CHARS, KEY_CHARS, checkKey, listVoices, synthesizeText } from "./shared/tts.js";
import { Jobs, keyList, lanesFor } from "./shared/jobs.js";
import { MemoryStore } from "./shared/store-memory.js";
import { MCP_PATH, handleMcp } from "./shared/mcp.js";
import { Power, sleepAfterOf, asleepPayload } from "./shared/power.js";

const PORT = Number(process.env.PORT) || 3000;

const app = express();
const isMcpPath = (path) => path === MCP_PATH || path === `${MCP_PATH}/`;
const jsonParser = express.json({ limit: "4mb" });
app.use((req, res, next) => (isMcpPath(req.path) ? next() : jsonParser(req, res, next)));
app.use(express.static(fileURLToPath(new URL("./public", import.meta.url))));

const store = new MemoryStore();
const engine = new Jobs(store, { synthesize: synthesizeText });
const power = new Power(store, { sleepAfter: sleepAfterOf(process.env.SLEEP_AFTER_MS) });

/**
 * Normal requests wake a sleeping site. A background job chain passes
 * source = null: it must not wake a sleeping site. Returns true after it
 * sends 503 for an asleep site.
 */
async function blockIfAsleep(res, source = "request") {
  const state = source ? await power.use(source) : await power.heartbeat();
  if (!state.asleep) return false;
  res.status(503).json(asleepPayload());
  return true;
}

function jobKeys(req) {
  const keys = [];
  const multi = req.get("x-tts-keys");
  if (multi) {
    try {
      const parsed = JSON.parse(multi);
      if (Array.isArray(parsed)) keys.push(...parsed);
    } catch {
      /* ignore a bad header */
    }
  }
  const single = req.get("x-tts-key");
  if (single) keys.push(single);
  const bearer = (req.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (bearer) keys.push(...bearer[1].split(/[\s,;]+/));
  for (const name of ["keys", "key"]) {
    const value = req.query && typeof req.query[name] === "string" ? req.query[name] : "";
    if (value) keys.push(...value.split(/[\s,;]+/));
  }
  if (process.env.TTS_AI_API_KEY) keys.push(process.env.TTS_AI_API_KEY);
  return keyList(keys);
}

function jobKey(req) {
  return jobKeys(req)[0] || "";
}

function triggerFor(req) {
  const origin = `${req.protocol}://${req.get("host")}`;
  return async (id, keys) => {
    const headers = { "Content-Type": "application/json" };
    const list = keyList(keys);
    if (list.length) headers["x-tts-keys"] = JSON.stringify(list);
    const res = await fetch(`${origin}/api/jobs/${id}/run`, { method: "POST", headers, body: JSON.stringify({ auto: true }) });
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new Error(text || `The next run did not start (${res.status}).`);
  };
}

const route = (fn) => (req, res) => {
  Promise.resolve(fn(req, res)).catch((err) => {
    if (!res.headersSent) {
      res.status(err.status || 500).json({ error: err.message || "Something failed.", hint: err.hint || "" });
    }
  });
};

app.get("/api/status", (_req, res) => {
  power
    .snapshot()
    .then((state) => res.json(state))
    .catch((err) => res.status(500).json({ error: err.message || "Something failed." }));
});

app.post("/api/wake", (_req, res) => {
  power
    .use("page")
    .then((state) => res.json(state))
    .catch((err) => res.status(500).json({ error: err.message || "Something failed." }));
});

app.get("/api/config", (_req, res) => {
  res.json({
    serverKey: Boolean(process.env.TTS_AI_API_KEY),
    anonymousChars: ANON_CHARS,
    keyChars: KEY_CHARS,
  });
});

app.get("/api/voices", async (_req, res) => {
  if (await blockIfAsleep(res)) return;
  res.json({ voices: await listVoices() });
});

app.get("/api/key-check", async (req, res) => {
  if (await blockIfAsleep(res)) return;
  res.set("Cache-Control", "no-store");
  const key = jobKey(req);
  if (!key) {
    res.json({ ok: false, remaining: null, retry: false, message: "No key to check." });
    return;
  }
  res.json(await checkKey(key, { allowProbe: req.query.probe === "1" }));
});

/* ---------- MCP server (Streamable HTTP, JSON-RPC 2.0) ---------- */

app.all(
  MCP_PATH,
  express.text({ type: () => true, limit: "4mb" }),
  route(async (req, res) => {
    const origin = `${req.protocol}://${req.get("host")}`;
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value == null) continue;
      if (["host", "connection", "content-length", "transfer-encoding", "accept-encoding"].includes(name)) continue;
      if (Array.isArray(value)) value.forEach((item) => headers.append(name, item));
      else headers.set(name, String(value));
    }
    const hasBody = !["GET", "HEAD", "DELETE", "OPTIONS"].includes(req.method);
    const payload = typeof req.body === "string" ? req.body : req.body && typeof req.body === "object" ? JSON.stringify(req.body) : "";
    const request = new Request(`${origin}${req.originalUrl}`, {
      method: req.method,
      headers,
      body: hasBody ? payload : undefined,
    });
    const response = await handleMcp(request, {
      engine,
      keys: jobKeys(req),
      origin,
      trigger: triggerFor(req),
      sense: (source) => power.use(source),
      waitUntil: (promise) => {
        Promise.resolve(promise).catch(() => {});
      },
    });
    res.status(response.status);
    response.headers.forEach((value, key) => res.set(key, value));
    res.end(Buffer.from(await response.arrayBuffer()));
  }),
);

/* ---------- background jobs ---------- */

app.post(
  "/api/jobs",
  route(async (req, res) => {
    if (await blockIfAsleep(res)) return;
    const { parts, voice = "am_michael", model = "kokoro" } = req.body || {};
    const keys = jobKeys(req);
    const ensured = await engine.ensure({ parts, voice, model, keyed: keys.length > 0, lanes: lanesFor(keys) });
    const { created } = ensured;
    let view = ensured.view;

    const startable = created || view.status === "pending" || (view.status === "running" && !view.active);
    if (startable) {
      const started = await engine.start(view.id, keys, {
        trigger: triggerFor(req),
        seeded: created ? { job: ensured.job, rows: ensured.rows, chunks: ensured.chunks } : null,
      });
      started.pump.catch(() => {});
      if (started.view) view = started.view;
    }

    res.json({ created, view });
  }),
);

app.get(
  "/api/jobs/:id",
  route(async (req, res) => {
    const view = await engine.view(req.params.id);
    if (!view) return res.status(404).json({ error: "Job not found." });
    res.json(view);
  }),
);

app.post(
  "/api/jobs/:id/run",
  route(async (req, res) => {
    const retryFailed = Boolean(req.body && req.body.retryFailed);
    const auto = Boolean(req.body && req.body.auto);
    if (await blockIfAsleep(res, auto ? null : "request")) return;
    const started = await engine.start(req.params.id, jobKeys(req), { retryFailed, auto, trigger: triggerFor(req) });
    started.pump.catch(() => {});
    const view = started.view;
    if (!view) return res.status(404).json({ error: "Job not found." });
    res.json(view);
  }),
);

app.post(
  "/api/jobs/:id/cancel",
  route(async (req, res) => {
    if (await blockIfAsleep(res)) return;
    const view = await engine.cancel(req.params.id);
    if (!view) return res.status(404).json({ error: "Job not found." });
    res.json(view);
  }),
);

app.get(
  "/api/jobs/:id/audio/:n",
  route(async (req, res) => {
    const data = await store.getFile(`${req.params.id}/${req.params.n}.mp3`);
    if (!data) return res.status(404).json({ error: "No audio for this paragraph yet." });
    const buffer = Buffer.from(data);
    res.set({
      "Content-Type": "audio/mpeg",
      "Content-Length": String(buffer.length),
      "Cache-Control": "private, max-age=3600",
    });
    res.end(buffer);
  }),
);

app.post(
  "/api/tts",
  route(async (req, res) => {
    if (await blockIfAsleep(res)) return;
    const { text, voice = "am_michael", model = "kokoro" } = req.body || {};

    if (typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "No text in the request." });
    }
    if (text.length > 200000) {
      return res.status(413).json({ error: "This text is too long. Send it in smaller parts." });
    }

    const { audio, chunks } = await synthesizeText(text.trim(), voice, model, jobKey(req));
    res.set({
      "Content-Type": "audio/mpeg",
      "Content-Length": String(audio.length),
      "X-Chunks": String(chunks),
      "Cache-Control": "no-store",
    });
    res.end(audio);
  }),
);

app.listen(PORT, "0.0.0.0", () => {
  console.log(`TTS Batch Studio (local dev) on http://localhost:${PORT}`);
});
