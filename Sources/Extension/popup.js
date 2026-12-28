// Safari Web Extensions expose `browser.*` (promise-based). Alias to `chrome`.
if (typeof window !== "undefined" && !window.chrome && typeof browser !== "undefined") {
  try { window.chrome = browser; } catch (_) {}
}

const defaults = {
  cf_enabled: true,
  cf_auto: true,
  cf_depth: 4,
  cf_show_all: false,
  cf_my_side: "auto",
  cf_arrow_color: "#00D25A",
  cf_toggle_key: "ctrl+shift+s"
};

let currentToggleKey = "ctrl+shift+s";
let capturingKey = false;

function prettyCombo(combo) {
  return String(combo || "").split("+").filter(Boolean).map((p) => {
    if (p === "ctrl") return "Ctrl";
    if (p === "meta") return "Mac";
    if (p === "alt") return "Alt";
    if (p === "shift") return "Shift";
    if (p === "space") return "Space";
    return p.length === 1 ? p.toUpperCase() : (p[0].toUpperCase() + p.slice(1));
  }).join("+");
}

function eventCombo(e) {
  const k = String(e.key || "").toLowerCase();
  if (!k || ["control", "shift", "alt", "meta"].includes(k)) return null;
  const parts = [];
  if (e.ctrlKey) parts.push("ctrl");
  if (e.metaKey) parts.push("meta");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  parts.push(k === " " ? "space" : k);
  return parts.join("+");
}

function setStatus(msg) {
  const el = document.getElementById("status");
  if (el) el.textContent = msg || "";
}

async function load() {
  const data = await chrome.storage.sync.get(defaults);
  document.getElementById("enabled").checked = !!data.cf_enabled;
  document.getElementById("auto").checked = !!data.cf_auto;
  document.getElementById("showAll").checked = !!data.cf_show_all;
  document.getElementById("depth").value = data.cf_depth;
  document.getElementById("mySide").value = ["w", "b"].includes(data.cf_my_side) ? data.cf_my_side : "auto";
  const ac = document.getElementById("arrowColor");
  if (ac && /^#[0-9a-f]{6}$/i.test(data.cf_arrow_color || "")) ac.value = data.cf_arrow_color;
  if (data.cf_toggle_key) currentToggleKey = String(data.cf_toggle_key).toLowerCase();
  const kb = document.getElementById("toggleKeyBtn");
  if (kb) kb.textContent = prettyCombo(currentToggleKey);
}

async function save() {
  await chrome.storage.sync.set({
    cf_enabled: document.getElementById("enabled").checked,
    cf_auto: document.getElementById("auto").checked,
    cf_show_all: document.getElementById("showAll").checked,
    cf_depth: Math.max(1, Math.min(5, Number(document.getElementById("depth").value) || 4)),
    cf_my_side: document.getElementById("mySide").value,
    cf_arrow_color: (document.getElementById("arrowColor")?.value || "#00D25A").toUpperCase(),
    cf_toggle_key: currentToggleKey
  });
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

// Callback form with a hard timeout: a stale content script can leave the
// channel open forever, so never await it bare.
function sendToTab(tabId, message, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timeout: true });
    }, timeoutMs || 1500);
    chrome.tabs.sendMessage(tabId, message, (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (chrome.runtime.lastError) return resolve({ error: chrome.runtime.lastError.message });
      resolve({ response: res });
    });
  });
}

// Inject on demand when the content script is missing (tab opened before
// install/reload, or the extension was reloaded and the old one is orphaned).
async function ensureContentScript(tabId) {
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ["overlay.css"] });
  } catch (_) {}
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => { try { window.__SQ_LOADED__ = false; } catch (_) {} }
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["engine.js", "content.js"]
    });
  } catch (e) {
    throw new Error("Could not inject into this tab. Reload the page (F5) and try again.");
  }
}

// Returns null when the tab is reachable, or a human-readable error.
async function ensureConnected(tab) {
  if (!tab || !tab.id) return "No active tab.";
  const url = tab.url || "";
  if (!/^https:\/\/(www\.)?chess\.com\//i.test(url)) {
    return "StqrChess works only on chess.com. Open a game there first.";
  }
  let r = await sendToTab(tab.id, { type: "SQ_PING" }, 800);
  if (!r.timeout && !r.error) return null;
  try {
    await ensureContentScript(tab.id);
  } catch (e) {
    return e.message;
  }
  r = await sendToTab(tab.id, { type: "SQ_PING" }, 800);
  if (r.timeout || r.error) return "Overlay did not respond. Reload the page (F5).";
  return null;
}

document.addEventListener("change", async () => {
  await save();
  // Re-apply immediately in case the content script is already connected.
  const tab = await activeTab();
  if (tab && tab.id && /^https:\/\/(www\.)?chess\.com\//i.test(tab.url || "")) {
    sendToTab(tab.id, { type: "SQ_PING" }, 400).catch(() => {});
  }
});

document.getElementById("analyze").addEventListener("click", async () => {
  await save();
  const tab = await activeTab();
  setStatus("Connecting...");
  const connErr = await ensureConnected(tab);
  if (connErr) { setStatus(connErr); return; }
  const r = await sendToTab(tab.id, { type: "SQ_ANALYZE_NOW" });
  if (r.timeout) { setStatus("Overlay did not respond in time. Reload the page (F5)."); return; }
  if (r.error) { setStatus("Error: " + r.error); return; }
  const res = r.response || {};
  const shortFen = (res.fen || "").split(" ").slice(0, 2).join(" ");
  if (res.fen) setStatus(`Analyzing position (${shortFen})...`);
  else setStatus("Panel opened, but no board read. Paste a FEN in the page panel if needed.");
});

document.getElementById("toggleKeyBtn")?.addEventListener("click", () => {
  if (capturingKey) return;
  capturingKey = true;
  const btn = document.getElementById("toggleKeyBtn");
  btn.textContent = "press keys...";
  const onKey = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      capturingKey = false;
      btn.textContent = prettyCombo(currentToggleKey);
      document.removeEventListener("keydown", onKey, true);
      return;
    }
    const combo = eventCombo(e);
    if (!combo) return; // still holding a modifier alone
    currentToggleKey = combo;
    capturingKey = false;
    btn.textContent = prettyCombo(currentToggleKey);
    document.removeEventListener("keydown", onKey, true);
    save();
  };
  document.addEventListener("keydown", onKey, true);
});

load();
