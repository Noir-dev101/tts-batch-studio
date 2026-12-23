import { parseParts, buildZip } from "./lib.js";
import { SAMPLE_TEXT } from "./sample.js";

const $ = (id) => document.getElementById(id);

const input = $("input");
const voiceSelect = $("voice");
const keyInput = $("apiKey");
const keyStateEl = $("keyState");
const keyResultEl = $("keyResult");
const keyListEl = $("keyList");
const keyAddBtn = $("keyAdd");
const statsEl = $("stats");
const quotaEl = $("quotaNote");
const generateBtn = $("generateBtn");
const stopBtn = $("stopBtn");
const retryBtn = $("retryBtn");
const zipBtn = $("zipBtn");
const progressEl = $("progress");
const barFill = $("barFill");
const progressText = $("progressText");
const alertEl = $("alert");
const partsEl = $("parts");
const emptyEl = $("empty");
const countEl = $("count");
const powerEl = $("power");
const powerTextEl = $("powerText");

const KEY_STORE = "ttsai_keys";
const OLD_KEY_STORE = "ttsai_key";
const VOICE_STORE = "ttsai_voice";
const TEXT_STORE = "ttsai_text";
const JOB_STORE = "ttsai_job";
const MODEL = "kokoro";
const AUTO_DELAY = 450;
const POLL_DELAY = 500;
const POWER_POLL_MS = 15000;

const LABEL = {
  idle: "Queued",
  queued: "Queued",
  working: "Generating",
  done: "Ready",
  error: "Failed",
};

let parts = [];
let jobView = null;
let activeJobId = null;
let busy = false;
let serverHasKey = false;
let anonChars = 5000;
let keyChars = 15000;
let typingTimer = null;
let ensureRetry = null;
let pollTimer = null;
let powerState = null;
let wakePromise = null;
const keyRows = new Map();
const resumeGuard = { id: "", done: -1 };

const formatNumber = (value) => value.toLocaleString("en-US");

/** Short name for a key label from the server. */
function shortKey(label) {
  return label === "free" ? "Free (no key)" : label;
}

/** All saved tts.ai keys, in the order they are tried. */
function apiKeys() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY_STORE) || "[]");
    if (Array.isArray(list)) return [...new Set(list.map((key) => String(key || "").trim()).filter(Boolean))];
  } catch {
    /* ignore bad data */
  }
  return [];
}

function saveKeys(keys) {
  const clean = [...new Set((keys || []).map((key) => String(key || "").trim()).filter(Boolean))];
  if (clean.length) localStorage.setItem(KEY_STORE, JSON.stringify(clean));
  else localStorage.removeItem(KEY_STORE);
}

function hasKey() {
  return apiKeys().length > 0 || serverHasKey;
}

function setAlert(message) {
  if (!message) {
    alertEl.hidden = true;
    alertEl.textContent = "";
    return;
  }
  alertEl.hidden = false;
  alertEl.textContent = message;
}

/* ---------- stats ---------- */

function updateStats() {
  const parsed = parseParts(input.value);
  const chars = parsed.reduce((sum, text) => sum + text.length, 0);
  statsEl.textContent = `${parsed.length} paragraph${parsed.length === 1 ? "" : "s"} · ${formatNumber(chars)} characters`;

  const keyCount = apiKeys().length || (serverHasKey ? 1 : 0);
  const limit = keyCount ? keyChars * keyCount : anonChars;
  if (chars > limit) {
    quotaEl.hidden = false;
    quotaEl.textContent = keyCount
      ? `This text has ${formatNumber(chars)} characters. Your ${keyCount === 1 ? "key covers" : `${keyCount} keys cover`} about ${formatNumber(limit)} characters in one day, so later paragraphs may fail.`
      : `This text has ${formatNumber(chars)} characters. Without a key, tts.ai allows ${formatNumber(anonChars)} characters per day. Add your key below to go further.`;
  } else {
    quotaEl.hidden = true;
    quotaEl.textContent = "";
  }
}

/* ---------- voices ---------- */

