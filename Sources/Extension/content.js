// Safari Web Extensions expose `browser.*` (promise-based). Alias it to
// `chrome` so the desktop code path runs unchanged.
if (typeof window !== "undefined" && !window.chrome && typeof browser !== "undefined") {
  try { window.chrome = browser; } catch (_) {}
}
(() => {
  "use strict";
  if (window.__SQ_LOADED__) return;
  window.__SQ_LOADED__ = true;

  const DEFAULTS = {
    cf_enabled: true,
    cf_auto: true,
    cf_depth: 4,
    cf_show_all: false,
    cf_my_side: "auto",
    cf_arrow_color: "#00D25A",
    cf_toggle_key: "ctrl+shift+s"
  };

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
  let toggleKeyRegistered = false;
  function registerToggleKey() {
    if (toggleKeyRegistered) return;
    toggleKeyRegistered = true;
    window.addEventListener("keydown", (e) => {
      const wanted = String(settings.cf_toggle_key || "").toLowerCase();
      if (!wanted) return;
      const t = e.target;
      const tag = (t && t.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (t && t.isContentEditable)) return;
      if (eventCombo(e) === wanted) {
        e.preventDefault();
        chrome.storage.sync.set({ cf_enabled: !settings.cf_enabled }).catch(() => {});
      }
    }, true);
  }

  function arrowColor() {
    const c = String(settings.cf_arrow_color || "").trim();
    return /^#[0-9a-f]{6}$/i.test(c) ? c : "#00D25A";
  }
  function hexToRgba(hex, alpha) {
    const h = hex.replace("#", "");
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  function applyArrowColorSettings() {
    const poly = document.querySelector("#cf-arrowhead polygon");
    if (poly) poly.setAttribute("fill", arrowColor());
    if (lastLines.length && settings.cf_enabled) drawBestMoves(lastLines);
  }

  const LINE_STYLES = [
    { stroke: "rgba(0, 210, 90, 0.95)", marker: "cf-arrowhead", width: 10, opacity: 0.95, badge: "#1f6b3a", label: "#bff0c4" },
    { stroke: "rgba(80, 160, 255, 0.90)", marker: "cf-arrowhead2", width: 7, opacity: 0.70, badge: "#224a6e", label: "#bcd9ff" },
    { stroke: "rgba(255, 180, 60, 0.85)", marker: "cf-arrowhead2", width: 5, opacity: 0.55, badge: "#6b4a1f", label: "#ffe0b0" }
  ];

  const START_PLACEMENT = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR";

  let settings = { ...DEFAULTS };
  let lastFen = null;
  let lastAnalyzeAt = 0;
  let analyzing = false;
  let panel = null;
  let arrowSvg = null;
  let observer = null;
  let scheduled = null;
  let manualOrientation = null; // "w" | "b" | null
  let cachedBoardEl = null;
  let lastLines = [];
  let lastBoardInfo = null;
  let activated = false;
  let recentFens = [];
  // Stateful turn tracking: { placement, turn, fen } of the last good read.
  let track = null;

  const engine = () => window.StqrEngine || null;

  function log(...args) { console.log("[StqrChess]", ...args); }

  async function loadSettings() {
    try {
      const data = await chrome.storage.sync.get(DEFAULTS);
      settings = { ...settings, ...data };
    } catch (_) {}
  }

  function applyEnabled() {
    const on = !!settings.cf_enabled;
    if (panel) panel.style.display = on ? "block" : "none";
    const badge = document.getElementById("cf-eval-badge");
    if (badge) badge.style.display = "none";
    if (arrowSvg) arrowSvg.style.visibility = on ? "visible" : "hidden";
    if (!on) {
      clearArrows();
      if (scheduled) { clearTimeout(scheduled); scheduled = null; }
      if (observer) { observer.disconnect(); observer = null; }
      lastLines = [];
    } else {
      ensurePanel();
      ensureArrowLayer();
      if (panel) panel.style.display = "block";
      if (arrowSvg) arrowSvg.style.visibility = "visible";
      startObserver();
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    for (const k of Object.keys(changes)) settings[k] = changes[k].newValue;
    applyEnabled();
    if (changes.cf_arrow_color) applyArrowColorSettings();
    if (settings.cf_enabled) scheduleAnalyze(200, true);
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg?.type) return;
    if (msg.type === "SQ_PING") {
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "SQ_TOGGLE") {
      chrome.storage.sync.set({ cf_enabled: !settings.cf_enabled }).catch(() => {});
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "SQ_ANALYZE_NOW") {
      if (!settings.cf_enabled) {
        chrome.storage.sync.set({ cf_enabled: true }).catch(() => {});
      }
      activate();
      applyEnabled();
      const info = readBoard();
      if (info && info.fen) {
        analyzeFen(info.fen, true);
        sendResponse({ ok: true, board: true, fen: info.fen });
      } else {
        setStatus("No board recognized here.\nMake sure a chess.com game board is on screen.");
        sendResponse({ ok: true, board: false, fen: "" });
      }
      return;
    }
  });

  function ensurePanel() {
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = "cf-panel";
    panel.innerHTML = `
      <div id="cf-header">
        <span id="cf-title">♞ StqrChess</span>
        <button id="cf-toggle-mini" title="Minimize">_</button>
      </div>
      <div id="cf-body">
        <div id="cf-status">Starting...</div>
        <ol id="cf-moves"></ol>
        <div id="cf-controls">
          <button class="cf-btn" id="cf-run">Analyze</button>
          <button class="cf-btn" id="cf-clear">Clear</button>
        </div>
        <div id="cf-controls" style="margin-top:6px;">
          <button class="cf-btn" id="cf-flip">Flip side</button>
          <button class="cf-btn" id="cf-myside">Side: auto</button>
        </div>
        <label id="cf-showall-row"><input type="checkbox" id="cf-showall"> show 3 moves</label>
        <label id="cf-arrowcolor-row">Arrow colour <input type="color" id="cf-arrow-color" value="#00d25a"></label>
        <input id="cf-fen" placeholder="Manual FEN (fallback) + Enter" spellcheck="false" />
        <div id="cf-debug" style="margin-top:8px;opacity:.75;font-size:10px;white-space:pre-wrap;"></div>
      </div>
    `;
    document.documentElement.appendChild(panel);

    panel.querySelector("#cf-run").addEventListener("click", () => scheduleAnalyze(0, true));
    panel.querySelector("#cf-clear").addEventListener("click", () => { clearArrows(); setMoves([]); setStatus("Arrows cleared."); });
    panel.querySelector("#cf-flip").addEventListener("click", () => {
      manualOrientation = manualOrientation === null ? "b" : (manualOrientation === "b" ? "w" : null);
      track = null;
      lastFen = null;
      setDebug(`Manual orientation: ${manualOrientation || "auto"}`);
      scheduleAnalyze(0, true);
    });
    const mySideBtn = panel.querySelector("#cf-myside");
    const sideLabel = () => `Side: ${settings.cf_my_side === "w" ? "white" : settings.cf_my_side === "b" ? "black" : "auto"}`;
    mySideBtn.textContent = sideLabel();
    mySideBtn.addEventListener("click", () => {
      settings.cf_my_side = settings.cf_my_side === "auto" ? "w" : (settings.cf_my_side === "w" ? "b" : "auto");
      chrome.storage.sync.set({ cf_my_side: settings.cf_my_side });
      mySideBtn.textContent = sideLabel();
      lastFen = null;
      scheduleAnalyze(0, false);
    });
    const showAll = panel.querySelector("#cf-showall");
    showAll.checked = !!settings.cf_show_all;
    showAll.addEventListener("change", (e) => {
      settings.cf_show_all = e.currentTarget.checked;
      chrome.storage.sync.set({ cf_show_all: settings.cf_show_all });
      if (lastLines.length) drawBestMoves(lastLines);
    });
    const arrowColorInput = panel.querySelector("#cf-arrow-color");
    arrowColorInput.value = arrowColor();
    arrowColorInput.addEventListener("input", (e) => {
      settings.cf_arrow_color = e.currentTarget.value.toUpperCase();
      chrome.storage.sync.set({ cf_arrow_color: settings.cf_arrow_color });
      applyArrowColorSettings();
    });
    panel.querySelector("#cf-toggle-mini").addEventListener("click", () => {
      const body = panel.querySelector("#cf-body");
      body.style.display = body.style.display === "none" ? "block" : "none";
    });
    panel.querySelector("#cf-fen").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const fen = e.currentTarget.value.trim();
        if (fen) analyzeFen(fen, true);
      }
    });
    makeDraggable(panel, panel.querySelector("#cf-header"));
    return panel;
  }

  function makeDraggable(el, handle) {
    let dragging = false, sx = 0, sy = 0, sl = 0, st = 0;
    handle.addEventListener("mousedown", (e) => {
      dragging = true;
      sx = e.clientX; sy = e.clientY;
      const rect = el.getBoundingClientRect();
      sl = rect.left; st = rect.top;
      el.style.right = "auto"; el.style.bottom = "auto";
      el.style.left = sl + "px"; el.style.top = st + "px";
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      el.style.left = (sl + (e.clientX - sx)) + "px";
      el.style.top = (st + (e.clientY - sy)) + "px";
    });
    window.addEventListener("mouseup", () => { dragging = false; });
  }

  function setStatus(text) { ensurePanel(); panel.querySelector("#cf-status").textContent = text; }
  function setDebug(text) { ensurePanel(); panel.querySelector("#cf-debug").textContent = text || ""; }

  function setMoves(lines) {
    ensurePanel();
    lastLines = lines || [];
    const ol = panel.querySelector("#cf-moves");
    ol.innerHTML = "";
    lastLines.slice(0, 3).forEach((line, i) => {
      const st = LINE_STYLES[i] || LINE_STYLES[2];
      const li = document.createElement("li");
      const score = typeof line.scoreCp === "number" ? formatScore(line.scoreCp) : (line.scoreText || "?");
      li.innerHTML = `<span class="cf-badge" style="background:${st.badge};color:${st.label}">${i + 1}. ${escapeHtml(score)}</span>${escapeHtml(line.uci || line.san || "")}`;
      ol.appendChild(li);
    });
  }

  function formatScore(cp) {
    if (Math.abs(cp) > 9000) return cp > 0 ? "#+" : "#-";
    const v = (cp / 100).toFixed(2);
    return (cp > 0 ? "+" : "") + v;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;" }[c]));
  }

  function ensureArrowLayer() {
    if (arrowSvg && document.documentElement.contains(arrowSvg)) return arrowSvg;
    arrowSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    arrowSvg.setAttribute("id", "cf-arrow-layer");
    arrowSvg.style.left = "0"; arrowSvg.style.top = "0";
    arrowSvg.style.width = "100vw"; arrowSvg.style.height = "100vh";
    arrowSvg.innerHTML = `
      <defs>
        <marker id="cf-arrowhead" markerWidth="4" markerHeight="4" refX="2.5" refY="2" orient="auto">
          <polygon points="0 0, 4 2, 0 4" fill="rgba(0, 200, 90, 0.95)"></polygon>
        </marker>
        <marker id="cf-arrowhead2" markerWidth="4" markerHeight="4" refX="2.5" refY="2" orient="auto">
          <polygon points="0 0, 4 2, 0 4" fill="rgba(80, 160, 255, 0.9)"></polygon>
        </marker>
      </defs>`;
    document.documentElement.appendChild(arrowSvg);
    const poly = arrowSvg.querySelector("#cf-arrowhead polygon");
    if (poly) poly.setAttribute("fill", arrowColor());
    if (!settings.cf_enabled) arrowSvg.style.visibility = "hidden";
    return arrowSvg;
  }
  function clearArrows() {
    const svg = ensureArrowLayer();
    [...svg.querySelectorAll(".cf-arrow, .cf-hl")].forEach(n => n.remove());
    const badge = document.getElementById("cf-eval-badge");
    if (badge) badge.style.display = "none";
  }

  function drawSquareHighlight(rect, color, opacity) {
    const svg = ensureArrowLayer();
    const r = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    r.setAttribute("class", "cf-hl");
    r.setAttribute("x", rect.left + 2);
    r.setAttribute("y", rect.top + 2);
    r.setAttribute("width", Math.max(0, rect.width - 4));
    r.setAttribute("height", Math.max(0, rect.height - 4));
    r.setAttribute("rx", "6");
    r.setAttribute("fill", color);
    r.setAttribute("opacity", String(opacity));
    svg.appendChild(r);
  }

  function ensureEvalBadge() {
    let el = document.getElementById("cf-eval-badge");
    if (el) return el;
    el = document.createElement("div");
    el.id = "cf-eval-badge";
    document.documentElement.appendChild(el);
    return el;
  }

  function updateEvalBadge(boardInfo, line) {
    const el = ensureEvalBadge();
    const cp = line && typeof line.scoreCp === "number" ? line.scoreCp : null;
    const txt = cp == null ? (line?.scoreText || "?") : formatScore(cp);
    el.textContent = `${txt}  ${line?.uci || ""}`.trim();
    el.style.left = (boardInfo.rect.left + boardInfo.rect.width - 8) + "px";
    el.style.top = Math.max(4, boardInfo.rect.top - 30) + "px";
    el.style.color = cp == null ? "#dcebdc" : (cp >= 0 ? "#9df0a8" : "#ff9d9d");
    el.style.display = "block";
  }

  function drawArrow(fromRect, toRect, color, width, markerId, opacity) {
    const svg = ensureArrowLayer();
    const x1 = fromRect.left + fromRect.width / 2;
    const y1 = fromRect.top + fromRect.height / 2;
    const x2 = toRect.left + toRect.width / 2;
    const y2 = toRect.top + toRect.height / 2;
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("class", "cf-arrow");
    line.setAttribute("x1", x1); line.setAttribute("y1", y1);
    line.setAttribute("x2", x2); line.setAttribute("y2", y2);
    line.setAttribute("stroke", color);
    line.setAttribute("stroke-width", String(width));
    line.setAttribute("stroke-linecap", "round");
    line.setAttribute("marker-end", `url(#${markerId})`);
    line.setAttribute("opacity", String(opacity));
    svg.appendChild(line);
  }

  // ---------- chess.com board reading ----------
  function isVisibleBoardEl(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width < 160 || rect.height < 160) return false;
    const ratio = rect.width / rect.height;
    return ratio > 0.8 && ratio < 1.25;
  }

  function getBoardElement() {
    if (cachedBoardEl && document.documentElement.contains(cachedBoardEl) && isVisibleBoardEl(cachedBoardEl)) return cachedBoardEl;
    const selectors = ['wc-chess-board', '[id^="board-play"]', 'chess-board'];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisibleBoardEl(el) && el.querySelectorAll("div.piece").length >= 8) {
          cachedBoardEl = el;
          return el;
        }
      }
    }
    return null;
  }

  function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }
  function rankFileToIndex(rank, file) { return (8 - rank) * 8 + file; } // a8=0, rank 1..8

  function detectOrientation(boardEl) {
    if (manualOrientation) return manualOrientation;
    // Coordinate labels are authoritative: the topmost rank label tells all.
    const labels = [...boardEl.querySelectorAll("text")].filter(n => /^[1-8]$/.test((n.textContent || "").trim()));
    if (labels.length >= 2) {
      labels.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      const top = (labels[0].textContent || "").trim();
      if (top === "8") return "w";
      if (top === "1") return "b";
    }
    // chess.com marks a flipped board with the `flipped` class.
    if (boardEl.classList && boardEl.classList.contains("flipped")) return "b";
    return "w";
  }

  function mySide(orientation) {
    if (settings.cf_my_side === "w" || settings.cf_my_side === "b") return settings.cf_my_side;
    return orientation === "b" ? "b" : "w";
  }

  function squareCenter(boardRect, file, rank, orientation) {
    const sqW = boardRect.width / 8;
    const sqH = boardRect.height / 8;
    const vf = orientation === "w" ? file : 7 - file;
    const vr = orientation === "w" ? 7 - rank : rank;
    return { left: boardRect.left + vf * sqW, top: boardRect.top + vr * sqH, width: sqW, height: sqH };
  }

  // Primary read: chess.com encodes every piece as
  // <div class="piece br square-88"> where square-XY = file digit X (1=a)
  // then rank digit Y. These are ACTUAL coordinates, so orientation does
  // not matter for the position itself.
  function readBoardSquareClasses(boardEl) {
    const board = Array(64).fill(null);
    let n = 0;
    for (const el of boardEl.querySelectorAll("div.piece")) {
      const tokens = (el.getAttribute("class") || "").split(/\s+/);
      const tc = tokens.find(t => /^[wb][pnbrqk]$/.test(t));
      const sq = tokens.find(t => /^square-\d{2}$/.test(t));
      if (!tc || !sq) continue;
      const file = Number(sq[7]) - 1;
      const rank = Number(sq[8]);
      if (file < 0 || file > 7 || rank < 1 || rank > 8) continue;
      board[rankFileToIndex(rank, file)] = { color: tc[0], type: tc[1] };
      n++;
    }
    return n >= 2 ? board : null;
  }

  // Geometric fallback for layouts without square classes: piece centers.
  function readBoardGeometric(boardEl, rect, orientation) {
    const board = Array(64).fill(null);
    for (const el of boardEl.querySelectorAll("div.piece")) {
      const tokens = (el.getAttribute("class") || "").split(/\s+/);
      const tc = tokens.find(t => /^[wb][pnbrqk]$/.test(t));
      if (!tc) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) continue;
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      if (cx < rect.left - 2 || cx > rect.right + 2 || cy < rect.top - 2 || cy > rect.bottom + 2) continue;
      const vf = clamp(Math.floor(((cx - rect.left) / rect.width) * 8), 0, 7);
      const vr = clamp(Math.floor(((cy - rect.top) / rect.height) * 8), 0, 7);
      const file = orientation === "w" ? vf : 7 - vf;
      const rank = orientation === "w" ? 7 - vr : vr;
      board[rankFileToIndex(rank + 1, file)] = { color: tc[0], type: tc[1] };
    }
    return board;
  }

  function countKings(board) {
    let w = 0, b = 0;
    for (const p of board) if (p && p.type === "k") { if (p.color === "w") w++; else b++; }
    return { w, b };
  }

  function boardPlacement(board) {
    let fen = "";
    for (let row = 0; row < 8; row++) {
      let empty = 0;
      for (let col = 0; col < 8; col++) {
        const p = board[row * 8 + col];
        if (!p) { empty++; continue; }
        if (empty) { fen += String(empty); empty = 0; }
        fen += p.color === "w" ? p.type.toUpperCase() : p.type.toLowerCase();
      }
      if (empty) fen += String(empty);
      if (row < 7) fen += "/";
    }
    return fen;
  }

  function boardToFen(board, turn) {
    const fen = boardPlacement(board);
    const at = (sq) => {
      const file = "abcdefgh".indexOf(sq[0]);
      const rank = Number(sq[1]);
      return board[rankFileToIndex(rank, file)];
    };
    const is = (sq, color, type) => { const p = at(sq); return !!p && p.color === color && p.type === type; };
    let rights = "";
    if (is("e1", "w", "k")) {
      if (is("h1", "w", "r")) rights += "K";
      if (is("a1", "w", "r")) rights += "Q";
    }
    if (is("e8", "b", "k")) {
      if (is("h8", "b", "r")) rights += "k";
      if (is("a8", "b", "r")) rights += "q";
    }
    return fen + ` ${turn} ${rights || "-"} - 0 1`;
  }

  // Whose clock is ticking? chess.com highlights it with .clock-player-turn;
  // the clock element carries clock-white / clock-black (possibly inherited
  // from a wrapper). Positional fallback: top clock = opponent.
  function detectClockTurn(boardEl, orientation) {
    const act = document.querySelector(".clock-player-turn");
    if (!act) return null;
    let el = act;
    for (let i = 0; i < 6 && el; i++, el = el.parentElement) {
      const cls = ((typeof el.className === "string" ? el.className : "") || "").toLowerCase();
      if (cls.includes("clock-black")) return "b";
      if (cls.includes("clock-white")) return "w";
    }
    const r = act.getBoundingClientRect();
    const br = boardEl.getBoundingClientRect();
    if (r.height > 0 && br.height > 0) {
      const isTop = (r.top + r.height / 2) < (br.top + br.height / 2);
      return isTop ? (orientation === "w" ? "b" : "w") : orientation;
    }
    return null;
  }

  function detectTurn(boardEl, board, orientation) {
    const placement = boardPlacement(board);
    const eng = engine();
    // 1) Transition tracking: if this placement follows from the last one by
    //    exactly one legal move, the mover is known for certain.
    if (eng && track && track.placement && track.placement !== placement && track.fen) {
      const t = eng.transitionTurn(track.fen, placement);
      if (t) {
        track = { placement, turn: t, fen: boardToFen(board, t) };
        return t;
      }
      track = null; // unexplained jump (new game, undo, bad read)
    }
    if (track && track.placement === placement && track.turn) return track.turn;
    // 2) Active clock highlight.
    const clock = detectClockTurn(boardEl, orientation);
    if (clock) {
      track = { placement, turn: clock, fen: boardToFen(board, clock) };
      return clock;
    }
    // 3) Starting position is always White to move.
    if (placement === START_PLACEMENT) {
      track = { placement, turn: "w", fen: boardToFen(board, "w") };
      return "w";
    }
    // 4) Last resort: the side at the bottom (usually the player), corrected
    //    downstream if the resulting position is illegal.
    const dflt = orientation;
    track = { placement, turn: dflt, fen: boardToFen(board, dflt) };
    return dflt;
  }

  function pieceLooksSane(board) {
    const kings = countKings(board);
    if (kings.w !== 1 || kings.b !== 1) return false;
    let w = 0, b = 0;
    for (let i = 0; i < 64; i++) {
      const p = board[i];
      if (!p) continue;
      if (p.color === "w") w++; else b++;
      if (p.type === "p" && (i < 8 || i >= 56)) return false; // pawn on back rank
    }
    return w <= 16 && b <= 16;
  }

  function readBoard() {
    const boardEl = getBoardElement();
    if (!boardEl) return null;
    const rect = boardEl.getBoundingClientRect();
    if (rect.width < 160 || rect.height < 160) return null;

    const orientation = detectOrientation(boardEl);
    let board = readBoardSquareClasses(boardEl);
    let source = "square-classes";
    if (!board || !pieceLooksSane(board)) {
      const geo = readBoardGeometric(boardEl, rect, orientation);
      if (geo && pieceLooksSane(geo)) { board = geo; source = "geometric"; }
      else if (!board) board = geo;
    }
    if (!board || !pieceLooksSane(board)) {
      const kings = board ? countKings(board) : { w: 0, b: 0 };
      setDebug(`board read rejected (kings ${kings.w}/${kings.b}, source=${source}). Try Flip side, or paste a FEN.`);
      lastBoardInfo = { boardEl, rect, orientation, board: null, fen: null };
      return null;
    }

    const turn = detectTurn(boardEl, board, orientation);
    const fen = boardToFen(board, turn);
    lastBoardInfo = { boardEl, rect, orientation, board, fen };
    setDebug(`source=${source} orient=${orientation} turn=${turn}`);
    return lastBoardInfo;
  }

  function findSquareRect(boardInfo, sqName) {
    const file = "abcdefgh".indexOf(sqName[0]);
    const rank = Number(sqName[1]) - 1;
    if (file < 0 || rank < 0) return null;
    return squareCenter(boardInfo.rect, file, rank, boardInfo.orientation);
  }

  function normalizeFen(fen) {
    if (!fen || typeof fen !== "string") return null;
    let f = fen.trim().replace(/^FEN:\s*/i, "").replace(/`/g, "").trim();
    const parts = f.split(/\s+/);
    if (parts.length === 1) f = f + " w - - 0 1";
    if (parts.length === 2) f = f + " - - 0 1";
    if (parts.length < 6) return null;
    const rows = parts[0].split("/");
    if (rows.length !== 8) return null;
    const valid = rows.every(r => /^[prnbqkPRNBQK1-8]+$/.test(r));
    if (!valid) return null;
    const turn = parts[1] === "b" ? "b" : "w";
    return [parts[0], turn, parts[2] || "-", parts[3] || "-", parts[4] || "0", parts[5] || "1"].join(" ");
  }

  // Does the best-move UCI start on a piece of the side to move in this FEN?
  // Guards against drawing arrows for a position the board does not show.
  function moveMatchesPosition(fen, uci) {
    if (!uci || uci.length < 4) return false;
    const parts = fen.split(" ");
    const placement = parts[0].split("/");
    const turn = parts[1];
    const file = "abcdefgh".indexOf(uci[0]);
    const rank = Number(uci[1]);
    if (file < 0 || !rank) return false;
    const row = placement[8 - rank];
    let col = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) { col += Number(ch); continue; }
      if (col === file) {
        return turn === "w" ? (ch === ch.toUpperCase()) : (ch === ch.toLowerCase());
      }
      col++;
    }
    return false;
  }

  // ---------- Analysis ----------
  async function analyzeFen(fen, force) {
    if (!settings.cf_enabled && !force) return;
    if (analyzing && !force) return;
    let norm = normalizeFen(fen);
    if (!norm) { setStatus("Invalid FEN."); return; }
    // Wrong turn leaves the side NOT to move in check: flip it and re-track.
    try {
      if (engine() && !engine().isPositionLegal(norm)) {
        const parts = norm.split(" ");
        parts[1] = parts[1] === "b" ? "w" : "b";
        norm = parts.join(" ");
        if (track && track.placement === norm.split(" ")[0]) track.turn = parts[1];
        setDebug(`Turn corrected by legality check -> ${parts[1]}`);
      }
    } catch (_) {}
    const now = Date.now();
    if (!force && now - lastAnalyzeAt < 800) return;

    const turn = norm.split(" ")[1] === "b" ? "b" : "w";
    const mine = mySide(lastBoardInfo?.orientation || "w");
    if (!force && turn !== mine) {
      setStatus(`Opponent to move (${turn === "w" ? "white" : "black"}).\nWaiting for your turn...`);
      setMoves([]);
      clearArrows();
      lastFen = norm;
      track = { placement: norm.split(" ")[0], turn, fen: norm };
      return;
    }

    analyzing = true;
    lastAnalyzeAt = now;
    lastFen = norm;
    track = { placement: norm.split(" ")[0], turn, fen: norm };
    if (norm.split(" ")[0] === START_PLACEMENT) recentFens = [];
    recentFens.push(norm);
    if (recentFens.length > 16) recentFens.shift();
    setStatus(`Position: ${norm.split(" ").slice(0, 2).join(" ")}\nCalculating...`);

    try {
      const result = await localEval(norm);
      if (!result || !result.lines || result.lines.length === 0) {
        setStatus("No move found. Paste the manual FEN in the field.");
        setMoves([]);
        clearArrows();
        return;
      }
      // Never draw a move the shown position cannot contain.
      const good = result.lines.filter(l => moveMatchesPosition(norm, l.uci));
      if (!good.length) {
        setStatus("Engine move does not match the board read — ignoring it.\nThe position may have changed; analyzing again.");
        setMoves([]);
        clearArrows();
        scheduleAnalyze(400, true);
        return;
      }
      setStatus(`Best: ${good[0].uci} (${formatScore(good[0].scoreCp)})\n${norm.split(" ")[1] === "b" ? "Black" : "White"} to move · depth ${settings.cf_depth}`);
      setMoves(good);
      drawBestMoves(good);
    } finally {
      analyzing = false;
    }
  }

  // ---- Engine worker: keeps deep searches off the page thread ----
  let engineWorker = null;
  let workerSeq = 0;
  const workerPending = new Map();

  function getWorker() {
    if (engineWorker) return engineWorker;
    try {
      engineWorker = new Worker(chrome.runtime.getURL("worker.js"));
      engineWorker.onmessage = (e) => {
        const { id, ok, result, error } = e.data || {};
        const pending = workerPending.get(id);
        if (!pending) return;
        workerPending.delete(id);
        if (ok) pending.resolve(result);
        else pending.reject(new Error(error || "worker error"));
      };
      engineWorker.onerror = () => {
        for (const p of workerPending.values()) p.reject(new Error("worker error"));
        workerPending.clear();
        engineWorker = null;
      };
    } catch (_) {
      engineWorker = null;
    }
    return engineWorker;
  }

  function workerAnalyze(fen, depth, history) {
    // Latest position wins: cancel a running search instead of queueing.
    if (engineWorker && workerPending.size) {
      engineWorker.terminate();
      engineWorker = null;
      for (const p of workerPending.values()) p.reject(new Error("superseded"));
      workerPending.clear();
    }
    const w = getWorker();
    if (!w) return null;
    const id = ++workerSeq;
    return new Promise((resolve, reject) => {
      workerPending.set(id, { resolve, reject });
      setTimeout(() => {
        if (!workerPending.has(id)) return;
        workerPending.delete(id);
        reject(new Error("worker timeout"));
      }, 20000);
      w.postMessage({ id, fen, depth, history });
    });
  }

  async function localEval(fen) {
    let depth = Math.max(1, Math.min(5, Number(settings.cf_depth) || 4));
    const pieces = (fen.split(" ")[0].match(/[a-zA-Z]/g) || []).length;
    if (pieces <= 8) depth = Math.min(6, depth + 2);
    if (pieces <= 5) depth = Math.min(7, depth + 1);
    const eng = engine();
    try {
      const viaWorker = workerAnalyze(fen, depth, recentFens);
      const r = viaWorker ? await viaWorker : eng.analyzeFen(fen, depth, recentFens);
      return { lines: r.lines || [] };
    } catch (e) {
      log("local eval error", e);
      try {
        const r = eng.analyzeFen(fen, 3, recentFens);
        return { lines: r.lines || [] };
      } catch (_) {
        return null;
      }
    }
  }

  function drawBestMoves(lines) {
    clearArrows();
    let boardInfo = lastBoardInfo;
    if (boardInfo && boardInfo.boardEl && document.documentElement.contains(boardInfo.boardEl)) {
      boardInfo = { ...boardInfo, rect: boardInfo.boardEl.getBoundingClientRect() };
      if (manualOrientation) boardInfo.orientation = manualOrientation;
    } else {
      boardInfo = readBoard();
    }
    if (!boardInfo || !boardInfo.rect) return;
    const shown = settings.cf_show_all ? lines.slice(0, 3) : lines.slice(0, 1);
    shown.forEach((line, i) => {
      const uci = (line.uci || "").trim();
      if (uci.length < 4) return;
      const fromRect = findSquareRect(boardInfo, uci.slice(0, 2));
      const toRect = findSquareRect(boardInfo, uci.slice(2, 4));
      if (!fromRect || !toRect) return;
      if (i === 0) {
        drawSquareHighlight(fromRect, hexToRgba(arrowColor(), 0.35), 0.9);
        drawSquareHighlight(toRect, hexToRgba(arrowColor(), 0.45), 0.95);
        updateEvalBadge(boardInfo, line);
      }
      const c = LINE_STYLES[i] || LINE_STYLES[2];
      const stroke = i === 0 ? arrowColor() : c.stroke;
      drawArrow(fromRect, toRect, stroke, c.width, c.marker, c.opacity);
    });
  }

  function scheduleAnalyze(delay, force) {
    if (scheduled) clearTimeout(scheduled);
    scheduled = setTimeout(async () => {
      scheduled = null;
      if (!settings.cf_enabled && !force) return;
      const info = readBoard();
      if (!info) {
        if (getBoardElement()) {
          setStatus("Board found, but the position could not be read.\nCheck the debug line below, or paste a manual FEN.");
        }
        return;
      }
      if (!force && info.fen === lastFen && Date.now() - lastAnalyzeAt < 2500) return;
      await analyzeFen(info.fen, force);
    }, delay);
  }

  function startObserver() {
    if (observer) observer.disconnect();
    observer = null;
    if (!settings.cf_enabled) return;
    const boardEl = getBoardElement();
    if (!boardEl) return;
    let debounce = null;
    observer = new MutationObserver(() => {
      if (!settings.cf_auto || !settings.cf_enabled) return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => scheduleAnalyze(120, false), 250);
    });
    observer.observe(boardEl, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
  }

  function activate() {
    if (activated) { ensurePanel(); return; }
    activated = true;
    ensurePanel();
    ensureArrowLayer();
    startObserver();
    window.__SQ_DEBUG__ = () => {
      const info = readBoard();
      log("debug", { info, lastFen, track });
      return info;
    };
    window.addEventListener("resize", () => { if (lastLines.length) drawBestMoves(lastLines); });
    window.addEventListener("scroll", () => { if (lastLines.length) drawBestMoves(lastLines); }, true);
  }

  async function init() {
    await loadSettings();
    registerToggleKey();
    ensurePanel();
    applyEnabled();
    if (!settings.cf_enabled) return;

    const maybe = getBoardElement();
    if (maybe) {
      activate();
      setStatus("StqrChess ready.");
      scheduleAnalyze(800, true);
    }

    // Light periodic check: boards that appear later (SPA navigation), and
    // re-observe if the board element was replaced.
    setInterval(() => {
      if (!settings.cf_enabled) return;
      const b = getBoardElement();
      if (!b) return;
      if (!activated) {
        activate();
        setStatus("Board detected. Analyzing...");
        scheduleAnalyze(200, true);
        return;
      }
      if (observer && lastBoardInfo && lastBoardInfo.boardEl !== b) {
        startObserver();
        track = null;
        lastFen = null;
      }
      if (settings.cf_auto) scheduleAnalyze(200, false);
    }, 3000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
