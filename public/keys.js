// Key usage page: shows each tts.ai key saved in this browser and the
// characters left on it, as reported by tts.ai through /api/key-check.

const $ = (id) => document.getElementById(id);

const KEY_STORE = "ttsai_keys";
const OLD_KEY_STORE = "ttsai_key";
const USAGE_STORE = "ttsai_key_usage_v2";
const POWER_POLL_MS = 15000;

const powerEl = $("power");
const powerTextEl = $("powerText");
const totalEl = $("keysTotal");
const alertEl = $("keysAlert");
const listEl = $("keyUsage");
const refreshBtn = $("refreshBtn");
const anonNote = $("anonNote");

let keyChars = 15000;
let powerState = null;
let wakePromise = null;
const results = new Map();
const checking = new Set();

const formatNumber = (value) => Number(value).toLocaleString("en-US");

/* ---------- keys saved in this browser ---------- */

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

function maskKey(key) {
  if (key.length <= 4) return `…${key.slice(-1)}`;
  if (key.length <= 10) return `${key.slice(0, 2)}…${key.slice(-2)}`;
  return `${key.slice(0, 5)}…${key.slice(-4)}`;
}

function loadCache() {
  try {
    const data = JSON.parse(localStorage.getItem(USAGE_STORE) || "{}");
    if (!data || typeof data !== "object") return;
    for (const key of apiKeys()) {
      const entry = data[key];
      if (entry && typeof entry === "object") results.set(key, entry);
    }
  } catch {
    /* ignore bad data */
  }
}

function saveCache() {
  const data = {};
  const keys = apiKeys();
  for (const [key, value] of results) if (keys.includes(key)) data[key] = value;
  try {
    localStorage.setItem(USAGE_STORE, JSON.stringify(data));
  } catch {
    /* storage is full or off */
  }
}