const FALLBACK_VOICES = [
  { id: "am_michael", name: "Michael", gender: "male" },
  { id: "am_adam", name: "Adam", gender: "male" },
  { id: "bm_george", name: "George (British)", gender: "male" },
  { id: "bm_lewis", name: "Lewis (British)", gender: "male" },
  { id: "af_bella", name: "Bella", gender: "female" },
  { id: "af_heart", name: "Heart", gender: "female" },
  { id: "bf_emma", name: "Emma (British)", gender: "female" },
];

function addVoiceGroup(label, voices) {
  if (!voices.length) return;
  const group = document.createElement("optgroup");
  group.label = label;
  for (const voice of voices) {
    const option = document.createElement("option");
    option.value = voice.id;
    option.textContent = voice.name;
    group.appendChild(option);
  }
  voiceSelect.appendChild(group);
}

async function loadVoices() {
  let voices = [];
  try {
    const res = await workFetch("/api/voices");
    const data = await res.json();
    voices = Array.isArray(data.voices) ? data.voices : [];
  } catch {
    voices = [];
  }
  if (!voices.length) voices = FALLBACK_VOICES;

  voiceSelect.innerHTML = "";
  addVoiceGroup("Male voices", voices.filter((v) => v.gender === "male"));
  addVoiceGroup("Female voices", voices.filter((v) => v.gender === "female"));
  addVoiceGroup("Other voices", voices.filter((v) => v.gender !== "male" && v.gender !== "female"));

  const saved = localStorage.getItem(VOICE_STORE);
  if (saved && [...voiceSelect.options].some((o) => o.value === saved)) {
    voiceSelect.value = saved;
  } else if ([...voiceSelect.options].some((o) => o.value === "am_michael")) {
    voiceSelect.value = "am_michael";
  }
}

/* ---------- list ---------- */

function createCard(part) {
  const card = document.createElement("article");
  card.className = "part";
  card.dataset.n = String(part.n);

  const head = document.createElement("div");
  head.className = "part-head";

  const num = document.createElement("span");
  num.className = "num";
  num.textContent = String(part.n);

  const state = document.createElement("span");
  state.className = "state";

  const by = document.createElement("span");
  by.className = "by";

  const chars = document.createElement("span");
  chars.className = "chars";
  chars.textContent = `${part.text.length} chars`;

  head.append(num, state, by, chars);

  const preview = document.createElement("p");
  preview.className = "preview";
  preview.textContent = part.text.length > 200 ? `${part.text.slice(0, 200)}…` : part.text;

  const extra = document.createElement("div");
  extra.className = "extra";

  card.append(head, preview, extra);

  return { card, state, by, chars, extra, shown: "", url: "" };
}

function updateCard(part) {
  const refs = part.el;
  refs.card.className = `part part-${part.status}`;
  refs.state.textContent = LABEL[part.status] || part.status;

  const working = part.working || [];
  const used = part.keys || [];
  let byText = "";
  if (part.status === "working" && working.length) {
    byText = `with ${working.map(shortKey).join(" + ")}`;
  } else if (part.status === "done" && used.length) {
    byText = `by ${used.slice(0, 2).map(shortKey).join(" + ")}${used.length > 2 ? ` +${used.length - 2}` : ""}`;
  }
  refs.by.textContent = byText;
  refs.by.title = byText;
  refs.chars.textContent =
    part.chunks > 1 ? `${part.chunksDone}/${part.chunks} pieces · ${part.text.length} chars` : `${part.text.length} chars`;

  if (refs.shown === part.status && refs.url === part.url) return;
  refs.shown = part.status;
  refs.url = part.url;
  refs.extra.replaceChildren();

  if (part.status === "done" && part.url) {
    const audio = document.createElement("audio");
    audio.controls = true;
    audio.preload = "none";
    audio.src = part.url;
    audio.dataset.n = String(part.n);

    const link = document.createElement("a");
    link.className = "download";
    link.href = part.url;
    link.download = `${part.n}.mp3`;
    link.textContent = `Download ${part.n}.mp3`;

    refs.extra.append(audio, link);
  }

  if (part.status === "error") {
    const error = document.createElement("p");
    error.className = "error";
    error.textContent = part.error || "Could not make this file.";
    refs.extra.appendChild(error);
  }
}

