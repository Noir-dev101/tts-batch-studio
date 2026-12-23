// Cloudflare Worker: serves the static page and the API routes.

import { ANON_CHARS, KEY_CHARS, checkKey, listVoices, synthesizeText } from "../shared/tts.js";
import { Jobs, keyList, lanesFor } from "../shared/jobs.js";
import { D1Store } from "../shared/store-d1.js";
import { MCP_PATH, handleMcp } from "../shared/mcp.js";
import { Power, sleepAfterOf, asleepPayload } from "../shared/power.js";

const JOB_ROUTE = /^\/api\/jobs\/([0-9a-fA-F-]{36})(?:\/(run|cancel|audio\/(\d+)))?$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/** Ordered tts.ai keys from the request, then the server key. */
function keysOf(request, env, url = null) {
  const keys = [];
  const multi = request.headers.get("x-tts-keys");
  if (multi) {
    try {
      const parsed = JSON.parse(multi);
      if (Array.isArray(parsed)) keys.push(...parsed);
    } catch {
      /* ignore a bad header */
    }
  }
  const single = request.headers.get("x-tts-key");
  if (single) keys.push(single);
  const bearer = (request.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (bearer) keys.push(...bearer[1].split(/[\s,;]+/));
  if (url) {
    for (const name of ["keys", "key"]) {
      const value = url.searchParams.get(name);
      if (value) keys.push(...value.split(/[\s,;]+/));
    }
  }
  if (env.TTS_AI_API_KEY) keys.push(String(env.TTS_AI_API_KEY));
  return keyList(keys);
}

function keyOf(request, env) {
  return keysOf(request, env)[0] || "";
}

/**
 * Ask this same Worker to keep working on the job. The `global_fetch_strictly_public`
 * compatibility flag lets this call reach the public route; that new request has
 * its own fetch allowance, so the job goes on with no page open.
 */
function triggerFor(origin) {
  return async (id, keys) => {
    const headers = { "Content-Type": "application/json" };
    const list = keyList(keys);
    if (list.length) headers["x-tts-keys"] = JSON.stringify(list);
    const res = await fetch(`${origin}/api/jobs/${id}/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ auto: true }),
    });
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new Error(text || `The next run did not start (${res.status}).`);
  };
}

function powerFor(env) {
  return new Power(new D1Store(env), { sleepAfter: sleepAfterOf(env.SLEEP_AFTER_MS) });
}

/**
 * A work route calls this before doing work. A normal request wakes a sleeping
 * site: making a request is use. A background job chain passes source = null,
 * because it must not wake a sleeping site (it gets 503 and pauses).
 */
async function gate(power, source = "request") {
  const state = source ? await power.use(source) : await power.heartbeat();
  return state.asleep ? json(asleepPayload(), 503) : null;
}

async function handleTts(request, env) {
  if (request.method !== "POST") return json({ error: "Send a POST request." }, 405);

  const body = await request.json().catch(() => null);
  const text = body && typeof body.text === "string" ? body.text : "";
  if (!text.trim()) return json({ error: "No text in the request." }, 400);
  if (text.length > 200000) return json({ error: "This text is too long. Send it in smaller parts." }, 413);

  const key = keyOf(request, env);
  const voice = typeof body.voice === "string" && body.voice ? body.voice : "am_michael";
  const model = typeof body.model === "string" && body.model ? body.model : "kokoro";

  const { audio, chunks } = await synthesizeText(text.trim(), voice, model, key);

  return new Response(audio, {
    headers: {
      "Content-Type": "audio/mpeg",
      "Content-Length": String(audio.length),
      "X-Chunks": String(chunks),
      "Cache-Control": "no-store",
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    try {
      if (url.pathname === MCP_PATH || url.pathname === `${MCP_PATH}/`) {
        const engine = new Jobs(new D1Store(env));
        return await handleMcp(request, {
          engine,
          keys: keysOf(request, env, url),
          origin: url.origin,
          trigger: triggerFor(url.origin),
          sense: (source) => powerFor(env).use(source),
          waitUntil: (promise) => ctx.waitUntil(promise),
        });
      }

      // Online in every mode: status never wakes the site.
      if (url.pathname === "/api/status" && request.method === "GET") {
        return json(await powerFor(env).snapshot());
      }

      // Wake the site now. The page sends it at boot.
      if (url.pathname === "/api/wake") {
        if (request.method !== "POST") return json({ error: "Send a POST request." }, 405);
        return json(await powerFor(env).use("page"));
      }

      if (url.pathname === "/api/jobs" && request.method === "POST") {
        const blocked = await gate(powerFor(env));
        if (blocked) return blocked;
        const body = await request.json().catch(() => null);
        const engine = new Jobs(new D1Store(env));
        const voice = typeof body?.voice === "string" && body.voice ? body.voice : "am_michael";
        const model = typeof body?.model === "string" && body.model ? body.model : "kokoro";
        const keys = keysOf(request, env);

        const ensured = await engine.ensure({
          parts: body?.parts,
          voice,
          model,
          keyed: keys.length > 0,
          lanes: lanesFor(keys),
        });
        const { created } = ensured;
        let view = ensured.view;
        const startable = created || view.status === "pending" || (view.status === "running" && !view.active);

        if (startable) {
          const started = await engine.start(view.id, keys, {
            trigger: triggerFor(url.origin),
            seeded: created ? { job: ensured.job, rows: ensured.rows, chunks: ensured.chunks } : null,
          });
          ctx.waitUntil(started.pump);
          if (started.view) view = started.view;
        }

        return json({ created, view });
      }

      const match = url.pathname.match(JOB_ROUTE);
      if (match) {
        const id = match[1];
        const action = match[2] || "";
        const engine = new Jobs(new D1Store(env));

        if (!action && request.method === "GET") {
          const view = await engine.view(id);
          return view ? json(view) : json({ error: "Job not found." }, 404);
        }

        if (action === "run" && request.method === "POST") {
          const body = await request.json().catch(() => ({}));
          // A manual run wakes the site. An automatic chain must not.
          const blocked = await gate(powerFor(env), body && body.auto ? null : "request");
          if (blocked) return blocked;
          const started = await engine.start(id, keysOf(request, env), {
            retryFailed: Boolean(body && body.retryFailed),
            auto: Boolean(body && body.auto),
            trigger: triggerFor(url.origin),
          });
          ctx.waitUntil(started.pump);
          const view = started.view;
          return view ? json(view) : json({ error: "Job not found." }, 404);
        }

        if (action === "cancel" && request.method === "POST") {
          const blocked = await gate(powerFor(env));
          if (blocked) return blocked;
          const view = await engine.cancel(id);
          return view ? json(view) : json({ error: "Job not found." }, 404);
        }

        const audio = action.match(/^audio\/(\d+)$/);
        if (audio && request.method === "GET") {
          const store = new D1Store(env);
          await store.init();
          const object = await store.getFile(`${id}/${audio[1]}.mp3`);
          if (!object) return json({ error: "No audio for this paragraph yet." }, 404);

          const headers = { "Content-Type": "audio/mpeg", "Cache-Control": "private, max-age=3600" };
          if (object.size != null) headers["Content-Length"] = String(object.size);
          return new Response(object.body, { headers });
        }

        return json({ error: "Unknown job action." }, 404);
      }

      if (url.pathname === "/api/config") {
        return json({
          serverKey: Boolean(env.TTS_AI_API_KEY),
          anonymousChars: ANON_CHARS,
          keyChars: KEY_CHARS,
        });
      }

      if (url.pathname === "/api/voices") {
        const blocked = await gate(powerFor(env));
        if (blocked) return blocked;
        return json({ voices: await listVoices() });
      }

      if (url.pathname === "/api/key-check") {
        const blocked = await gate(powerFor(env));
        if (blocked) return blocked;
        const key = keyOf(request, env);
        if (!key) return json({ ok: false, remaining: null, retry: false, message: "No key to check." });
        return json(await checkKey(key, { allowProbe: url.searchParams.get("probe") === "1" }));
      }

      if (url.pathname === "/api/tts") {
        const blocked = await gate(powerFor(env));
        if (blocked) return blocked;
        return await handleTts(request, env);
      }

      if (url.pathname.startsWith("/api/")) {
        return json({ error: "Unknown API route." }, 404);
      }
    } catch (err) {
      return json(
        { error: err.message || "Something failed.", hint: err.hint || "" },
        err.status || 500,
      );
    }

    return env.ASSETS.fetch(request);
  },
};
