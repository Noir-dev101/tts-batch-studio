// MCP server for TTS Batch Studio.
// One endpoint (/mcp) uses the MCP Streamable HTTP transport and answers with
// plain JSON (no SSE stream is needed).
//
// It speaks both MCP protocol eras:
//   - modern 2026-07-28: no handshake. Every request carries its version and
//     client info in params._meta and in HTTP headers.
//   - legacy 2025-11-25 and earlier: initialize handshake, then JSON-RPC calls.
//
// Tools: make_audio, get_job, get_audio, list_voices, cancel_job.

import { keyList, lanesFor } from "./jobs.js";
import { listVoices } from "./tts.js";

export const MCP_PATH = "/mcp";
export const MODERN_VERSIONS = ["2026-07-28"];
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const PROTOCOL_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];

const SERVER_INFO = { name: "tts-batch-studio", version: "1.0.0" };
const SERVER_META = { "io.modelcontextprotocol/serverInfo": SERVER_INFO };
const MAX_WAIT_SECONDS = 25;
// Keep tool results small enough for MCP clients and the Worker memory limit.
const MAX_EMBED_BYTES = 4 * 1024 * 1024;
const MAX_AUDIO_BYTES = 6 * 1024 * 1024;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const INSTRUCTIONS =
  "TTS Batch Studio makes speech with tts.ai. Use make_audio to turn text into MP3 files, one per paragraph, named 1.mp3, 2.mp3, and so on. Numbered paragraphs like (1) ... (2) ... start new files; without numbers, blank lines split paragraphs. make_audio waits up to about 20 seconds and returns download links. If the job is not done, call get_job with its jobId to wait for the rest. get_audio returns one MP3 as audio content. list_voices shows voice ids (default am_michael). Jobs run on the server and are kept for 7 days. Optional: send a tts.ai key in the Authorization header (Bearer sk-...) or add ?key=... to the URL; with no key the free server limit applies. The site stays online. When nobody uses it for 30 minutes it sleeps (work functions off); any request or MCP connection wakes it.";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, x-tts-key, x-tts-keys, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID",
  "Access-Control-Expose-Headers": "MCP-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

export const TOOLS = [
  {
    name: "make_audio",
    title: "Make audio from text",
    description:
      "Turn text into MP3 speech with tts.ai. Numbered paragraphs like (1) ... (2) ... (or [1] ..., 1. ...) become one file per paragraph: 1.mp3, 2.mp3, and so on. Without numbers, blank lines split the paragraphs. The job runs on the server and keeps going after this call returns. It waits up to waitSeconds for the files, then returns their download links.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "The text to speak. Use numbered paragraphs or blank lines.",
        },
        parts: {
          type: "array",
          items: { type: "string" },
          description: "Optional: the paragraphs as a list, one MP3 per item. Use this instead of text.",
        },
        voice: {
          type: "string",
          description: "Voice id from list_voices. Default: am_michael.",
        },
        model: {
          type: "string",
          description: "tts.ai model. Default: kokoro.",
        },
        waitSeconds: {
          type: "integer",
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: "How long to wait for the files before returning. 0 returns right away. Default: 20.",
        },
        includeAudio: {
          type: "boolean",
          description: "If true, add the finished MP3 files to the result as audio content (when they fit, under 4 MB in total). Default: false.",
        },
        retryFailed: {
          type: "boolean",
          description: "If true, try paragraphs that failed before again. Default: false.",
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "get_job",
    title: "Check a job and wait for its files",
    description:
      "Show the status and download links for a job made by make_audio. It waits up to waitSeconds for the job to finish, and starts the next run when the job paused only to hand off. Jobs are saved for 7 days.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "The job id returned by make_audio." },
        waitSeconds: {
          type: "integer",
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: "How long to wait for the job to finish before returning. 0 checks once. Default: 15.",
        },
        includeAudio: {
          type: "boolean",
          description: "If true, add finished MP3 files to the result as audio content (under 4 MB in total). Default: false.",
        },
      },
      required: ["jobId"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "get_audio",
    title: "Get one MP3",
    description:
      "Return one finished MP3 from a job as audio content (base64) plus a download link. Call get_job first if the paragraph may not be ready yet.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "The job id returned by make_audio." },
        n: { type: "integer", minimum: 1, description: "Paragraph number: 1 for 1.mp3, 2 for 2.mp3, and so on." },
      },
      required: ["jobId", "n"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "list_voices",
    title: "List voices",
    description: "List the English Kokoro voices you can use with make_audio.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "cancel_job",
    title: "Stop a job",
    description:
      "Stop a running job. Files that are ready stay saved. Call make_audio with the same text to continue later.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "The job id to stop." },
      },
      required: ["jobId"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

/* ---------- text parsing (same as public/lib.js) ---------- */

const MARKER = /(?:^|\n)[ \t]*(?:\((\d{1,4})\)|\[(\d{1,4})\]|(\d{1,4})[.)])[ \t]+/g;

function stripNumber(text) {
  return text
    .replace(/^[ \t]*(?:\(\d{1,4}\)|\[\d{1,4}\]|\d{1,4}[.)])[ \t]+/, "")
    .trim();
}