function updateSummary() {
  const total = parts.length;
  const done = parts.filter((p) => p.status === "done").length;
  const failed = parts.filter((p) => p.status === "error").length;
  const pending = total - done - failed;
  const active = Boolean(jobView && (jobView.status === "running" || jobView.status === "pending"));
  const paused = Boolean(jobView && jobView.status === "paused");

  countEl.textContent = total ? `· ${total}` : "";

  zipBtn.textContent = done ? `Download all ${done} (.zip)` : "Download all (.zip)";
  zipBtn.disabled = done === 0;
  stopBtn.hidden = !active;

  if (active) {
    generateBtn.hidden = false;
    generateBtn.disabled = true;
    generateBtn.textContent = "Generating…";
  } else if (pending > 0 && total > 0) {
    generateBtn.hidden = false;
    generateBtn.disabled = busy;
    generateBtn.textContent = paused || done > 0 || failed > 0 ? "Continue" : "Generate audio";
  } else if (!total) {
    generateBtn.hidden = false;
    generateBtn.disabled = true;
    generateBtn.textContent = "Generate audio";
  } else {
    generateBtn.hidden = true;
  }

  retryBtn.hidden = active || failed === 0;
  retryBtn.textContent = `Retry ${failed} failed`;
  retryBtn.disabled = busy;

  if (active) {
    progressEl.hidden = false;
    barFill.style.width = `${total ? Math.round((done / total) * 100) : 0}%`;
    const workingParts = jobView ? jobView.parts.filter((p) => p.status === "working").length : 0;
    const workingKeys = new Set();
    if (jobView) for (const p of jobView.parts) for (const k of p.working || []) workingKeys.add(k);
    const busyKeys = [...workingKeys].filter((k) => k !== "free").length;
    progressText.textContent =
      (busyKeys > 1
        ? `${done} of ${total} ready · ${busyKeys} keys are making ${workingParts} paragraph${workingParts === 1 ? "" : "s"} at the same time…`
        : workingParts > 1
          ? `${done} of ${total} ready · ${workingParts} paragraphs at the same time on the server…`
          : `${done} of ${total} ready · working on the server…`) + " · you can close this page";
  } else if (done > 0 || failed > 0) {
    progressEl.hidden = false;
    barFill.style.width = `${total ? Math.round((done / total) * 100) : 0}%`;
    progressText.textContent = `${done} of ${total} ready${done ? " · saved on the site" : ""}`;
  } else {
    progressEl.hidden = true;
  }

  updateKeyLive();
}

function rebuildParts(texts) {
  partsEl.replaceChildren();
  parts = texts.map((text, index) => {
    const part = { n: index + 1, text, status: "idle", error: "", url: "", working: [], keys: [], chunks: 0, chunksDone: 0 };
    part.el = createCard(part);
    partsEl.appendChild(part.el.card);
    updateCard(part);
    return part;
  });
  emptyEl.hidden = parts.length > 0;
  updateSummary();
}

function resetJob() {
  stopPoll();
  clearTimeout(ensureRetry);
  activeJobId = null;
  jobView = null;
  resumeGuard.id = "";
  resumeGuard.done = -1;
  updateKeyLive();
}

/** Rebuild the list only when the parsed text really changed. */
function syncList() {
  const parsed = parseParts(input.value);
  const same = parsed.length === parts.length && parsed.every((text, i) => parts[i].text === text);
  if (same) return false;
  resetJob();
  rebuildParts(parsed);
  return true;
}

/* ---------- job view ---------- */

function firstError(view) {
  const part = view.parts.find((item) => item.status === "error" && item.error);
  return part ? part.error : "";
}

function applyView(view) {
  if (!view) return;
  jobView = view;
  activeJobId = view.id;
  localStorage.setItem(JOB_STORE, view.id);

  const remoteByN = new Map((view.parts || []).map((item) => [item.n, item]));
  for (const part of parts) {
    const remote = remoteByN.get(part.n);
    if (!remote) continue;
    part.status =
      remote.status === "done" || remote.status === "working" || remote.status === "error"
        ? remote.status
        : "idle";
    part.error = remote.error || "";
    part.url = part.status === "done" ? `/api/jobs/${view.id}/audio/${part.n}?v=${remote.v || 0}` : "";
    part.working = Array.isArray(remote.working) ? remote.working : [];
    part.keys = Array.isArray(remote.keys) ? remote.keys : [];
    part.chunks = Number(remote.chunks) || 0;
    part.chunksDone = Number(remote.chunksDone) || 0;
    updateCard(part);
  }

  if (view.status === "paused") {
    setAlert(view.note || "This run is paused.");
  } else if (view.status === "done" && view.failed > 0) {
    setAlert(`${view.failed} of ${view.total} files failed. ${firstError(view)}`);
  } else {
    setAlert("");
  }

  updateSummary();
}