function timeAgo(at) {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(at).toLocaleDateString("en-US");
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

async function pollPower() {
  if (document.hidden) return;
  try {
    const res = await fetch("/api/status");
    if (!res.ok) return;
    setPower(await res.json());
  } catch {
    /* offline: the next poll tries again */
  }
}

/* ---------- checking keys ---------- */

function setAlert(message) {
  if (!message) {
    alertEl.hidden = true;
    alertEl.textContent = "";
    return;
  }
  alertEl.hidden = false;
  alertEl.textContent = message;
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
}

function meterWidth(left) {
  return `${Math.max(0, Math.min(100, (left / Math.max(1, keyChars, left)) * 100))}%`;
}

function updateTotal() {
  const keys = apiKeys();
  if (!keys.length) {
    totalEl.textContent = "No keys saved in this browser yet.";
    return;
  }
  if (checking.size) {
    totalEl.textContent = `Checking ${checking.size === 1 ? "1 key" : `${checking.size} keys`}…`;
    return;
  }
  let sum = 0;
  let counted = 0;
  for (const key of keys) {
    const entry = results.get(key);
    const left = entry ? numberOrNull(entry.remaining) : null;
    if (left === null) continue;
    sum += left;
    counted += 1;
  }
  if (counted === 0) {
    totalEl.textContent = "Characters left: not reported. See each key below.";
  } else if (counted === keys.length) {
    totalEl.textContent = `Total: ${formatNumber(sum)} characters left on ${keys.length} key${keys.length === 1 ? "" : "s"}.`;
  } else {
    totalEl.textContent = `Total: ${formatNumber(sum)} characters left on ${counted} of ${keys.length} keys (the others could not be counted).`;
  }
}

function render() {
  const keys = apiKeys();
  listEl.replaceChildren();
  refreshBtn.hidden = keys.length === 0;
  refreshBtn.disabled = checking.size > 0;
  refreshBtn.textContent = checking.size ? "Checking…" : "Check all keys";

  for (const key of keys) {
    const entry = results.get(key);
    const busy = checking.has(key);

    const item = document.createElement("li");
    item.className = "usage-item";

    const head = document.createElement("div");
    head.className = "usage-head";

    const label = document.createElement("code");
    label.className = "usage-label";
    label.textContent = maskKey(key);
    label.title = `Key ${keys.indexOf(key) + 1}`;

    const amount = document.createElement("span");
    amount.className = "usage-amount";

    head.append(label, amount);

    const meter = document.createElement("div");
    meter.className = "usage-meter";
    const fill = document.createElement("span");
    meter.appendChild(fill);

    const meta = document.createElement("div");
    meta.className = "usage-meta";
    const when = document.createElement("span");
    when.className = "usage-when";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ghost small";
    btn.textContent = busy ? "Checking…" : "Check";
    btn.disabled = busy;
    btn.addEventListener("click", () => checkKey(key, { manual: true }));
    meta.append(when, btn);

    if (busy) {
      item.dataset.kind = "checking";
      amount.textContent = "Checking…";
      fill.style.width = "0%";
    } else if (!entry) {
      item.dataset.kind = "unknown";
      amount.textContent = "Not checked yet";
      fill.style.width = "0%";
    } else {
      const left = numberOrNull(entry.remaining);
      const checkedAt = entry.at ? `Checked ${timeAgo(entry.at)}` : "";
      const info = [entry.plan ? `Plan: ${entry.plan}` : "", checkedAt, entry.note || ""].filter(Boolean).join(" · ");
      if (entry.ok && left !== null) {
        item.dataset.kind = left > 0 ? "ok" : "bad";
        amount.textContent = `${formatNumber(left)} characters left`;
        fill.style.width = meterWidth(left);
        when.textContent = info;
      } else if (entry.ok) {
        item.dataset.kind = "ok";
        amount.textContent = "Works · characters left not reported";
        fill.style.width = "0%";
        when.textContent = info;
      } else if (left !== null) {
        item.dataset.kind = "bad";
        amount.textContent = `${formatNumber(left)} characters left`;
        fill.style.width = meterWidth(left);
        when.textContent = entry.message || info;
      } else {
        item.dataset.kind = "bad";
        amount.textContent = entry.message || "This key did not work.";
        fill.style.width = "0%";
        when.textContent = info;
      }
    }

    item.append(head, meter, meta);
    listEl.appendChild(item);
  }

  updateTotal();
}

async function checkKey(key, { manual = false } = {}) {
  if (checking.has(key)) return;
  checking.add(key);
  setAlert("");
  render();
  try {
    const res = await workFetch(`/api/key-check${manual ? "?probe=1" : ""}`, { headers: { "x-tts-key": key } });
    const data = await res.json().catch(() => ({}));
    const prev = results.get(key);
    const hasPrev = Boolean(prev && numberOrNull(prev.remaining) !== null);
    if (res.ok && data.retry && hasPrev) {
      // The check could not run now: keep the last real number and say why.
      results.set(key, { ...prev, note: data.message || "The last check did not run." });
    } else if (res.ok) {
      results.set(key, {
        at: Date.now(),
        ok: Boolean(data.ok),
        remaining: numberOrNull(data.remaining),
        plan: typeof data.plan === "string" ? data.plan.slice(0, 40) : "",
        message: data.message || "",
        note: "",
      });
    } else {
      const message = `${data.asleep ? "The site is asleep and did not wake." : data.error || `Could not check this key (${res.status}).`}${data.hint ? ` ${data.hint}` : ""}`;
      if (hasPrev) results.set(key, { ...prev, note: message });
      else results.set(key, { at: Date.now(), ok: false, remaining: null, plan: "", message, note: "" });
    }
    saveCache();
  } catch (error) {
    setAlert(`Could not reach the server: ${error.message || error}`);
  } finally {
    checking.delete(key);
    render();
  }
}

async function checkAll(manual = false) {
  const keys = apiKeys();
  if (!keys.length || checking.size) return;
  const queue = [...keys];
  const worker = async () => {
    while (queue.length) {
      const key = queue.shift();
      if (key) await checkKey(key, { manual });
    }
  };
  // Check five keys at a time, so many keys do not flood tts.ai or the server.
  await Promise.all(Array.from({ length: Math.min(5, queue.length) }, () => worker()));
}

async function loadConfig() {
  try {
    const res = await fetch("/api/config");
    const data = await res.json();
    if (Number.isFinite(data.keyChars)) keyChars = data.keyChars;
    if (Number.isFinite(data.anonymousChars)) {
      anonNote.textContent = `Without a key: ${formatNumber(data.anonymousChars)} free characters per day for the whole site (shared by everyone without a key).`;
    }
  } catch {
    /* keep the defaults */
  }
}

/* ---------- events + boot ---------- */

refreshBtn.addEventListener("click", () => checkAll(true));

(async () => {
  const oldKey = localStorage.getItem(OLD_KEY_STORE);
  if (oldKey) {
    saveKeys([oldKey, ...apiKeys()]);
    localStorage.removeItem(OLD_KEY_STORE);
  }
  // Old cached balances may hold wrong numbers from the first version.
  localStorage.removeItem("ttsai_key_usage");

  loadCache();
  render();

  // Opening the page is use: wake the site and turn its functions on.
  await Promise.all([wakeApp(), loadConfig()]);
  render();
  pollPower();
  setInterval(pollPower, POWER_POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) pollPower();
  });

  if (apiKeys().length) await checkAll(false);
})();