/** Split text into paragraphs. Numbered markers like "(1)" win; else blank lines split. */
export function parseParts(raw) {
  const text = String(raw || "").replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").trim();
  if (!text) return [];

  const marks = [];
  MARKER.lastIndex = 0;
  let match;
  while ((match = MARKER.exec(text)) !== null) {
    marks.push({ start: match.index, bodyStart: match.index + match[0].length });
  }

  if (marks.length >= 2) {
    const parts = [];
    for (let i = 0; i < marks.length; i += 1) {
      const end = i + 1 < marks.length ? marks[i + 1].start : text.length;
      const body = text.slice(marks[i].bodyStart, end).trim();
      if (body) parts.push(body);
    }
    if (parts.length) return parts;
  }

  return text
    .split(/\n\s*\n+/)
    .map((block) => stripNumber(block.trim()))
    .filter(Boolean);
}

/* ---------- helpers ---------- */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function messageOf(err, fallback) {
  if (err && err.hint) return `${err.message} ${err.hint}`;
  return (err && err.message) || fallback;
}

function waitSecondsOf(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(MAX_WAIT_SECONDS, n));
}

function jobIdOf(args) {
  const id = typeof args.jobId === "string" ? args.jobId.trim() : "";
  return UUID_RE.test(id) ? id : "";
}

function audioUrl(origin, jobId, n) {
  return `${origin}/api/jobs/${jobId}/audio/${n}`;
}

function toolError(text) {
  return { content: [{ type: "text", text }], isError: true };
}