/* ---------- power: online, awake or asleep ---------- */

function setPower(state) {
  if (!state) return;
  powerState = state;
  if (!powerEl) return;
  const asleep = Boolean(state.asleep);
  powerEl.dataset.mode = asleep ? "asleep" : "awake";
  let text = asleep ? "Online · Asleep" : "Online · Awake";
  if (!asleep && state.lastWakeSource === "mcp") text = "Online · Awake · woken by MCP";
  if (powerTextEl) powerTextEl.textContent = text;
  const mins = Math.max(1, Math.round((state.sleepAfterSeconds || 1800) / 60));
  powerEl.title = asleep
    ? "The site is online but asleep: its work functions are off. Any request, this page, or an MCP connection turns everything on."
    : `All functions are on. The site sleeps after ${mins} min without use. Any request or MCP connection wakes it.`;
}

/** Ask the server to turn everything on. Safe to call when it is already awake. */
async function wakeApp() {
  if (!wakePromise) {
    wakePromise = (async () => {
      try {
        const res = await fetch("/api/wake", { method: "POST" });
        if (res.ok) {
          const data = await res.json();
          setPower(data);
          return data;
        }
      } catch {
        /* offline: the next action tries again */
      } finally {
        wakePromise = null;
      }
      return null;
    })();
  }
  return wakePromise;
}

/** fetch for work calls: when the site is asleep, wake it and try once more. */
async function workFetch(url, options) {
  let res = await fetch(url, options);
  if (res.status === 503) {
    let data = null;
    try {
      data = await res.clone().json();
    } catch {
      /* not JSON */
    }
    if (data && data.asleep) {
      await wakeApp();
      res = await fetch(url, options);
    }
  }
  return res;
}

/** Check the power state now and then. This read never wakes the site. */
async function pollPower() {
  if (document.hidden) return;
  try {
    const res = await fetch("/api/status");
    if (!res.ok) return;
    const data = await res.json();
    const wasAsleep = Boolean(powerState && powerState.asleep);
    setPower(data);
    if (wasAsleep && !data.asleep) {
      // An MCP client woke the site: the page turns its functions back on too.
      await loadVoices();
    }
  } catch {
    /* offline: the next poll tries again */
  }
}

/* ---------- server calls ---------- */

function requestHeaders() {
  const headers = { "Content-Type": "application/json" };
  const keys = apiKeys();
  if (keys.length) headers["x-tts-keys"] = JSON.stringify(keys);
  return headers;
}

function stopPoll() {
  clearTimeout(pollTimer);
  pollTimer = null;
}

function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(refreshJob, POLL_DELAY);
}

async function ensureJob({ run = false } = {}) {
  if (busy) {
    clearTimeout(ensureRetry);
    ensureRetry = setTimeout(() => ensureJob({ run }), 300);
    return;
  }

  const texts = parseParts(input.value);
  if (!texts.length) return;

  let view = null;
  busy = true;
  updateSummary();

  try {
    const res = await workFetch("/api/jobs", {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify({ parts: texts, voice: voiceSelect.value || "am_michael", model: MODEL }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Could not start (${res.status}).`);

    view = data.view || null;
    if (view) {
      applyView(view);
      if (view.status === "running" || view.status === "pending") schedulePoll();
    }
  } catch (error) {
    setAlert(error.message || "Could not start.");
  } finally {
    busy = false;
    updateSummary();
  }

  if (run && view && view.status !== "done" && view.status !== "running") {
    await runJob();
  }
}

async function runJob({ retryFailed = false, auto = false } = {}) {
  if (!activeJobId || busy) return;
  busy = true;
  updateSummary();

  try {
    const res = await workFetch(`/api/jobs/${activeJobId}/run`, {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify({ retryFailed, auto }),
    });
    const view = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(view.error || `Could not start (${res.status}).`);

    applyView(view);
    if (view.status === "running" || view.status === "pending") schedulePoll();
  } catch (error) {
    setAlert(error.message || "Could not start.");
  } finally {
    busy = false;
    updateSummary();
  }
}

async function refreshJob() {
  pollTimer = null;
  if (!activeJobId) return;

  if (busy) {
    schedulePoll();
    return;
  }

  const id = activeJobId;
  try {
    const res = await fetch(`/api/jobs/${id}`);
    if (!res.ok) {
      stopPoll();
      return;
    }
    const view = await res.json();
    if (id !== activeJobId) return;

    applyView(view);
    if (view.status === "running" || view.status === "pending") {
      if (!view.active) await runJob({ auto: true });
      schedulePoll();
    } else if (view.status === "paused" && view.resumable) {
      // The server paused only to start a fresh run. Start it again for this
      // job if it has moved since the last time.
      if (resumeGuard.id !== view.id || resumeGuard.done !== view.done) {
        resumeGuard.id = view.id;
        resumeGuard.done = view.done;
        await runJob({ auto: true });
        if (jobView && (jobView.status === "running" || jobView.status === "pending")) schedulePoll();
      }
    }
  } catch {
    schedulePoll();
  }
}

async function stopJob() {
  if (!activeJobId) return;
  const id = activeJobId;
  stopPoll();
  stopBtn.disabled = true;

  try {
    const res = await workFetch(`/api/jobs/${id}/cancel`, { method: "POST" });
    const view = await res.json().catch(() => ({}));
    if (res.ok && view.id === activeJobId) {
      applyView(view);
      setAlert("Stopped. Press Continue to finish the rest.");
    }
  } catch {
    /* offline: the job keeps going, the page starts polling again on the next visit */
  } finally {
    stopBtn.disabled = false;
    updateSummary();
  }
}

/* ---------- actions ---------- */

async function generate() {
  if (busy) return;

  const texts = parseParts(input.value);
  if (!texts.length) {
    setAlert("Paste some text first. Use numbered paragraphs like (1) … (2) …");
    return;
  }

  const changed = syncList();
  if (changed || !activeJobId) {
    await ensureJob({ run: true });
    return;
  }
  if (jobView && jobView.status === "done" && jobView.failed === 0) return;

  await runJob();
}

async function retryFailed() {
  if (busy) return;
  await runJob({ retryFailed: true });
}

/* ---------- downloads ---------- */

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 20000);
}

async function downloadZip() {
  const ready = parts.filter((part) => part.status === "done" && part.url);
  if (!ready.length) return;

  zipBtn.disabled = true;
  zipBtn.textContent = "Packing…";
  setAlert("");

  try {
    const files = [];
    // Get six files at a time, so a big zip is ready faster.
    for (let i = 0; i < ready.length; i += 6) {
      const batch = ready.slice(i, i + 6);
      const got = await Promise.all(
        batch.map(async (part) => {
          const res = await fetch(part.url);
          if (!res.ok) throw new Error(`Could not get file ${part.n}.`);
          return { name: `${part.n}.mp3`, data: new Uint8Array(await res.arrayBuffer()) };
        }),
      );
      files.push(...got);
    }
    const bytes = buildZip(files);
    saveBlob(
      new Blob([bytes], { type: "application/zip" }),
      `audio-${ready[0].n}-${ready[ready.length - 1].n}.zip`,
    );
  } catch (error) {
    setAlert(`Could not build the zip file: ${error.message}`);
  } finally {
    updateSummary();
  }
}

/* ---------- events ---------- */

input.addEventListener("input", () => {
  localStorage.setItem(TEXT_STORE, input.value);
  updateStats();

  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => {
    const changed = syncList();
    if (!parts.length) return;
    if (changed || !activeJobId) ensureJob();
  }, AUTO_DELAY);
});

input.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    event.preventDefault();
    generate();
  }
});

$("exampleBtn").addEventListener("click", () => {
  input.value = SAMPLE_TEXT;
  localStorage.setItem(TEXT_STORE, input.value);
  updateStats();
  resetJob();
  localStorage.removeItem(JOB_STORE);
  rebuildParts(parseParts(input.value));
  setAlert("");
  input.scrollTop = 0;
});

$("clearBtn").addEventListener("click", () => {
  input.value = "";
  localStorage.removeItem(TEXT_STORE);
  resetJob();
  localStorage.removeItem(JOB_STORE);
  setAlert("");
  updateStats();
  rebuildParts([]);
  input.focus();
});

generateBtn.addEventListener("click", generate);
retryBtn.addEventListener("click", retryFailed);
zipBtn.addEventListener("click", downloadZip);
stopBtn.addEventListener("click", stopJob);

voiceSelect.addEventListener("change", () => {
  localStorage.setItem(VOICE_STORE, voiceSelect.value);
  resetJob();
  rebuildParts(parts.map((part) => part.text));
});

function setKeyState(text, kind = "") {
  keyStateEl.textContent = text;
  keyStateEl.dataset.kind = kind;
}

function setKeyResult(text, kind = "") {
  if (!text) {
    keyResultEl.hidden = true;
    keyResultEl.textContent = "";
    return;
  }
  keyResultEl.hidden = false;
  keyResultEl.textContent = text;
  keyResultEl.dataset.kind = kind;
}

function maskKey(key) {
  if (key.length <= 4) return `…${key.slice(-1)}`;
  if (key.length <= 10) return `${key.slice(0, 2)}…${key.slice(-2)}`;
  return `${key.slice(0, 5)}…${key.slice(-4)}`;
}

/** Show on each saved key what it is doing in the current job. */
function updateKeyLive() {
  const view = jobView;
  const onParts = new Map();
  const made = new Map();
  if (view) {
    // One pass over the paragraphs, so many keys and many paragraphs stay fast.
    for (const p of view.parts || []) {
      for (const label of p.working || []) {
        if (!onParts.has(label)) onParts.set(label, []);
        onParts.get(label).push(p.n);
      }
      if (p.status === "done") {
        for (const label of p.keys || []) made.set(label, (made.get(label) || 0) + 1);
      }
    }
  }
  for (const [label, el] of keyRows) {
    let text = "";
    let kind = "";
    if (view) {
      const partsOn = onParts.get(label) || [];
      if (partsOn.length) {
        const shown = partsOn.slice(0, 4).map((n) => `#${n}`).join(", ");
        text = `Working on ${shown}${partsOn.length > 4 ? ` +${partsOn.length - 4}` : ""}`;
        kind = "busy";
      } else if (view.keyStates && view.keyStates[label]) {
        const state = view.keyStates[label];
        text =
          state === "quota"
            ? "No characters left"
            : state === "auth"
              ? "tts.ai rejected this key"
              : "Rate limited · wait a minute";
        kind = "bad";
      } else if (made.get(label)) {
        const count = made.get(label);
        text = `Made ${count} file${count === 1 ? "" : "s"}`;
        kind = "ok";
      }
    }
    el.textContent = text;
    el.dataset.kind = kind;
  }
}

function refreshKeyState() {
  const count = apiKeys().length;
  if (count === 1) {
    setKeyState("1 key in this browser", "ok");
  } else if (count > 1) {
    setKeyState(`${count} keys · working together`, "ok");
  } else if (serverHasKey) {
    setKeyState("Set on the server", "ok");
  } else {
    setKeyState("No key", "");
  }
  updateStats();
}

async function checkOneKey(key, stateEl, button) {
  button.disabled = true;
  stateEl.textContent = "Checking…";
  stateEl.dataset.kind = "";
  try {
    const res = await workFetch("/api/key-check?probe=1", { headers: { "x-tts-key": key } });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      stateEl.textContent = data.message || "This key works.";
      stateEl.dataset.kind = "ok";
    } else if (res.ok) {
      stateEl.textContent = data.message || "This key did not work.";
      stateEl.dataset.kind = "bad";
    } else {
      stateEl.textContent = `${data.error || `Could not check this key (${res.status}).`}${data.hint ? ` ${data.hint}` : ""}`;
      stateEl.dataset.kind = "bad";
    }
  } catch (error) {
    stateEl.textContent = error.message || "Check failed.";
    stateEl.dataset.kind = "bad";
  } finally {
    button.disabled = false;
  }
}