function toBase64(bytes) {
  if (bytes && typeof bytes.toBase64 === "function") return bytes.toBase64();
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

/** Bytes of a saved file, from R2 (Worker) or the memory map (tests). */
async function fileBytes(file) {
  if (!file) return null;
  if (file instanceof Uint8Array) return file;
  if (typeof file.arrayBuffer === "function") return new Uint8Array(await file.arrayBuffer());
  if (file.body) return new Uint8Array(await new Response(file.body).arrayBuffer());
  return null;
}

/* ---------- jobs: start, wait, describe ---------- */

async function startJob(engine, id, keys, ctx, opts = {}) {
  const { pump } = await engine.start(id, keys, { trigger: ctx.trigger, ...opts });
  ctx.waitUntil(pump);
}

async function continueJob(engine, id, keys, ctx) {
  try {
    await startJob(engine, id, keys, ctx, { auto: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait for a job to finish, up to waitSeconds. While waiting it keeps the job
 * moving: a resumable pause is continued, and a job with no active run is
 * started again. A pause that needs a user action (key, quota, rate) stops
 * the wait at once.
 */
async function waitForJob(engine, id, keys, ctx, waitSeconds) {
  const seconds = Math.max(0, Math.min(MAX_WAIT_SECONDS, Number(waitSeconds) || 0));
  let view = await engine.view(id);
  if (!view || seconds <= 0 || view.status === "done") return view;

  const deadline = Date.now() + seconds * 1000;
  let idle = 0;
  while (view && view.status !== "done") {
    if (view.status === "paused") {
      if (!view.resumable) break;
      idle = 0;
      await continueJob(engine, id, keys, ctx);
    } else if (!view.active) {
      // Give a chained run a moment to take the lease before starting one.
      idle += 1;
      if (idle >= 2) {
        idle = 0;
        await continueJob(engine, id, keys, ctx);
      }
    } else {
      idle = 0;
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(300, left));
    view = await engine.view(id);
  }
  return view;
}

async function jobToolResult(view, ctx, { includeAudio = false } = {}) {
  if (!view) return toolError("Job not found.");
  const files = view.parts.map((part) => ({
    n: part.n,
    name: `${part.n}.mp3`,
    status: part.status,
    url: part.status === "done" ? audioUrl(ctx.origin, view.id, part.n) : "",
    error: part.error || "",
    working: part.working || [],
    keys: part.keys || [],
    chunks: part.chunks || 0,
    chunksDone: part.chunksDone || 0,
  }));

  const lines = [];
  lines.push(`Job ${view.id}: ${view.status}${view.note ? ` (${view.note})` : ""}.`);
  lines.push(
    `Voice: ${view.voice}. Ready: ${view.done} of ${view.total}${view.failed ? `, failed: ${view.failed}` : ""}.`,
  );
  for (const file of files) {
    if (file.status === "done") {
      lines.push(`${file.name}: ${file.url}`);
    } else if (file.status === "error") {
      lines.push(`${file.name}: failed${file.error ? ` — ${file.error}` : ""}`);
    } else {
      const who = file.working && file.working.length ? ` (${file.working.join(", ")})` : "";
      lines.push(`${file.name}: ${file.status}${who}`);
    }
  }
  if (view.status === "running" || view.status === "pending") {
    lines.push(`Still working. Call get_job with jobId "${view.id}" to wait for the rest.`);
  } else if (view.status === "paused") {
    lines.push(
      view.resumable
        ? `Call get_job with jobId "${view.id}" to continue.`
        : "To try again, call make_audio again with the same text and a working key.",
    );
  }

  const content = [{ type: "text", text: lines.join("\n") }];
  if (includeAudio && view.done > 0) {
    const blocks = [];
    let total = 0;
    let tooBig = false;
    for (const file of files) {
      if (file.status !== "done") continue;
      const bytes = await fileBytes(await ctx.engine.store.getFile(`${view.id}/${file.n}.mp3`));
      if (!bytes) continue;
      total += bytes.length;
      if (total > MAX_EMBED_BYTES) {
        tooBig = true;
        break;
      }
      blocks.push({ type: "audio", data: toBase64(bytes), mimeType: "audio/mpeg" });
    }
    if (blocks.length) {
      content.push(...blocks);
    } else if (tooBig) {
      content.push({
        type: "text",
        text: `The audio is over ${Math.round(MAX_EMBED_BYTES / (1024 * 1024))} MB, so it is not included here. Use the links, or call get_audio for one file.`,
      });
    }
  }

  return {
    content,
    structuredContent: {
      jobId: view.id,
      status: view.status,
      note: view.note || "",
      resumable: Boolean(view.resumable),
      voice: view.voice,
      total: view.total,
      done: view.done,
      failed: view.failed,
      files,
      keyStates: view.keyStates || {},
    },
  };
}

/* ---------- tool calls ---------- */

async function runTool(name, args, ctx) {
  const engine = ctx.engine;
  const keys = keyList(ctx.keys || []);

  if (name === "make_audio") {
    const voice = typeof args.voice === "string" && args.voice.trim() ? args.voice.trim() : "am_michael";
    const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : "kokoro";
    let texts = [];
    if (Array.isArray(args.parts)) {
      texts = args.parts.map((item) => String(item ?? "").trim()).filter(Boolean);
    } else if (typeof args.text === "string") {
      texts = parseParts(args.text);
    }
    if (!texts.length) {
      return toolError("Give the text to speak in `text`, or a list of paragraphs in `parts`.");
    }
    const waitSeconds = waitSecondsOf(args.waitSeconds, 20);
    const includeAudio = args.includeAudio === true;
    const retryFailed = args.retryFailed === true;

    let ensured;
    try {
      ensured = await engine.ensure({
        parts: texts,
        voice,
        model,
        keyed: keys.length > 0,
        lanes: lanesFor(keys),
      });
    } catch (err) {
      return toolError(messageOf(err, "Could not make the job."));
    }

    const id = ensured.view.id;
    const active = ensured.view.status === "running" && ensured.view.active;
    const needsRun = !active && (ensured.view.status !== "done" || retryFailed);
    if (needsRun) {
      try {
        await startJob(engine, id, keys, ctx, { retryFailed });
      } catch (err) {
        return toolError(messageOf(err, "Could not start the job."));
      }
    }

    const view = await waitForJob(engine, id, keys, ctx, waitSeconds);
    return jobToolResult(view || ensured.view, ctx, { includeAudio });
  }

  if (name === "get_job") {
    const jobId = jobIdOf(args);
    if (!jobId) return toolError("`jobId` must be the job id from make_audio (a UUID).");
    const waitSeconds = waitSecondsOf(args.waitSeconds, 15);
    const includeAudio = args.includeAudio === true;
    let view = await engine.view(jobId);
    if (!view) return toolError(`Job ${jobId} was not found.`);
    view = await waitForJob(engine, jobId, keys, ctx, waitSeconds);
    return jobToolResult(view || (await engine.view(jobId)), ctx, { includeAudio });
  }

  if (name === "get_audio") {
    const jobId = jobIdOf(args);
    if (!jobId) return toolError("`jobId` must be the job id from make_audio (a UUID).");
    const n = Number(args.n);
    if (!Number.isInteger(n) || n < 1) {
      return toolError("`n` must be the paragraph number (1 for 1.mp3, 2 for 2.mp3, and so on).");
    }
    const view = await engine.view(jobId);
    if (!view) return toolError(`Job ${jobId} was not found.`);
    const part = view.parts.find((item) => item.n === n);
    if (!part) return toolError(`Job ${jobId} has no paragraph ${n}.`);
    if (part.status !== "done") {
      return toolError(
        `Paragraph ${n} is ${part.status}${part.error ? `: ${part.error}` : ""}. Call get_job with jobId "${jobId}" to wait for it.`,
      );
    }
    const bytes = await fileBytes(await engine.store.getFile(`${jobId}/${n}.mp3`));
    if (!bytes) return toolError(`The audio file for paragraph ${n} is not saved. Call get_job to check the job.`);
    const url = audioUrl(ctx.origin, jobId, n);
    if (bytes.length > MAX_AUDIO_BYTES) {
      return {
        content: [
          {
            type: "text",
            text: `${n}.mp3 is ${bytes.length} bytes, too large to put in the result. Download it here: ${url}`,
          },
        ],
        structuredContent: { jobId, n, name: `${n}.mp3`, bytes: bytes.length, url, mimeType: "audio/mpeg", embedded: false },
      };
    }
    return {
      content: [
        { type: "text", text: `${n}.mp3 — ${bytes.length} bytes — ${url}` },
        { type: "audio", data: toBase64(bytes), mimeType: "audio/mpeg" },
      ],
      structuredContent: { jobId, n, name: `${n}.mp3`, bytes: bytes.length, url, mimeType: "audio/mpeg", embedded: true },
    };
  }

  if (name === "list_voices") {
    const voices = await listVoices();
    const lines = voices.map((voice) => `${voice.id} — ${voice.name}${voice.gender ? ` (${voice.gender})` : ""}`);
    return {
      content: [
        {
          type: "text",
          text: `Voices (use the id in make_audio's voice field):\n${lines.join("\n")}`,
        },
      ],
      structuredContent: { voices },
    };
  }

  if (name === "cancel_job") {
    const jobId = jobIdOf(args);
    if (!jobId) return toolError("`jobId` must be the job id from make_audio (a UUID).");
    const view = await engine.cancel(jobId);
    if (!view) return toolError(`Job ${jobId} was not found.`);
    return jobToolResult(view, ctx);
  }

  return toolError(`Unknown tool: ${name}.`);
}

/* ---------- JSON-RPC + transport ---------- */

function baseHeaders(extra = {}) {
  return { "Cache-Control": "no-store", ...CORS_HEADERS, ...extra };
}

function jsonResponse(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: baseHeaders({ "Content-Type": "application/json; charset=utf-8", ...extra }),
  });
}

function rpcResult(id, result, modern) {
  const final = modern
    ? { resultType: "complete", ...result, _meta: { ...SERVER_META, ...(result._meta || {}) } }
    : result;
  return jsonResponse(200, { jsonrpc: "2.0", id, result: final });
}

function rpcError(status, id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return jsonResponse(status, { jsonrpc: "2.0", id: id ?? null, error });
}

/** Mcp-Name / Mcp-Param values may be Base64-wrapped as =?base64?...?=. */
function decodeHeaderValue(value) {
  const match = /^=\?base64\?([A-Za-z0-9+/=]+)\?=$/.exec(value);
  if (!match) return value;
  try {
    const binary = atob(match[1]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return value;
  }
}

async function handleToolCall(request, params, id, ctx, modern) {
  const name = typeof params.name === "string" ? params.name : "";

  if (modern) {
    const rawName = request.headers.get("mcp-name");
    if (!rawName) return rpcError(400, id, -32020, "Header mismatch: missing Mcp-Name header.");
    const decoded = decodeHeaderValue(rawName);
    if (decoded !== name) {
      return rpcError(
        400,
        id,
        -32020,
        `Header mismatch: Mcp-Name header value '${decoded}' does not match body value '${name}'.`,
      );
    }
  }

  if (!TOOLS.some((tool) => tool.name === name)) {
    return rpcError(200, id, -32602, `Unknown tool: ${name || "(none)"}`);
  }
  const rawArgs = params.arguments;
  if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
    return rpcError(200, id, -32602, "Invalid params: arguments must be an object.");
  }

  let out;
  try {
    out = await runTool(name, rawArgs || {}, ctx);
  } catch (err) {
    out = toolError(messageOf(err, "The tool failed."));
  }

  const result = { content: out.content, isError: Boolean(out.isError) };
  if (out.structuredContent !== undefined) result.structuredContent = out.structuredContent;
  return rpcResult(id, result, modern);
}

async function handleModern(request, body, params, meta, id, ctx, headerVersion, metaVersion) {
  if (!headerVersion) {
    return rpcError(400, id, -32020, "Header mismatch: missing MCP-Protocol-Version header.");
  }
  if (!metaVersion) {
    return rpcError(
      400,
      id,
      -32602,
      "Invalid params: missing io.modelcontextprotocol/protocolVersion in params._meta.",
    );
  }
  if (headerVersion !== metaVersion) {
    return rpcError(
      400,
      id,
      -32020,
      `Header mismatch: MCP-Protocol-Version header value '${headerVersion}' does not match body value '${metaVersion}'.`,
    );
  }
  if (!MODERN_VERSIONS.includes(metaVersion)) {
    return rpcError(400, id, -32022, "Unsupported protocol version", {
      supported: MODERN_VERSIONS,
      requested: metaVersion,
    });
  }
  const caps = meta["io.modelcontextprotocol/clientCapabilities"];
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) {
    return rpcError(
      400,
      id,
      -32602,
      "Invalid params: missing io.modelcontextprotocol/clientCapabilities in params._meta.",
    );
  }

  const methodHeader = request.headers.get("mcp-method");
  if (!methodHeader) return rpcError(400, id, -32020, "Header mismatch: missing Mcp-Method header.");
  if (methodHeader !== body.method) {
    return rpcError(
      400,
      id,
      -32020,
      `Header mismatch: Mcp-Method header value '${methodHeader}' does not match body value '${body.method}'.`,
    );
  }

  if (body.method === "server/discover") {
    return rpcResult(
      id,
      {
        supportedVersions: MODERN_VERSIONS,
        capabilities: { tools: { listChanged: false } },
        instructions: INSTRUCTIONS,
      },
      true,
    );
  }
  if (body.method === "ping") return rpcResult(id, {}, true);
  if (body.method === "tools/list") return rpcResult(id, { tools: TOOLS }, true);
  if (body.method === "tools/call") return handleToolCall(request, params, id, ctx, true);
  return rpcError(404, id, -32601, `Method not found: ${body.method}`);
}

async function handleLegacy(body, params, id, ctx) {
  if (body.method === "ping") return rpcResult(id, {}, false);
  if (body.method === "tools/list") return rpcResult(id, { tools: TOOLS }, false);
  if (body.method === "tools/call") return handleToolCall(null, params, id, ctx, false);
  return rpcError(200, id, -32601, `Method not found: ${body.method}`);
}

/**
 * Handle all HTTP methods on the MCP endpoint.
 * ctx: { engine, keys, origin, trigger, waitUntil }
 */
export async function handleMcp(request, rawCtx) {
  const ctx = {
    ...rawCtx,
    waitUntil:
      rawCtx && typeof rawCtx.waitUntil === "function"
        ? rawCtx.waitUntil
        : (promise) => {
            Promise.resolve(promise).catch(() => {});
          },
  };

  // Any request here means an MCP client is connecting or trying to use the
  // site. That is the sensor: wake the site first, whatever the HTTP method
  // (GET, OPTIONS, POST) or the body.
  try {
    if (typeof ctx.sense === "function") await ctx.sense("mcp");
  } catch {
    /* waking is best effort: the request still runs */
  }

  const method = String(request.method || "GET").toUpperCase();
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: baseHeaders() });

  if (method !== "POST") {
    return jsonResponse(
      405,
      {
        error: "Use POST for MCP messages.",
        hint: `This is an MCP endpoint (Streamable HTTP). Send JSON-RPC 2.0 messages to ${MCP_PATH} with POST.`,
        protocolVersions: PROTOCOL_VERSIONS,
      },
      { Allow: "POST, OPTIONS" },
    );
  }

  let raw = "";
  try {
    raw = await request.text();
  } catch {
    raw = "";
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return rpcError(400, null, -32700, "Parse error: the body is not valid JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    const badId =
      body && typeof body === "object" && !Array.isArray(body) && (typeof body.id === "string" || typeof body.id === "number")
        ? body.id
        : null;
    return rpcError(400, badId, -32600, "Invalid Request: send one JSON-RPC 2.0 request object.");
  }

  const hasId = Object.prototype.hasOwnProperty.call(body, "id");
  if (hasId && (body.id === null || (typeof body.id !== "string" && typeof body.id !== "number"))) {
    return rpcError(400, null, -32600, "Invalid Request: id must be a string or a number.");
  }
  if (!hasId) {
    // Notifications (for example notifications/initialized) get no reply.
    return new Response(null, { status: 202, headers: baseHeaders() });
  }

  const id = body.id;
  const params =
    body.params && typeof body.params === "object" && !Array.isArray(body.params) ? body.params : {};
  const meta =
    params._meta && typeof params._meta === "object" && !Array.isArray(params._meta) ? params._meta : null;

  try {
    if (body.method === "initialize") {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const version = LEGACY_VERSIONS.includes(asked) ? asked : LEGACY_VERSIONS[0];
      return rpcResult(
        id,
        {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        },
        false,
      );
    }

    const headerVersion = request.headers.get("mcp-protocol-version");
    const metaVersion =
      meta && typeof meta["io.modelcontextprotocol/protocolVersion"] === "string"
        ? meta["io.modelcontextprotocol/protocolVersion"]
        : "";
    const modern =
      Boolean(metaVersion) ||
      body.method === "server/discover" ||
      Boolean(headerVersion && !LEGACY_VERSIONS.includes(headerVersion));

    if (modern) return await handleModern(request, body, params, meta, id, ctx, headerVersion, metaVersion);
    return await handleLegacy(body, params, id, ctx);
  } catch (err) {
    return rpcError(500, id, -32603, (err && err.message) || "Internal error.");
  }
}