function renderKeys() {
  const keys = apiKeys();
  keyRows.clear();
  keyListEl.replaceChildren();
  keyListEl.hidden = keys.length === 0;

  keys.forEach((key, index) => {
    const item = document.createElement("li");
    item.className = "key-item";

    const label = document.createElement("code");
    label.textContent = maskKey(key);
    label.title = `Key ${index + 1}`;

    const stateEl = document.createElement("span");
    stateEl.className = "key-item-state";

    const liveEl = document.createElement("span");
    liveEl.className = "key-item-live";

    const check = document.createElement("button");
    check.type = "button";
    check.className = "ghost small";
    check.textContent = "Check";
    check.addEventListener("click", () => checkOneKey(key, stateEl, check));

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "ghost small";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => {
      const next = apiKeys();
      next.splice(index, 1);
      saveKeys(next);
      setKeyResult("");
      renderKeys();
      refreshKeyState();
    });

    item.append(label, check, remove, liveEl, stateEl);
    keyListEl.appendChild(item);
    keyRows.set(label.textContent, liveEl);
  });

  updateKeyLive();
}

function addKeys() {
  const added = keyInput.value.split(/[\s,;]+/).map((key) => key.trim()).filter(Boolean);
  if (!added.length) {
    setKeyResult("Paste a key first.", "bad");
    keyInput.focus();
    return;
  }

  const keys = apiKeys();
  saveKeys([...keys, ...added]);
  keyInput.value = "";
  setKeyResult("");
  renderKeys();
  refreshKeyState();
  keyInput.focus();
}

keyAddBtn.addEventListener("click", addKeys);

keyInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    addKeys();
  }
});

keyInput.addEventListener("input", () => setKeyResult(""));

/* ---------- boot ---------- */

async function restoreJob() {
  const id = localStorage.getItem(JOB_STORE);
  if (!id || !parts.length) return;

  try {
    const res = await fetch(`/api/jobs/${id}`);
    if (!res.ok) {
      localStorage.removeItem(JOB_STORE);
      return;
    }
    const view = await res.json();
    if (view.total !== parts.length) {
      localStorage.removeItem(JOB_STORE);
      return;
    }

    applyView(view);
    if (view.status === "running" || view.status === "pending") {
      if (!view.active) await runJob({ auto: true });
      schedulePoll();
    } else if (view.status === "paused" && view.resumable) {
      resumeGuard.id = view.id;
      resumeGuard.done = view.done;
      await runJob({ auto: true });
      schedulePoll();
    }
  } catch {
    /* offline: the next visit tries again */
  }
}

(async () => {
  const mcpUrlEl = $("mcpUrl");
  if (mcpUrlEl) {
    const mcpUrl = `${location.origin}/mcp`;
    mcpUrlEl.textContent = mcpUrl;
    const mcpConfigEl = $("mcpConfig");
    if (mcpConfigEl) {
      mcpConfigEl.textContent = JSON.stringify(
        {
          mcpServers: {
            "tts-batch-studio": {
              url: mcpUrl,
              headers: { Authorization: "Bearer sk-your-tts-ai-key" },
            },
          },
        },
        null,
        2,
      );
    }
  }

  // Get the settings while the site wakes, so the page is ready sooner.
  const configPromise = fetch("/api/config")
    .then((res) => res.json())
    .catch(() => null);

  const savedText = localStorage.getItem(TEXT_STORE);
  if (savedText) input.value = savedText;

  const oldKey = localStorage.getItem(OLD_KEY_STORE);
  if (oldKey) {
    saveKeys([oldKey, ...apiKeys()]);
    localStorage.removeItem(OLD_KEY_STORE);
  }

  // Opening the page is use: wake the site and turn all its functions on.
  const [config] = await Promise.all([configPromise, wakeApp()]);
  if (config) {
    serverHasKey = Boolean(config.serverKey);
    if (Number.isFinite(config.anonymousChars)) anonChars = config.anonymousChars;
    if (Number.isFinite(config.keyChars)) keyChars = config.keyChars;
  } else {
    serverHasKey = false;
  }
  pollPower();
  setInterval(pollPower, POWER_POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) pollPower();
  });

  renderKeys();
  refreshKeyState();
  syncList();
  await Promise.all([loadVoices(), restoreJob()]);
})();
