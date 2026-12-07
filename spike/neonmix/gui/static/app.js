// NEON MIX MAKER DJ screen. Vanilla JS, no build step, no dependencies.
//
// The controls speak logical names ({deck, name, value} in normalised scales)
// to the built-in engine (engine.js), which plays the audio right here in the
// page. The server reads the music on disk and runs the AI. Every control works
// with touch (multi-touch: each finger is its own pointer) and with a mouse.
"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

let S = null;              // latest snapshot of the engine, plus the AI's status
let ENG = null;            // the audio engine (engine.js)

// One page, several views: ?panel=decks|library|ai|hud shows one part full
// screen, so each part can sit on its own screen (the VITURE glasses' virtual
// canvases, see neonmix-xr). No panel, or ?panel=all, is the whole controller.
// Only a window that shows the decks runs the audio engine; the others follow
// it through the server (REMOTE is true for them).
const PANELS = ["all", "decks", "library", "ai", "hud"];
const PANEL = PANELS.includes(document.body.dataset.panel) ? document.body.dataset.panel : "all";
document.body.dataset.panel = PANEL;
const shows = (part) => PANEL === "all" || PANEL === part;
const REMOTE = !shows("decks");
// This window's id, kept across reloads, so the server can make sure only one
// window runs the audio engine (two would both play, and split the AI's moves).
const CID = (() => {
  const make = () => Math.random().toString(36).slice(2) + Date.now().toString(36);
  try { let c = sessionStorage.getItem("neon.cid"); if (!c) { c = make(); sessionStorage.setItem("neon.cid", c); } return c; } catch { return make(); }
})();
let standingBy = false;
let serverAI = null;       // AI status from the server
let lastFrameAt = 0;
const touched = new Map(); // "deck:name" -> time the DJ last moved it here (optimistic UI)
const local = new Map();   // "deck:name" -> value the DJ set here
const HOLD_LOCAL_MS = 400;

// ------------------------------------------------------------------ network
function post(path, body) {
  return fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) })
    .then((r) => r.json().catch(() => ({})))
    .catch(() => ({ ok: false, error: "no connection" }));
}

// continuous values: only the latest per control is sent, once per frame
function setCtl(deck, name, value, now = false) {
  const k = `${deck ?? "g"}:${name}`;
  touched.set(k, performance.now());
  local.set(k, value);
  ENG.set(deck, name, value);
}

function sendEvent(item) {
  if (item.t === "touch") ENG.touch(item.deck, item.down);
  else if (item.t === "jog") ENG.jog(item.deck, item.ticks);
  else if (item.t === "set") ENG.set(item.deck, item.name, item.value);
}
function press(deck, name, down) { ENG.press(deck, name, down); }

// value shown for a control: what the DJ just set here, else the engine's value
function val(deck, name, fallback = 0) {
  const k = `${deck ?? "g"}:${name}`;
  const t = touched.get(k);
  if (t && performance.now() - t < HOLD_LOCAL_MS) return local.get(k);
  const src = deck == null ? S?.global : S?.decks?.[deck];
  const v = src?.[name];
  return v == null ? fallback : v;
}

// -------------------------------------------------------------- gestures
// Pointer helper: calls move(dx, dy, e) with movement since the last event.
function drag(el, { down, move, up, dbl }) {
  let lastTap = 0;
  el.addEventListener("pointerdown", (e) => {
    if (e.button > 0) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const now = performance.now();
    if (dbl && now - lastTap < 300) { dbl(e); lastTap = 0; return; }
    lastTap = now;
    let lx = e.clientX, ly = e.clientY;
    down && down(e);
    const mv = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      move && move(ev.clientX - lx, ev.clientY - ly, ev);
      lx = ev.clientX; ly = ev.clientY;
    };
    const fin = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      el.removeEventListener("pointermove", mv);
      el.removeEventListener("pointerup", fin);
      el.removeEventListener("pointercancel", fin);
      up && up(ev);
    };
    el.addEventListener("pointermove", mv);
    el.addEventListener("pointerup", fin);
    el.addEventListener("pointercancel", fin);
  });
}

// hold buttons: value 1 while held, 0 on release
function holdButton(el, deck, name) {
  drag(el, { down: () => { el.classList.add("on"); press(deck, name, true); }, up: () => { el.classList.remove("on"); press(deck, name, false); } });
}

function toggleButton(el, deck, name) {
  el.addEventListener("pointerdown", (e) => { e.preventDefault(); setCtl(deck, name, val(deck, name) ? 0 : 1, true); });
}

// ------------------------------------------------------------------- knob
const ARC = 135; // degrees either side of top
function polar(cx, cy, r, deg) { const a = (deg - 90) * Math.PI / 180; return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; }
function arcPath(r, a0, a1) {
  const [x0, y0] = polar(24, 24, r, a0), [x1, y1] = polar(24, 24, r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)} A${r} ${r} 0 ${Math.abs(a1 - a0) > 180 ? 1 : 0} ${a1 > a0 ? 1 : 0} ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

function Knob({ deck = null, name, kind = "bipolar", def = kind === "bipolar" ? 0 : 0.5, label, kill, big = false }) {
  const el = document.createElement("div");
  el.className = "knob" + (big ? " big" : "");
  el.innerHTML = `<svg viewBox="0 0 48 48"><path class="track" d="${arcPath(21, -ARC, ARC)}"/><path class="val"/>
    <circle class="body" cx="24" cy="24" r="15"/><line class="ptr" x1="24" y1="24" x2="24" y2="11"/></svg><label>${label}</label>`;
  const valPath = $(".val", el), ptr = $(".ptr", el);
  const toU = (v) => kind === "bipolar" ? (v + 1) / 2 : v;
  const fromU = (u) => kind === "bipolar" ? u * 2 - 1 : u;
  let shown = null;
  function render() {
    const v = val(deck, name, def);
    const killed = kill ? !!val(deck, kill) : false;
    const key = v.toFixed(3) + killed;
    if (key === shown) return;
    shown = key;
    const deg = -ARC + toU(v) * ARC * 2;
    const from = kind === "bipolar" ? 0 : -ARC;
    valPath.setAttribute("d", Math.abs(deg - from) < 0.5 ? "" : arcPath(21, Math.min(from, deg), Math.max(from, deg)));
    ptr.setAttribute("transform", `rotate(${deg} 24 24)`);
    el.classList.toggle("killed", killed);
  }
  let u0 = 0;
  drag($("svg", el), {
    down: () => { u0 = toU(val(deck, name, def)); },
    move: (dx, dy, e) => {
      const fine = e.shiftKey ? 0.25 : 1;
      u0 = clamp(u0 + (dx - dy) / 180 * fine, 0, 1);
      let v = fromU(u0);
      if (kind === "bipolar" && Math.abs(v) < 0.025) v = 0; // detent at centre
      setCtl(deck, name, v);
    },
    dbl: () => setCtl(deck, name, def, true),
  });
  $("svg", el).addEventListener("wheel", (e) => {
    e.preventDefault();
    setCtl(deck, name, fromU(clamp(toU(val(deck, name, def)) - Math.sign(e.deltaY) * 0.02, 0, 1)));
  }, { passive: false });
  if (kill) {
    const b = document.createElement("span");
    b.className = "kill"; b.textContent = "KILL";
    b.addEventListener("pointerdown", (e) => { e.preventDefault(); setCtl(deck, kill, val(deck, kill) ? 0 : 1, true); });
    el.appendChild(b);
  }
  el.render = render;
  return el;
}

// ------------------------------------------------------------------ fader
function Fader(el, { deck = null, name, kind = "unipolar", def = kind === "bipolar" ? 0 : 1, horizontal = false, invert = false }) {
  el.classList.add("fader", horizontal ? "h" : "v");
  el.innerHTML = `<div class="ticks"></div><div class="cap"></div>`;
  const cap = $(".cap", el);
  const toU = (v) => { let u = kind === "bipolar" ? (v + 1) / 2 : v; return invert ? 1 - u : u; };
  const fromU = (u) => { if (invert) u = 1 - u; return kind === "bipolar" ? u * 2 - 1 : u; };
  let shown = null;
  function len() { const r = el.getBoundingClientRect(); return horizontal ? r.width - 12 : r.height - 12; }
  function uAt(e) {
    const r = el.getBoundingClientRect();
    return clamp(horizontal ? (e.clientX - r.left - 6) / (r.width - 12) : 1 - (e.clientY - r.top - 6) / (r.height - 12), 0, 1);
  }
  function render() {
    const v = val(deck, name, def);
    if (v === shown) return;
    shown = v;
    const u = toU(v);
    if (horizontal) cap.style.left = `calc(6px + ${u} * (100% - 12px))`;
    else cap.style.top = `calc(6px + ${1 - u} * (100% - 12px))`;
  }
  let u0 = 0;
  drag(el, {
    down: (e) => {
      el.classList.add("drag");
      const onCap = e.target === cap || Math.abs(uAt(e) - toU(val(deck, name, def))) < 0.06;
      u0 = onCap ? toU(val(deck, name, def)) : uAt(e);
      if (!onCap) setCtl(deck, name, fromU(u0));
    },
    move: (dx, dy, e) => {
      const fine = e.shiftKey ? 0.25 : 1;
      u0 = clamp(u0 + (horizontal ? dx : -dy) / len() * fine, 0, 1);
      let v = fromU(u0);
      if (kind === "bipolar" && Math.abs(v) < 0.02) v = 0;
      setCtl(deck, name, v);
    },
    up: () => el.classList.remove("drag"),
    dbl: () => setCtl(deck, name, def, true),
  });
  el.render = render;
  return el;
}

// ---------------------------------------------------------------- platter
const TICKS_PER_TURN = 128;
const RPM = 33 + 1 / 3;

function Platter(canvas, deck) {
  const ctx = canvas.getContext("2d");
  let angle = 0, lastT = performance.now();
  let held = false, nudging = false, pendingTicks = 0, lastPointerAngle = 0, dragAngle = 0;
  const center = () => { const r = canvas.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, r.width / 2]; };
  const pointerAngle = (e) => { const [cx, cy] = center(); return Math.atan2(e.clientY - cy, e.clientX - cx); };

  drag(canvas, {
    down: (e) => {
      const [cx, cy, r] = center();
      const dist = Math.hypot(e.clientX - cx, e.clientY - cy) / r;
      nudging = dist > 0.8; // outer ring = pitch nudge, top = scratch
      held = !nudging;
      if (held) sendEvent({ t: "touch", deck, down: true });
      lastPointerAngle = pointerAngle(e);
      dragAngle = 0;
    },
    move: (_dx, _dy, e) => {
      const a = pointerAngle(e);
      let d = a - lastPointerAngle;
      if (d > Math.PI) d -= 2 * Math.PI;
      if (d < -Math.PI) d += 2 * Math.PI;
      lastPointerAngle = a;
      dragAngle += d;
      pendingTicks += d / (2 * Math.PI) * TICKS_PER_TURN;
      if (Math.abs(pendingTicks) >= 0.5) {
        const ticks = Math.round(pendingTicks * 100) / 100;
        pendingTicks = 0;
        sendEvent({ t: "jog", deck, ticks });
      }
    },
    up: () => {
      if (held) sendEvent({ t: "touch", deck, down: false });
      held = nudging = false;
    },
  });
  canvas.addEventListener("wheel", (e) => { e.preventDefault(); sendEvent({ t: "jog", deck, ticks: -Math.sign(e.deltaY) * 3 }); }, { passive: false });

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * dpr);
    if (!w) return;
    if (canvas.width !== w) { canvas.width = w; canvas.height = w; }
    const now = performance.now();
    const dt = (now - lastT) / 1000; lastT = now;
    const d = S?.decks?.[deck] || {};
    const playing = !!d.play_lit;
    const rate = 1 + (d.rate || 0) * (d.rate_range || 0.08);
    if (held) angle += 0; // follows the finger below
    else if (playing) angle += dt * RPM / 60 * 2 * Math.PI * rate;
    const shownAngle = angle + (held ? dragAngle : 0);
    const acc = getComputedStyle(canvas.closest(".deck")).getPropertyValue("--acc").trim() || "#0ff";
    const R = w / 2, c = R;
    ctx.clearRect(0, 0, w, w);
    // outer ring with progress
    const pos = d.position || 0;
    ctx.lineWidth = R * 0.06;
    ctx.strokeStyle = "rgba(255,255,255,0.06)";
    ctx.beginPath(); ctx.arc(c, c, R * 0.95, 0, 2 * Math.PI); ctx.stroke();
    ctx.strokeStyle = acc; ctx.shadowColor = acc; ctx.shadowBlur = R * 0.08;
    ctx.beginPath(); ctx.arc(c, c, R * 0.95, -Math.PI / 2, -Math.PI / 2 + pos * 2 * Math.PI); ctx.stroke();
    ctx.shadowBlur = 0;
    // hot cue ticks on the ring
    for (let n = 1; n <= 8; n++) {
      if (!d[`hotcue_${n}_status`] || !d.samples) continue;
      const f = d[`hotcue_${n}_pos`] / d.samples;
      const a = -Math.PI / 2 + f * 2 * Math.PI;
      ctx.strokeStyle = cueColor(d[`hotcue_${n}_color`]); ctx.lineWidth = R * 0.03;
      ctx.beginPath(); ctx.moveTo(c + Math.cos(a) * R * 0.88, c + Math.sin(a) * R * 0.88); ctx.lineTo(c + Math.cos(a) * R, c + Math.sin(a) * R); ctx.stroke();
    }
    // disc
    const g = ctx.createRadialGradient(c, c, R * 0.1, c, c, R * 0.86);
    g.addColorStop(0, "#1b1530"); g.addColorStop(1, "#0d0a18");
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(c, c, R * 0.86, 0, 2 * Math.PI); ctx.fill();
    // grooves
    ctx.strokeStyle = "rgba(255,255,255,0.035)"; ctx.lineWidth = 1;
    for (let r = R * 0.4; r < R * 0.84; r += R * 0.045) { ctx.beginPath(); ctx.arc(c, c, r, 0, 2 * Math.PI); ctx.stroke(); }
    // beat flash on the rim
    if (d.beat_active) {
      ctx.strokeStyle = acc; ctx.globalAlpha = 0.55; ctx.lineWidth = R * 0.02;
      ctx.beginPath(); ctx.arc(c, c, R * 0.86, 0, 2 * Math.PI); ctx.stroke(); ctx.globalAlpha = 1;
    }
    // rotating marker
    ctx.save(); ctx.translate(c, c); ctx.rotate(shownAngle);
    ctx.strokeStyle = held ? "#fff" : acc; ctx.lineWidth = R * 0.035; ctx.shadowColor = acc; ctx.shadowBlur = R * 0.1;
    ctx.beginPath(); ctx.moveTo(0, -R * 0.42); ctx.lineTo(0, -R * 0.82); ctx.stroke();
    ctx.restore(); ctx.shadowBlur = 0;
    // centre label
    ctx.fillStyle = held ? "rgba(255,255,255,0.12)" : "#120e22";
    ctx.strokeStyle = acc; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(c, c, R * 0.34, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
    ctx.fillStyle = "#efeaff"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.font = `700 ${R * 0.2}px "Space Grotesk", system-ui, sans-serif`;
    ctx.fillText(deck === 1 ? "A" : "B", c, c - R * 0.07);
    ctx.font = `${R * 0.085}px "Departure Mono", ui-monospace, monospace`;
    ctx.fillStyle = acc;
    ctx.fillText(held ? "SCRATCH" : nudging ? "NUDGE" : (d.bpm ? d.bpm.toFixed(1) : "--"), c, c + R * 0.14);
  }
  return { draw };
}

function cueColor(c) {
  if (c == null || c < 0) return "#b066ff";
  return "#" + Math.round(c).toString(16).padStart(6, "0");
}

// --------------------------------------------------------------- overview
// Stem colours and lane order (top to bottom), shared by both waveforms.
// Index into stemPeaks / stem controls: 0 vocals, 1 drums, 2 bass, 3 melody.
const STEM_COLORS = ["#7cff4f", "#00e5ff", "#ff2e88", "#ffd400"];
const STEM_SHORT = ["VOX", "DRM", "BAS", "MEL"];
const LANES = [0, 3, 2, 1]; // vocals, melody, bass, drums
const accOf = (canvas) => getComputedStyle(canvas.closest(".deck")).getPropertyValue("--acc").trim() || "#ff2e88";

// The whole track. Click or tap anywhere to go there: straight away when the
// deck is stopped, or on the next beat with a short crossfade while it plays.
// Drag while stopped to scrub.
function Overview(canvas, deck) {
  const ctx = canvas.getContext("2d");
  let img = null, acc = "", hoverX = -1, scrubbing = false;
  const D = () => ENG?.decks[deck];
  const frac = (e) => { const r = canvas.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1); };
  canvas.title = "Click anywhere to jump there (on the beat while playing)";
  drag(canvas, {
    down: (e) => {
      const d = D(); if (!d?.v.loaded) return;
      d.jumpTo(frac(e) * d.frames);
      scrubbing = !d.v.play;
    },
    move: (_dx, _dy, e) => { const d = D(); if (scrubbing && d && !d.v.play) d.seek(frac(e) * d.frames); },
    up: () => { scrubbing = false; },
  });
  canvas.addEventListener("pointermove", (e) => { const r = canvas.getBoundingClientRect(); hoverX = (e.clientX - r.left) / r.width; });
  canvas.addEventListener("pointerleave", () => { hoverX = -1; });

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    if (!acc) acc = accOf(canvas);
    const d = S?.decks?.[deck] || {}, E = D();
    ctx.clearRect(0, 0, w, h);
    if (!d.loaded || !E) {
      ctx.fillStyle = "rgba(160,150,200,0.35)"; ctx.font = `${h * 0.32}px "Departure Mono", monospace`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText("NO TRACK", w / 2, h / 2); return;
    }
    const pos = E.frames ? E.displayPos() / E.frames : 0;
    const pk = E.peaks, sp = E.stemPeaks;
    if (pk) {
      if (!img || img.pk !== pk || img.sp !== sp || img.width !== w || img.height !== h) img = renderOverview(pk, sp, w, h, acc);
      ctx.drawImage(img, 0, 0);
    }
    // played part: dimmed
    ctx.fillStyle = "rgba(6,4,14,0.55)"; ctx.fillRect(0, 0, pos * w, h);
    // song sections: a coloured band along the bottom, a faint tint above,
    // names where they fit, and a line at every phrase
    const st = E.structure;
    if (st && st.sections.length && d.duration) {
      const bandH = Math.max(5 * dpr, Math.round(h * 0.2));
      ctx.font = `${Math.max(7, Math.round(h * 0.17 / dpr)) * dpr}px "Departure Mono", monospace`; ctx.textBaseline = "top"; ctx.textAlign = "left";
      for (const sec of st.sections) {
        const x0 = sec.start / d.duration * w, x1 = Math.min(w, sec.end / d.duration * w), col = cueColor(sec.color);
        ctx.globalAlpha = 0.09; ctx.fillStyle = col; ctx.fillRect(x0, 0, x1 - x0, h - bandH);
        ctx.globalAlpha = 0.9; ctx.fillRect(x0, h - bandH, Math.max(1, x1 - x0 - dpr), bandH);
        ctx.globalAlpha = 1;
        const label = sec.name.replace("BREAKDOWN", "BREAK").replace("INSTRUMENTAL", "INST");
        if (x1 - x0 > ctx.measureText(label).width + 6 * dpr) { ctx.fillStyle = col; ctx.fillText(label, x0 + 3 * dpr, 2 * dpr); }
      }
      for (let b = st.phraseBar; st.downbeat + b * st.barSec < d.duration; b += st.phraseBars) {
        const x = Math.round((st.downbeat + b * st.barSec) / d.duration * w) + 0.5;
        ctx.strokeStyle = "rgba(230,225,255,0.18)"; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(x, h * 0.25); ctx.lineTo(x, h - bandH); ctx.stroke();
      }
    }
    // phrase grid (before the structure is ready): a line every 16 beats, brighter every 64
    const beats = (d.duration || 0) * (d.file_bpm || 0) / 60, off = (E.offset || 0) / (d.duration || 1);
    if (beats > 0 && !(st && st.sections.length)) {
      for (let b = 0; b < beats; b += 16) {
        const x = Math.round((off + b / beats) * w) + 0.5;
        ctx.strokeStyle = b % 64 === 0 ? "rgba(230,225,255,0.35)" : "rgba(230,225,255,0.13)";
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(x, b % 64 === 0 ? 0 : h * 0.25); ctx.lineTo(x, b % 64 === 0 ? h : h * 0.75); ctx.stroke();
      }
    }
    // loop
    if (d.loop_on && E.loop) { ctx.fillStyle = "rgba(120,255,160,0.25)"; ctx.fillRect(E.loop.start / E.frames * w, 0, Math.max(2, (E.loop.end - E.loop.start) / E.frames * w), h); }
    // cue point and hot cues
    if (E.cuePoint > 0) { const x = E.cuePoint / E.frames * w; ctx.fillStyle = "#ffb000"; ctx.beginPath(); ctx.moveTo(x - 5 * dpr, h); ctx.lineTo(x + 5 * dpr, h); ctx.lineTo(x, h - 7 * dpr); ctx.fill(); }
    for (let n = 1; n <= 8; n++) {
      if (!d[`hotcue_${n}_status`] || !d.samples) continue;
      const x = d[`hotcue_${n}_pos`] / d.samples * w;
      ctx.fillStyle = cueColor(d[`hotcue_${n}_color`]);
      ctx.fillRect(x - dpr / 2, 0, dpr, h);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x + 8 * dpr, 0); ctx.lineTo(x, 8 * dpr); ctx.fill();
    }
    // a jump waiting for its beat
    if (E.pendingJump) {
      const x = E.pendingJump.to / E.frames * w;
      ctx.strokeStyle = "#fff"; ctx.setLineDash([3 * dpr, 3 * dpr]); ctx.lineWidth = dpr;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); ctx.setLineDash([]);
    }
    // hover: where a click would go, and the time there
    if (hoverX >= 0 && d.duration) {
      const x = hoverX * w;
      ctx.fillStyle = "rgba(255,255,255,0.35)"; ctx.fillRect(x - dpr / 2, 0, dpr, h);
      ctx.font = `${9 * dpr}px "Departure Mono", monospace`; ctx.textBaseline = "top";
      const label = fmtTime(hoverX * d.duration).replace(/\.\d$/, "");
      ctx.textAlign = x > w - 50 * dpr ? "right" : "left";
      ctx.fillStyle = "#fff"; ctx.fillText(label, x + (ctx.textAlign === "left" ? 4 : -4) * dpr, 2 * dpr);
    }
    // playhead
    ctx.fillStyle = "#fff"; ctx.shadowColor = acc; ctx.shadowBlur = 8 * dpr;
    ctx.fillRect(pos * w - dpr, 0, 2 * dpr, h); ctx.shadowBlur = 0;
    if (d.ghost >= 0) { ctx.fillStyle = "rgba(255,212,0,0.85)"; ctx.fillRect(d.ghost * w - dpr / 2, 0, dpr, h); }
    if (d.loop_on) { ctx.fillStyle = "rgba(120,255,160,0.9)"; ctx.font = `${h * 0.26}px "Departure Mono", monospace`; ctx.textAlign = "left"; ctx.textBaseline = "alphabetic"; ctx.fillText("LOOP", 6 * dpr, h - 5 * dpr); }
  }
  return { draw };
}

// The overview image: the mix in the deck colour, or once stems are ready,
// the four stems layered in their own colours (so you can see where the
// vocals drop out, where the drums come back...).
function renderOverview(pk, sp, w, h, acc) {
  const c = document.createElement("canvas"); c.width = w; c.height = h; c.pk = pk; c.sp = sp;
  const g = c.getContext("2d"), n = pk.amp.length, mid = h / 2;
  const colMax = (arr, x) => {
    const i0 = Math.floor(x / w * n), i1 = Math.max(i0 + 1, Math.floor((x + 1) / w * n));
    let m = 0; for (let i = i0; i < i1 && i < n; i++) if (arr[i] > m) m = arr[i];
    return m;
  };
  if (sp) {
    g.globalCompositeOperation = "lighter";
    for (const j of [3, 2, 1, 0]) { // melody, bass, drums, vocals
      g.fillStyle = STEM_COLORS[j]; g.globalAlpha = 0.7;
      g.beginPath();
      for (let x = 0; x < w; x++) { const a = colMax(sp[j], x) * 0.95; g.rect(x, mid - a * mid, 1, a * h); }
      g.fill();
    }
    g.globalCompositeOperation = "source-over";
  } else {
    const layer = (arr, scale, color, alpha) => {
      g.fillStyle = color; g.globalAlpha = alpha; g.beginPath();
      for (let x = 0; x < w; x++) { const a = colMax(arr, x) * scale; g.rect(x, mid - a * mid, 1, a * h); }
      g.fill();
    };
    layer(pk.amp, 1, acc, 0.4); layer(pk.low, 0.9, acc, 0.9); layer(pk.high, 0.5, "#fff", 0.5);
  }
  g.globalAlpha = 1;
  return c;
}

// ------------------------------------------------------- scrolling waveform
// Zoomed waveform around the playhead. It's drawn once into tiles at the
// current zoom and the tiles slide past, moved by a playhead clock that runs
// every screen refresh, so it glides instead of stuttering. With stems ready
// it splits into four lanes (vocals, melody, bass, drums); a muted stem fades
// out of its lane. Drag to scratch, scroll to zoom, tap MIX/STEMS to switch.
const ZOOMS = [2, 3, 4, 6, 8, 12, 16, 24, 32];
const TILE = 512;
function Wave(canvas, deck) {
  const ctx = canvas.getContext("2d");
  let zi = 4; // 8 seconds across
  let held = false, acc = "", oAcc = "", view = "auto"; // auto (stems when ready) | mix | stems
  let cacheKey = "", tiles = new Map();
  const D = () => ENG?.decks[deck];
  const toggleRect = () => ({ w: 46, h: 14 }); // css px, top-left corner
  drag(canvas, {
    down: (e) => {
      const r = canvas.getBoundingClientRect(), t = toggleRect();
      if (e.clientX - r.left < t.w && e.clientY - r.top < t.h && D()?.stemPeaks) {
        view = showStems() ? "mix" : "stems"; return;
      }
      if (!D()?.v.loaded) return; held = true; ENG.touch(deck, true);
    },
    move: (dx) => {
      if (!held) return;
      const pxPerSec = canvas.clientWidth / ZOOMS[zi];
      ENG.jog(deck, -dx / pxPerSec / 1.8 * 128);
    },
    up: () => { if (held) ENG.touch(deck, false); held = false; },
  });
  canvas.addEventListener("wheel", (e) => { e.preventDefault(); zi = clamp(zi + (e.deltaY > 0 ? 1 : -1), 0, ZOOMS.length - 1); }, { passive: false });
  canvas.title = "Drag to scratch, scroll to zoom";
  const showStems = () => !!D()?.stemPeaks && view !== "mix";

  function tile(kind, k, h, pxPerSec) {
    const key = kind + ":" + k;
    let t = tiles.get(key);
    if (t) return t;
    const E = D();
    t = document.createElement("canvas"); t.width = TILE; t.height = h;
    const g = t.getContext("2d"), mid = h / 2, pps = E.peaks.pps;
    const cols = (arr, fn) => {
      const n = arr.length;
      for (let x = 0; x < TILE; x++) {
        const s0 = (k * TILE + x) / pxPerSec;
        const i0 = Math.floor(s0 * pps), i1 = Math.max(i0 + 1, Math.floor((s0 + 1 / pxPerSec) * pps));
        if (i1 <= 0 || i0 >= n) continue;
        let m = 0; for (let i = Math.max(0, i0); i < Math.min(n, i1); i++) if (arr[i] > m) m = arr[i];
        fn(x, m);
      }
    };
    const layer = (arr, scale, color, alpha) => {
      g.fillStyle = color; g.globalAlpha = alpha; g.beginPath();
      cols(arr, (x, a) => { a *= scale; g.rect(x, mid - a * mid, 1, Math.max(1, a * h)); });
      g.fill();
    };
    if (kind === "mix") {
      const pk = E.peaks;
      layer(pk.amp, 0.95, acc, 0.45); layer(pk.low, 0.85, acc, 1); layer(pk.high, 0.5, "#fff", 0.7);
    } else {
      const j = +kind.slice(1), arr = E.stemPeaks[j];
      layer(arr, 0.95, STEM_COLORS[j], 0.95);
      // a bright core so the hits read clearly
      g.globalAlpha = 0.55; g.fillStyle = "#fff"; g.beginPath();
      cols(arr, (x, a) => { a *= 0.3; g.rect(x, mid - a * mid, 1, a * h); });
      g.fill();
    }
    g.globalAlpha = 1;
    tiles.set(key, t);
    if (tiles.size > 96) tiles.delete(tiles.keys().next().value);
    return t;
  }

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    if (!acc) acc = accOf(canvas);
    ctx.clearRect(0, 0, w, h);
    const E = D();
    const mid = h / 2, cx = Math.round(w / 2);
    if (!E || !E.peaks || !E.v.loaded) {
      ctx.strokeStyle = "rgba(160,150,200,0.18)"; ctx.beginPath(); ctx.moveTo(0, mid); ctx.lineTo(w, mid); ctx.stroke();
      if (E?.loading) { ctx.fillStyle = acc; ctx.font = `${h * 0.2}px "Departure Mono", monospace`; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText("LOADING + ANALYSING…", cx, mid); }
      return;
    }
    const secs = ZOOMS[zi], pxPerSec = w / secs;
    const stems = showStems();
    const laneH = stems ? Math.floor(h / 4) : h;
    const key = [w, h, secs, stems, acc].join("|");
    if (key !== cacheKey || tiles.peaks !== E.peaks || tiles.sp !== E.stemPeaks) {
      tiles = new Map(); tiles.peaks = E.peaks; tiles.sp = E.stemPeaks; cacheKey = key;
    }
    const nowS = E.displayPos() / E.sr;
    const base = cx - nowS * pxPerSec; // x of the track's start
    const k0 = Math.floor(-base / TILE), k1 = Math.floor((w - base) / TILE);
    const trackTiles = Math.ceil(E.frames / E.sr * pxPerSec / TILE);
    // song sections, tinted under the waveform
    const st = E.structure;
    if (st) for (const sec of st.sections) {
      const x0 = base + sec.start * pxPerSec, x1 = base + sec.end * pxPerSec;
      if (x1 < 0 || x0 > w) continue;
      ctx.globalAlpha = 0.12; ctx.fillStyle = cueColor(sec.color); ctx.fillRect(x0, 0, x1 - x0, h); ctx.globalAlpha = 1;
    }
    // loop region (under the waveform)
    if (E.v.loop_on && E.loop) {
      const x0 = base + E.loop.start / E.sr * pxPerSec, x1 = base + E.loop.end / E.sr * pxPerSec;
      ctx.fillStyle = "rgba(120,255,160,0.13)"; ctx.fillRect(x0, 0, x1 - x0, h);
    }
    for (let k = Math.max(0, k0); k <= Math.min(trackTiles, k1); k++) {
      const x = base + k * TILE;
      if (!stems) { ctx.drawImage(tile("mix", k, h, pxPerSec), x, 0); continue; }
      LANES.forEach((j, lane) => {
        const lv = E.v[STEM_CTL[j]] ?? 1;
        ctx.globalAlpha = lv <= 0.02 ? 0.12 : 0.3 + 0.7 * lv;
        ctx.drawImage(tile("s" + j, k, laneH, pxPerSec), x, lane * laneH);
      });
      ctx.globalAlpha = 1;
    }
    // what's already played: dimmed
    ctx.fillStyle = "rgba(6,4,14,0.5)"; ctx.fillRect(0, 0, cx, h);
    if (stems) {
      ctx.fillStyle = "rgba(220,210,255,0.08)";
      for (let lane = 1; lane < 4; lane++) ctx.fillRect(0, lane * laneH, w, dpr);
    }
    // beat grid: faint beats, solid downbeats, bar numbers, brighter phrases (every 4 bars)
    const bpm = E.v.file_bpm;
    if (bpm) {
      const beat = 60 / bpm, t0 = nowS - secs / 2, t1 = nowS + secs / 2;
      const barPx = beat * 4 * pxPerSec, every = barPx > 34 * dpr ? 1 : barPx > 9 * dpr ? 4 : 16;
      ctx.font = `${8 * dpr}px "Departure Mono", monospace`; ctx.textAlign = "left"; ctx.textBaseline = "top";
      for (let b = Math.ceil((t0 - E.offset) / beat); E.offset + b * beat < t1; b++) {
        const x = Math.round(base + (E.offset + b * beat) * pxPerSec) + 0.5;
        const bar = ((b % 4) + 4) % 4 === 0;
        const phrase = st ? bar && (((Math.floor(b / 4) - st.phraseBar) % st.phraseBars) + st.phraseBars) % st.phraseBars === 0 : ((b % 16) + 16) % 16 === 0;
        if (!bar && beat * pxPerSec < 5 * dpr) continue;
        ctx.strokeStyle = phrase ? "rgba(255,255,255,0.6)" : bar ? "rgba(255,255,255,0.32)" : "rgba(220,210,255,0.1)";
        ctx.lineWidth = phrase ? 1.5 * dpr : 1;
        ctx.beginPath(); ctx.moveTo(x, bar ? 0 : h * 0.82); ctx.lineTo(x, h); if (!bar) { ctx.moveTo(x, 0); ctx.lineTo(x, h * 0.18); } ctx.stroke();
        const barNo = Math.floor(b / 4) + 1;
        if (bar && b >= 0 && (barNo - 1) % every === 0) { ctx.fillStyle = phrase ? "rgba(255,255,255,0.85)" : "rgba(220,210,255,0.5)"; ctx.fillText(String(barNo), x + 3 * dpr, 2 * dpr); }
      }
    }
    // the other deck's beats, as ticks along the bottom: when the two decks
    // are matched they sit right on this deck's grid lines
    const O = ENG.decks[deck === 1 ? 2 : 1];
    if (bpm && O.v.loaded && O.v.play && O.beatFrames) {
      const oPos = O.displayPos(), rO = O.rateNow || 0, rT = E.v.play ? (E.rateNow || E.tempo()) : E.tempo();
      if (rO > 0.1) {
        if (!oAcc) oAcc = getComputedStyle(document.querySelector(`.deck[data-deck="${O.n}"]`)).getPropertyValue("--acc").trim() || "#fff";
        const bfO = O.beatFrames, offO = O.offset * O.sr, span = secs / 2 / rT * O.sr * rO;
        ctx.fillStyle = oAcc;
        for (let kb = Math.ceil((oPos - span - offO) / bfO); offO + kb * bfO < oPos + span; kb++) {
          const f = offO + kb * bfO, x = cx + (f - oPos) / (O.sr * rO) * rT * pxPerSec;
          const big = ((kb % 4) + 4) % 4 === 0, s2 = (big ? 6 : 3.5) * dpr;
          ctx.beginPath(); ctx.moveTo(x - s2, h); ctx.lineTo(x + s2, h); ctx.lineTo(x, h - s2 * 1.6); ctx.fill();
        }
      }
    }
    // cue point and hot cues
    const mark = (frame, color, label) => {
      const x = base + frame / E.sr * pxPerSec;
      if (x < -20 || x > w + 20) return;
      ctx.fillStyle = color; ctx.fillRect(x - dpr, 0, 2 * dpr, h);
      ctx.beginPath(); ctx.moveTo(x, h); ctx.lineTo(x + 10 * dpr, h); ctx.lineTo(x, h - 10 * dpr); ctx.fill();
      if (label) { ctx.font = `bold ${9 * dpr}px "Departure Mono", monospace`; ctx.textAlign = "left"; ctx.textBaseline = "bottom"; ctx.fillStyle = "#000"; ctx.fillText(label, x + 1.5 * dpr, h - 0.5 * dpr); }
    };
    mark(E.cuePoint, "#ffb000", "");
    for (let n = 1; n <= 8; n++) if (E.v[`hotcue_${n}_status`]) mark(E.v[`hotcue_${n}_pos`], cueColor(E.v[`hotcue_${n}_color`]), String(n));
    // a jump waiting for its beat: dashed line where it will happen
    if (E.pendingJump && E.pendingJump.at >= 0) {
      const x = base + E.pendingJump.at / E.sr * pxPerSec;
      ctx.strokeStyle = "#fff"; ctx.setLineDash([4 * dpr, 4 * dpr]); ctx.lineWidth = 1.5 * dpr;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = "#fff"; ctx.font = `${8 * dpr}px "Departure Mono", monospace`; ctx.textAlign = "left"; ctx.textBaseline = "middle"; ctx.fillText("JUMP", x + 4 * dpr, mid);
    }
    // section names, where each section starts
    if (st) {
      ctx.font = `bold ${9 * dpr}px "Departure Mono", monospace`; ctx.textBaseline = "top"; ctx.textAlign = "left";
      for (const sec of st.sections) {
        const x = base + sec.start * pxPerSec;
        if (x < -120 * dpr || x > w) continue;
        const col = cueColor(sec.color), tw = ctx.measureText(sec.name).width + 8 * dpr;
        ctx.fillStyle = col; ctx.fillRect(x, 12 * dpr, 2 * dpr, h - 12 * dpr);
        ctx.fillRect(x, 12 * dpr, tw, 12 * dpr);
        ctx.fillStyle = "#06040e"; ctx.fillText(sec.name, x + 4 * dpr, 13.5 * dpr);
      }
    }
    // slip: where the track would be
    if (E.ghost >= 0) {
      const x = base + E.ghost / E.sr * pxPerSec;
      if (x > 0 && x < w) { ctx.fillStyle = "rgba(255,212,0,0.85)"; ctx.fillRect(x - dpr, 0, 2 * dpr, h); ctx.font = `${8 * dpr}px "Departure Mono", monospace`; ctx.textAlign = "left"; ctx.textBaseline = "bottom"; ctx.fillText("SLIP", x + 4 * dpr, h - 2 * dpr); }
    }
    // playhead
    ctx.fillStyle = "#fff"; ctx.shadowColor = acc; ctx.shadowBlur = 10 * dpr;
    ctx.fillRect(cx - dpr, 0, 2 * dpr, h); ctx.shadowBlur = 0;
    // labels: lane names, view switch, zoom
    ctx.font = `${8 * dpr}px "Departure Mono", monospace`; ctx.textBaseline = "top";
    if (stems) {
      ctx.textAlign = "left"; ctx.textBaseline = "bottom";
      LANES.forEach((j, lane) => {
        const lv = E.v[STEM_CTL[j]] ?? 1;
        ctx.fillStyle = lv <= 0.02 ? "rgba(160,150,200,0.45)" : STEM_COLORS[j];
        ctx.fillText(lv <= 0.02 ? STEM_SHORT[j] + " OFF" : STEM_SHORT[j], 4 * dpr, (lane + 1) * laneH - 2 * dpr);
      });
    } else {
      ctx.textAlign = "right"; ctx.fillStyle = "rgba(220,210,255,0.5)"; ctx.fillText(`${secs}s`, w - 4 * dpr, 2 * dpr);
    }
    if (E.stemPeaks) {
      const t = toggleRect();
      ctx.fillStyle = "rgba(6,4,14,0.8)"; ctx.fillRect(0, 0, t.w * dpr, t.h * dpr);
      ctx.strokeStyle = acc; ctx.lineWidth = dpr; ctx.strokeRect(0.5, 0.5, t.w * dpr - 1, t.h * dpr - 1);
      ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(stems ? "STEMS" : "MIX", t.w * dpr / 2, t.h * dpr / 2 + 0.5);
    }
  }
  return { draw };
}

// -------------------------------------------------------------------- deck
const LOOP_SIZES = [0.25, 0.5, 1, 2, 4, 8, 16, 32];
const JUMP_SIZES = [1, 4, 16, 32];
const ROLL_SIZES = [1 / 8, 1 / 4, 1 / 2, 1];
const ROLL_MOVES = [["CENSOR", "censor", "hold to reverse"], ["BRAKE", "brake", "stop"], ["SPINBACK", "spinback", "stop"], ["ECHO OUT", "echo_out", "stop"]];
const GRID_PADS = [["TAP", "grid_tap", "tap tempo"], ["HALF", "grid_half", "BPM ÷2"], ["DOUBLE", "grid_double", "BPM ×2"], ["BEAT HERE", "grid_here", "set beat"],
  ["◀ GRID", "grid_earlier", "nudge"], ["GRID ▶", "grid_later", "nudge"], ["BPM −", "bpm_down", "0.05"], ["BPM +", "bpm_up", "0.05"]];
const FX_NAMES = ["ECHO", "REVERB", "FLANGER", "PHASER", "GATE", "CRUSH"];
const FX_AMT = ["BEATS", "SIZE", "FDBK", "RES", "STEP", "DEPTH"];
const STEM_CTL = ["stem_vocals", "stem_drums", "stem_bass", "stem_melody"];
const STEM_LABELS = ["VOCALS", "DRUMS", "BASS", "MELODY"];
const STEM_PRESETS = [["ACAPELLA", [1, 0, 0, 0]], ["INSTRUMENTAL", [0, 1, 1, 1]], ["DRUMS + BASS", [0, 1, 1, 0]], ["ALL", [1, 1, 1, 1]]];
const STEM_STATE_TEXT = {
  none: "no stems yet · tap a pad to separate this track",
  queued: "stems queued…", running: "separating stems… (first time only)", loading: "loading stems…",
  error: "stem separation failed · tap to try again", off: "stem separation isn't installed on this computer",
};
const RANGES = [0.08, 0.16, 0.5];
const fmtSize = (s) => s >= 1 ? String(s) : `1/${Math.round(1 / s)}`;

function fmtTime(s) {
  s = Math.max(0, s);
  const m = Math.floor(s / 60), r = s - m * 60;
  return `${m}:${r.toFixed(1).padStart(4, "0")}`;
}

function buildDeck(section) {
  const deck = Number(section.dataset.deck);
  section.appendChild($("#deck-tpl").content.cloneNode(true));
  $(".dletter", section).textContent = deck === 1 ? "A" : "B";
  const renders = [];
  const pitch = Fader($(".pitchf", section), { deck, name: "rate", kind: "bipolar", def: 0, invert: true });
  renders.push(pitch.render);
  $$("[data-hold]", section).forEach((b) => holdButton(b, deck, b.dataset.hold));
  $$("[data-toggle]", section).forEach((b) => toggleButton(b, deck, b.dataset.toggle));
  const rangeBtn = $("[data-range]", section);
  rangeBtn.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const cur = val(deck, "rate_range", 0.08);
    const i = RANGES.findIndex((r) => Math.abs(r - cur) < 0.001);
    setCtl(deck, "rate_range", RANGES[(i + 1) % RANGES.length], true);
  });

  const platter = Platter($(".platter", section), deck);
  const overview = Overview($(".overview", section), deck);
  const wave = Wave($(".wave", section), deck);

  // performance pads
  const pads = $(".pads", section), grid = $(".padgrid", section);
  let mode = "cue", del = false;
  pads.dataset.mode = mode;
  const delBtn = $("[data-shift]", section);
  delBtn.addEventListener("pointerdown", (e) => { e.preventDefault(); del = !del; delBtn.classList.toggle("on", del); });
  $$(".padtabs [data-mode]", section).forEach((b) => b.addEventListener("pointerdown", (e) => {
    e.preventDefault(); mode = b.dataset.mode; pads.dataset.mode = mode;
    $$(".padtabs [data-mode]", section).forEach((x) => x.classList.toggle("on", x === b)); layout();
  }));
  const stemTab = $('.padtabs [data-mode="stem"]', section);
  const stemNote = document.createElement("div"); stemNote.className = "stemnote"; pads.insertBefore(stemNote, grid.nextSibling);
  const padEls = [];
  for (let i = 0; i < 8; i++) {
    const p = document.createElement("button");
    p.className = "pad"; grid.appendChild(p); padEls.push(p);
    let moved = 0, lvl0 = 0;
    drag(p, {
      down: () => { moved = 0; if (mode === "stem" && i < 4) lvl0 = val(deck, STEM_CTL[i], 1); else padDown(i); },
      move: (dx, dy) => {
        if (mode !== "stem" || i >= 4 || !val(deck, "stems_ready")) return;
        moved += Math.abs(dy);
        if (moved > 6) { lvl0 = clamp(lvl0 - dy / 120, 0, 1); setCtl(deck, STEM_CTL[i], lvl0); } // drag = level
      },
      up: () => { if (mode === "stem" && i < 4) { if (moved <= 6) padDown(i); } else padUp(i); },
    });
  }
  function padDown(i) {
    if (mode === "roll") {
      if (i < 4) { setCtl(deck, "roll_size", ROLL_SIZES[i], true); press(deck, "roll", true); }
      else press(deck, ROLL_MOVES[i - 4][1], true);
      return;
    }
    if (mode === "grid") { press(deck, GRID_PADS[i][1], true); press(deck, GRID_PADS[i][1], false); return; }
    if (mode === "sect") {
      const secs = ENG?.decks[deck]?.structure?.sections || [];
      const more = secs.length > 8 && i === 7;
      if (more) { sectPage = sectPage ? 0 : 7; sectKey = ""; return; }
      const n = sectPage + i + 1;
      if (n > secs.length) return;
      const name = del ? `section_loop_${n}` : `section_${n}`;
      press(deck, name, true); press(deck, name, false);
      if (del) { del = false; delBtn.classList.toggle("on", false); }
      return;
    }
    if (mode === "stem") {
      if (!val(deck, "stems_ready")) { ENG.prepareStems(deck); return; }
      if (i < 4) { setCtl(deck, STEM_CTL[i], val(deck, STEM_CTL[i], 1) > 0.5 ? 0 : 1); return; }
      const preset = STEM_PRESETS[i - 4][1];
      STEM_CTL.forEach((k, j) => setCtl(deck, k, preset[j]));
      return;
    }
    if (mode === "cue") {
      const n = i + 1;
      if (del) { press(deck, `hotcue_${n}_clear`, true); press(deck, `hotcue_${n}_clear`, false); del = false; delBtn.classList.remove("on"); }
      else press(deck, `hotcue_${n}`, true);
    } else if (mode === "loop") {
      const size = LOOP_SIZES[i];
      if (val(deck, "loop_on") && Math.abs(val(deck, "loop_size") - size) < 1e-3) { press(deck, "reloop", true); press(deck, "reloop", false); }
      else { setCtl(deck, "loop_size", size, true); press(deck, "loop_auto", true); press(deck, "loop_auto", false); }
    } else {
      const size = JUMP_SIZES[i % 4];
      setCtl(deck, "jump_size", size, true);
      const name = i < 4 ? "jump_back" : "jump_fwd";
      press(deck, name, true); press(deck, name, false);
    }
  }
  function padUp(i) {
    if (mode === "cue") press(deck, `hotcue_${i + 1}`, false);
    else if (mode === "roll") press(deck, i < 4 ? "roll" : ROLL_MOVES[i - 4][1], false);
  }
  let sectPage = 0, sectKey = "", cueKey = "";
  function layout() {
    sectKey = ""; cueKey = "";
    padEls.forEach((p, i) => {
      p.className = "pad"; p.style.removeProperty("--pc");
      if (mode === "cue") p.innerHTML = `<small>${i + 1}</small>CUE ${i + 1}`;
      else if (mode === "sect") p.innerHTML = "";
      else if (mode === "loop") p.innerHTML = `<small>LOOP</small>${fmtSize(LOOP_SIZES[i])}`;
      else if (mode === "roll") p.innerHTML = i < 4 ? `<small>ROLL</small>${fmtSize(ROLL_SIZES[i])}` : `<small>${ROLL_MOVES[i - 4][2]}</small>${ROLL_MOVES[i - 4][0]}`;
      else if (mode === "grid") p.innerHTML = `<small>${GRID_PADS[i][2]}</small>${GRID_PADS[i][0]}`;
      else if (mode === "stem") p.innerHTML = i < 4
        ? `<small>${["VOX", "DRM", "BAS", "MEL"][i]}</small>${STEM_LABELS[i]}<i class="lvl"></i>`
        : `<small>MIX</small>${STEM_PRESETS[i - 4][0]}`;
      else p.innerHTML = `<small>${i < 4 ? "◀ BACK" : "FWD ▶"}</small>${JUMP_SIZES[i % 4]}`;
    });
  }
  layout();

  const el = {
    title: $(".title", section), artist: $(".artist", section), bpm: $(".bpm b", section), key: $(".key b", section),
    elapsed: $(".el", section), rem: $(".rem", section), ratev: $(".ratev", section), range: rangeBtn,
    cue: $(".cue", section), play: $(".play", section),
  };
  el.phrase = $(".phrase", section); el.psec = $(".psec", section); el.psecHtml = null;
  el.pm = Array.from({ length: 8 }, () => $(".pmeter", section).appendChild(document.createElement("i")));
  const flags = $$("[data-toggle]", section).filter((b) => b.classList.contains("flag"));
  el.sync = $(".btn.sync", section); el.syncNote = $(".btn.sync small", section);
  el.key.parentElement.title = "Tap to match this key to the other deck";
  el.key.parentElement.addEventListener("pointerdown", (e) => { e.preventDefault(); setCtl(deck, "key_match", val(deck, "key_match") ? 0 : 1, true); });
  let lastTrack = "";

  function render() {
    renders.forEach((r) => r());
    platter.draw();
    overview.draw();
    wave.draw();
    const d = S?.decks?.[deck];
    if (!d) return;
    const t = d.track;
    const trackKey = d.loaded ? JSON.stringify(t) : "";
    if (trackKey !== lastTrack) {
      lastTrack = trackKey;
      el.title.textContent = !d.loaded ? "NO TRACK" : t?.title || "Unknown title";
      el.artist.textContent = !d.loaded ? "pick a track below, then LOAD (or tap A / B on the row)" : (t ? (t.artist || "") + (t.guess ? "  (best guess)" : "") : "title not found in library");
    }
    el.bpm.textContent = d.bpm ? d.bpm.toFixed(1) : "--.-";
    const heard = d.heard_key || d.track_key || d.key_name;
    el.key.textContent = heard && heard !== "unknown" ? heard : "--";
    el.key.classList.toggle("shifted", !!heard && heard !== d.key_name);
    const other = S.decks[deck === 1 ? 2 : 1];
    el.key.classList.toggle("ok", !!(d.loaded && other?.loaded && window.neonKeyCompatible?.(heard, other.heard_key || other.key_name)));
    el.sync.classList.toggle("lit", !!d.sync);
    el.sync.classList.toggle("gliding", !!d.sync && !d.sync_locked && !!d.play);
    el.syncNote.textContent = d.sync ? (d.sync_locked || !d.play ? "LOCKED" : "EASING IN") : d.leader ? "LEADER" : "";
    const dur = d.duration || 0, pos = d.position || 0;
    el.elapsed.textContent = fmtTime(pos * dur);
    const left = (1 - pos) * dur;
    el.rem.textContent = "-" + fmtTime(left);
    el.rem.classList.toggle("warn", d.loaded && d.play && left < 30);
    const range = d.rate_range || 0.08;
    el.range.textContent = `±${Math.round(range * 100)}%`;
    el.ratev.textContent = `${val(deck, "rate") * range * 100 >= 0 ? "+" : ""}${(val(deck, "rate") * range * 100).toFixed(2)}%`;
    el.cue.classList.toggle("lit", !!d.cue_lit);
    el.play.classList.toggle("lit", !!d.play_lit);
    flags.forEach((f) => f.classList.toggle("on", !!val(deck, f.dataset.toggle)));
    flags.find((f) => f.dataset.toggle === "slip")?.classList.toggle("slipping", !!d.slipping);
    // phrase meter: the 8 bars of this phrase (the current one lit with the
    // beat), the section here and the next one with a bar countdown
    const E = ENG?.decks[deck], st = E?.structure;
    const w = st && d.loaded ? E.where() : null;
    if (w) {
      const sc = w.section ? cueColor(w.section.color) : "";
      el.phrase.style.setProperty("--sc", sc || "var(--acc)");
      el.pm.forEach((c, k) => { c.className = k < w.inPhrase ? "on" : k === w.inPhrase ? (d.play && d.phrase_beat === 1 ? "now" : "on") : ""; if (k === 7 && w.inPhrase === 7) c.classList.add("last"); });
      const nxt = w.next ? ` → ${escapeHtml(w.next.name)} <small>${w.barsToNext <= 0.25 ? "now" : `in ${Math.ceil(w.barsToNext)}`}</small>` : "";
      const html = `<b>${escapeHtml(w.section ? w.section.name : "")}</b>${nxt}${d.armed ? " · <b>WAITING FOR PHRASE</b>" : ""}`;
      if (html !== el.psecHtml) { el.psec.innerHTML = html; el.psecHtml = html; }
    } else if (el.psecHtml !== (d.loaded ? "…" : "")) {
      el.pm.forEach((c) => { c.className = ""; });
      el.psec.innerHTML = d.loaded && d.file_bpm ? "<small>reading the song…</small>" : "";
      el.psecHtml = d.loaded ? "…" : "";
    }
    if (d.lufs != null) el.key.parentElement.title = `Tap to match this key to the other deck · loudness ${d.lufs} LUFS` + ((st?.keys?.length || 0) > 1 ? ` · key changes: ${st.keys.map((k) => `${k.key} at bar ${k.bar + 1}`).join(", ")}` : "");
    if (mode === "sect") {
      const secs = st?.sections || [];
      const key = secs.map((x) => x.name).join("|") + sectPage;
      if (key !== sectKey) {
        sectKey = key;
        padEls.forEach((p, i) => {
          const more = secs.length > 8 && i === 7, sec = secs[sectPage + i];
          p.className = "pad"; p.style.removeProperty("--pc");
          if (more) { p.innerHTML = `<small>${sectPage ? "1-7" : `8-${secs.length}`}</small>${sectPage ? "◀ BACK" : "MORE ▶"}`; return; }
          if (!sec) { p.innerHTML = ""; return; }
          p.classList.add("set"); p.style.setProperty("--pc", cueColor(sec.color));
          p.innerHTML = `<small>${sec.bars} BARS</small>${escapeHtml(sec.name)}`;
        });
      }
      const cur = (d.section_index || 0) - 1, queue = d.edit_queue || [];
      padEls.forEach((p, i) => {
        const idx = sectPage + i;
        if (secs.length > 8 && i === 7) return;
        p.classList.toggle("active", idx === cur);
        p.classList.toggle("armed", idx === d.pending_section);
        let q = p.querySelector("i.q");
        const pos = queue.indexOf(idx);
        if (pos >= 0) { if (!q) { q = document.createElement("i"); q.className = "q"; p.appendChild(q); } q.textContent = String(pos + 1); }
        else if (q) p.removeChild(q);
      });
      stemNote.textContent = !d.loaded ? "load a track to see its sections" : !secs.length ? "reading the song's structure…"
        : del ? "tap a section to loop it" : `tap: jump on the next ${d.phrase_sync ? "phrase" : "bar"} · tap more to queue a re-edit${queue.length ? ` (${queue.length} queued)` : ""} · DEL then tap: loop`;
    }
    if (mode === "cue") {
      const names = d.cue_names || {}, ck = JSON.stringify(names);
      if (ck !== cueKey) { cueKey = ck; padEls.forEach((p, i) => { p.innerHTML = `<small>${i + 1}</small>${escapeHtml(names[i + 1] || `CUE ${i + 1}`)}`; }); }
      padEls.forEach((p, i) => {
        const n = i + 1, status = d[`hotcue_${n}_status`];
        p.classList.toggle("set", !!status);
        p.classList.toggle("active", status === 2);
        if (status) p.style.setProperty("--pc", cueColor(d[`hotcue_${n}_color`])); else p.style.removeProperty("--pc");
      });
    } else if (mode === "loop") {
      padEls.forEach((p, i) => p.classList.toggle("active", !!d.loop_on && Math.abs((d.loop_size || 0) - LOOP_SIZES[i]) < 1e-3));
    } else if (mode === "roll") {
      padEls.forEach((p, i) => p.classList.toggle("active", i < 4 ? Math.abs((d.roll_on || 0) - ROLL_SIZES[i]) < 1e-4 : i === 4 && !!d.censor));
    } else if (mode === "grid") {
      stemNote.textContent = d.loaded ? `grid ${(d.file_bpm || 0).toFixed(2)} BPM · first beat ${((d.offset || 0) * 1000).toFixed(0)} ms · tap along 4+ times to set the tempo` : "load a track to edit its beat grid";
    } else if (mode === "stem") {
      const ready = !!d.stems_ready;
      pads.classList.toggle("stems-off", !ready);
      stemNote.textContent = ready ? "tap to mute · drag up/down for level" : STEM_STATE_TEXT[d.stem_state] || STEM_STATE_TEXT.none;
      padEls.forEach((p, i) => {
        if (i < 4) {
          const lv = ready ? val(deck, STEM_CTL[i], 1) : 0;
          p.style.setProperty("--lv", lv);
          p.classList.toggle("active", ready && lv > 0.02);
          p.classList.toggle("muted", ready && lv <= 0.02);
        } else {
          const pre = STEM_PRESETS[i - 4][1];
          p.classList.toggle("active", ready && STEM_CTL.every((k, j) => Math.abs(val(deck, k, 1) - pre[j]) < 0.02));
        }
      });
    }
    stemTab.classList.toggle("ready", !!d.stems_ready);
  }
  return render;
}

// ------------------------------------------------------------------ mixer
function buildMixer(root) {
  const renders = [];
  const add = (parent, k) => { parent.appendChild(k); renders.push(k.render); return k; };
  root.innerHTML = `<div class="strips"></div><div class="xf"><b>A</b><div class="xfader"></div><b>B</b></div>`;
  const strips = $(".strips", root);
  const pflEls = [], fxEls = [], vuEls = [], fxTypeEls = [];
  [1, null, 2].forEach((deck) => {
    if (deck === null) {
      // centre column: master section and the two FX units
      const c = document.createElement("div");
      c.className = "centre-col";
      strips.appendChild(c);
      add(c, Knob({ name: "master_gain", label: "MASTER", def: 0 }));
      add(c, Knob({ name: "head_mix", label: "CUE MIX", def: 0 }));
      add(c, Knob({ name: "head_gain", label: "PHONES", def: 0 }));
      const sep = document.createElement("span");
      sep.className = "kicker sep"; sep.textContent = "FX";
      c.appendChild(sep);
      for (const u of [1, 2]) {
        const tb = document.createElement("button");
        tb.className = "fxtype"; tb.title = `FX${u} effect: tap for the next one`;
        tb.addEventListener("pointerdown", (e) => { e.preventDefault(); setCtl(null, `fx${u}_type`, ((val(null, `fx${u}_type`, u - 1) | 0) + 1) % FX_NAMES.length, true); });
        c.appendChild(tb);
        add(c, Knob({ name: `fx${u}_mix`, kind: "unipolar", def: 0.5, label: `FX${u} MIX` }));
        const amt = add(c, Knob({ name: `fx${u}_meta`, kind: "unipolar", def: 0.5, label: `FX${u} AMT` }));
        fxTypeEls.push([tb, u, amt]);
      }
      return;
    }
    const s = document.createElement("div");
    s.className = "strip"; s.dataset.deck = deck;
    s.innerHTML = `<div class="lbl">${deck === 1 ? "A" : "B"}</div>`;
    strips.appendChild(s);
    add(s, Knob({ deck, name: "gain", label: "GAIN" }));
    add(s, Knob({ deck, name: "eq_high", label: "HI", kill: "kill_high" }));
    add(s, Knob({ deck, name: "eq_mid", label: "MID", kill: "kill_mid" }));
    add(s, Knob({ deck, name: "eq_low", label: "LOW", kill: "kill_low" }));
    add(s, Knob({ deck, name: "filter", label: "FILTER", big: true }));
    const fx = document.createElement("div");
    fx.className = "fxrow";
    fx.innerHTML = `<button data-fx="fx1">FX1</button><button data-fx="fx2">FX2</button>`;
    $$("button", fx).forEach((b) => { toggleButton(b, deck, b.dataset.fx); fxEls.push([b, deck]); });
    s.appendChild(fx);
    const pfl = document.createElement("button"); pfl.className = "pfl"; pfl.textContent = "CUE";
    pfl.title = "Send this deck to the headphones";
    toggleButton(pfl, deck, "pfl"); pflEls.push([pfl, deck]);
    s.appendChild(pfl);
    const vr = document.createElement("div");
    vr.className = "volrow";
    const vu = document.createElement("div"); vu.className = "vu"; vuEls.push([vu, deck]);
    const vol = document.createElement("div");
    if (deck === 1) vr.append(vol, vu); else vr.append(vu, vol);
    s.appendChild(vr);
    renders.push(Fader(vol, { deck, name: "volume", kind: "unipolar", def: 1 }).render);
  });
  renders.push(Fader($(".xfader", root), { name: "crossfader", kind: "bipolar", def: 0, horizontal: true }).render);
  return () => {
    renders.forEach((r) => r());
    pflEls.forEach(([b, d]) => b.classList.toggle("on", !!val(d, "pfl")));
    fxEls.forEach(([b, d]) => b.classList.toggle("on", !!val(d, b.dataset.fx)));
    fxTypeEls.forEach(([b, u, amt]) => {
      const t = val(null, `fx${u}_type`, u - 1) | 0;
      const txt = `FX${u} ${FX_NAMES[t]}`;
      if (b.textContent !== txt) { b.textContent = txt; const l = amt.querySelector("label"); if (l) l.textContent = `FX${u} ${FX_AMT[t]}`; }
    });
    vuEls.forEach(([v, d]) => v.style.setProperty("--lvl", S?.decks?.[d]?.vu || 0));
  };
}

// ---------------------------------------------------------- library + AI
// ---------------------------------------------------- built-in music browser
// A Linux directory tree (home, ~/Music, /, mounted drives) with the DJ's
// libraries on top, and a track table. Tap a row to select it (that's what a
// deck's LOAD and the AI's "load the selected track" use), double-tap to load
// onto a stopped deck, or tap A / B on the row. Mouse users can drag a row onto
// a deck.
const LIB = { selected: null, rows: [], dir: null, recursive: false, sort: null, played: new Map(), history: [],
  filter: { key: false, bpm: false, energy: "", todo: false }, marks: { saved: [], last: {} } };

function metaFromPath(path) {
  const stem = path.split("/").pop().replace(/\.[^.]+$/, "");
  const i = stem.indexOf(" - ");
  return i > 0 ? { artist: stem.slice(0, i).trim(), title: stem.slice(i + 3).trim() } : { artist: "", title: stem };
}

function loadToDeck(deck, row) {
  if (!ENG) return;
  const d = ENG.decks[deck];
  if (d.v.play) { addMsg({ who: "system", text: `Deck ${deck === 1 ? "A" : "B"} is playing. Stop it first, or load onto the other deck.` }); return; }
  ENG.loadPath(deck, row.path, row).catch((e) => addMsg({ who: "system", text: `Couldn't load ${row.title}: ${e.message}` }));
}

function freeDeck() {
  const a = ENG.decks[1].v, b = ENG.decks[2].v;
  if (!a.play && (!a.loaded || b.play)) return 1;
  if (!b.play) return 2;
  return 0;
}

function buildWebLibrary() {
  const lib = $(".library");
  lib.classList.add("web");
  lib.innerHTML = `
    <div class="lib-head">
      <span class="kicker">MUSIC</span>
      <input id="lib-q" type="search" placeholder="search this folder and below" autocomplete="off">
      <span class="crumbs" id="crumbs"></span>
      <button class="hud sm" id="lib-add" hidden title="Keep this directory in your LIBRARIES list">+ ADD AS LIBRARY</button>
      <button class="hud sm" id="lib-mark" title="Bookmark this place in the library (and the track you're on) to come back to">★</button>
      <button class="hud sm" id="lib-analyse" title="Analyse every track in this list that hasn't been yet: BPM, key, song structure, loudness, energy and a waveform preview">ANALYSE</button>
      <button class="hud sm flag" id="lib-auto" title="Analyse your libraries in the background while no deck is playing">AUTO</button>
      <button class="hud sm" id="lib-stems" title="Separate vocals, drums, bass and melody for every track in this list (runs in the background)">STEMS</button>
      <button class="hud sm" id="lib-big" title="Make the browser bigger">⤢</button>
    </div>
    <div class="lib-filters" id="lib-filters">
      <span class="kicker">SHOW</span>
      <button data-f="key" title="Only keys that mix with the playing deck">KEY ✓</button>
      <button data-f="bpm" title="Only tempos within 4% of the playing deck (or half/double)">BPM ✓</button>
      <button data-f="energy" data-v="1-3" title="Energy 1 to 3">LOW</button>
      <button data-f="energy" data-v="4-6" title="Energy 4 to 6">MID</button>
      <button data-f="energy" data-v="7-10" title="Energy 7 to 10">HIGH</button>
      <button data-f="todo" title="Tracks not analysed yet">NOT ANALYSED</button>
      <span class="lib-status" id="lib-status"></span>
    </div>
    <div class="lib-body">
      <nav class="tree" id="tree"></nav>
      <div class="lib-table" id="lib-rows"><div class="empty">Pick a library or a directory on the left.</div></div>
    </div>`;
  const tree = $("#tree"), rowsEl = $("#lib-rows"), q = $("#lib-q"), crumbs = $("#crumbs"), addBtn = $("#lib-add");
  let libs = [], roots = [], seq = 0, qTimer = 0;
  const expanded = new Map(); // path -> [child dirs] once fetched

  async function getJSON(url) {
    const r = await fetch(url);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(j.error || r.statusText);
    return j;
  }

  async function refreshRoots() {
    try { const j = await getJSON("/api/fs/roots"); roots = j.roots; libs = j.libraries; }
    catch (e) { tree.innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`; return; }
    drawTree();
  }

  function node(path, name, depth, opts = {}) {
    const open = expanded.has(path);
    const sel = LIB.dir === path && !opts.history;
    let h = `<div class="node${sel ? " sel" : ""}${opts.lib ? " lib" : ""}" data-path="${escapeHtml(path)}" data-depth="${depth}"${opts.lib ? ' data-lib="1"' : ""}${opts.history ? ' data-history="1"' : ""} style="--d:${depth}">` +
      `<span class="car">${opts.history ? "◷" : opts.lib ? "♫" : open ? "▾" : "▸"}</span><span class="nm">${escapeHtml(name)}</span>` +
      (opts.lib ? `<button class="x" data-remove="${escapeHtml(path)}" title="Remove from libraries (files stay where they are)">×</button>` : "") + `</div>`;
    if (open && !opts.lib && !opts.history) for (const c of expanded.get(path)) h += node(joinPath(path, c), c, depth + 1);
    return h;
  }
  const joinPath = (a, b) => (a.endsWith("/") ? a : a + "/") + b;

  function drawTree() {
    let h = `<div class="tsec">LIBRARIES</div>`;
    if (!libs.length) h += `<div class="hint">None yet. Browse below and tap + ADD AS LIBRARY.</div>`;
    for (const l of libs) h += node(l, l.replace(/^\/home\/[^/]+/, "~"), 0, { lib: true });
    if (LIB.marks.saved.length) {
      h += `<div class="tsec">BOOKMARKS</div>`;
      LIB.marks.saved.forEach((m, i) => {
        h += `<div class="node mark" data-mark="${i}" style="--d:0" title="${escapeHtml(m.dir)}${m.q ? ` · “${escapeHtml(m.q)}”` : ""}"><span class="car">★</span><span class="nm">${escapeHtml(m.name)}</span>` +
          `<button class="x" data-unmark="${escapeHtml(m.name)}" title="Remove this bookmark">×</button></div>`;
      });
    }
    h += `<div class="tsec">SESSION</div>` + node("::history", `History (${LIB.history.length})`, 0, { history: true });
    h += `<div class="tsec">BROWSE</div>`;
    for (const r of roots) h += node(r.path, r.name, 0);
    tree.innerHTML = h;
  }

  tree.addEventListener("click", async (e) => {
    const um = e.target.closest("[data-unmark]");
    if (um) { e.stopPropagation(); const j = await post("/api/bookmarks", { remove: um.dataset.unmark }); if (j.saved) { LIB.marks = j; drawTree(); } return; }
    const mk = e.target.closest("[data-mark]");
    if (mk) { const m = LIB.marks.saved[Number(mk.dataset.mark)]; if (m) { q.value = m.q || ""; await openDir(m.dir, m.recursive, m.path); } return; }
    const rm = e.target.closest("[data-remove]");
    if (rm) {
      e.stopPropagation();
      const j = await post("/api/libraries", { remove: rm.dataset.remove });
      if (j.libraries) { libs = j.libraries; drawTree(); }
      return;
    }
    const n = e.target.closest(".node"); if (!n) return;
    if (n.dataset.history) { LIB.dir = null; showHistory(); drawTree(); return; }
    const path = n.dataset.path;
    if (n.dataset.lib) { openDir(path, true); return; }
    if (expanded.has(path) && LIB.dir === path) expanded.delete(path);
    else if (!expanded.has(path)) {
      try { expanded.set(path, (await getJSON(`/api/fs?path=${encodeURIComponent(path)}`)).dirs); }
      catch (err) { addMsg({ who: "system", text: err.message }); return; }
    }
    openDir(path, false);
  });

  async function openDir(path, recursive, goTo) {
    LIB.dir = path; LIB.recursive = recursive; LIB.goTo = goTo || LIB.marks.last[path] || null;
    addBtn.hidden = recursive || libs.includes(path) || path === "/";
    drawTree();
    crumbs.innerHTML = path.split("/").filter(Boolean).map((p, i, a) =>
      `<button data-crumb="/${a.slice(0, i + 1).map(encodeURIComponent).join("/")}">${escapeHtml(p)}</button>`).join("<i>/</i>") || "/";
    await loadRows();
  }

  crumbs.addEventListener("click", (e) => {
    const b = e.target.closest("[data-crumb]"); if (!b) return;
    openDir(decodeURIComponent(b.dataset.crumb), false);
  });

  async function loadRows() {
    if (!LIB.dir) return;
    const my = ++seq, term = q.value.trim();
    rowsEl.innerHTML = `<div class="empty">Reading ${escapeHtml(LIB.dir)}…</div>`;
    let j;
    try { j = await getJSON(`/api/tracks?dir=${encodeURIComponent(LIB.dir)}&recursive=${LIB.recursive || term ? 1 : 0}&q=${encodeURIComponent(term)}`); }
    catch (e) { if (my === seq) rowsEl.innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`; return; }
    if (my !== seq) return;
    LIB.rows = j.rows;
    drawRows(j.truncated ? "Showing the first 5000 tracks. Search to narrow it down." : "");
    // back to where you were in this directory (or the bookmarked track)
    if (LIB.goTo) {
      const shown = rowsEl.shown || [], i = shown.findIndex((r) => r.path === LIB.goTo);
      LIB.goTo = null;
      if (i >= 0) { select(shown[i]); const el = $(`.lib-row[data-i="${i}"]`, rowsEl); if (el) { el.classList.add("sel"); el.scrollIntoView({ block: "center" }); } }
    }
  }

  function showHistory() {
    crumbs.textContent = "tracks played this session"; addBtn.hidden = true;
    LIB.rows = LIB.history.slice().reverse();
    drawRows("");
  }

  addBtn.addEventListener("click", async () => {
    const j = await post("/api/libraries", { add: LIB.dir });
    if (j.libraries) { libs = j.libraries; addBtn.hidden = true; drawTree(); addMsg({ who: "neon", text: `Added ${LIB.dir} to your libraries. The AI can search it now.` }); }
    else addMsg({ who: "system", text: j.error || "Couldn't add that directory." });
  });

  q.addEventListener("input", () => { clearTimeout(qTimer); qTimer = setTimeout(() => LIB.dir ? loadRows() : filterHistory(), 220); });
  function filterHistory() {
    const w = q.value.toLowerCase().split(/\s+/).filter(Boolean);
    LIB.rows = LIB.history.slice().reverse().filter((r) => w.every((x) => `${r.artist} ${r.title}`.toLowerCase().includes(x)));
    drawRows("");
  }

  const COLS = [["title", "TITLE"], ["artist", "ARTIST"], ["wave", "WAVE", "w"], ["bpm", "BPM", "n"], ["key", "KEY"], ["energy", "NRG", "n"], ["lufs", "LUFS", "n"], ["length_s", "TIME", "n"]];
  const NUMERIC = new Set(["bpm", "energy", "lufs", "length_s", "sections"]);
  function passes(t, ref) {
    const f = LIB.filter;
    if (f.todo && t.analysed) return false;
    if (f.key && ref.key && !(t.key && window.neonKeyCompatible(ref.key, t.key))) return false;
    if (f.bpm && ref.bpm && !(t.bpm && [0.5, 1, 2].some((m) => Math.abs(t.bpm * m - ref.bpm) / ref.bpm < 0.04))) return false;
    if (f.energy) { const [lo, hi] = f.energy.split("-").map(Number); if (!(t.energy >= lo && t.energy <= hi)) return false; }
    return true;
  }
  // the 64-digit waveform preview (analysis.js waveDigits) as a tiny inline SVG
  function waveSvg(w) {
    if (!w) return "";
    let d = "";
    for (let i = 0; i < w.length; i++) { const h = 1 + Number(w[i]) * 1.1; d += `M${i} ${(12 - h) / 2}v${h}`; }
    return `<svg viewBox="0 0 ${w.length} 12" preserveAspectRatio="none" aria-hidden="true"><path d="${d}"/></svg>`;
  }
  function drawRows(note) {
    const ref = playingRef();
    const filtering = LIB.filter.key || LIB.filter.bpm || LIB.filter.energy || LIB.filter.todo;
    const rows = LIB.rows.filter((t) => passes(t, ref));
    if (LIB.sort) {
      const [k, dir] = LIB.sort;
      const blank = (v) => v == null || v === "" || (NUMERIC.has(k) && !v);
      const key = k === "wave" ? "energy" : k;
      rows.sort((a, b) => {
        const x = a[key], y = b[key];
        if (blank(x) || blank(y)) return blank(x) - blank(y); // not analysed yet: last either way
        return (NUMERIC.has(key) ? x - y : String(x).localeCompare(String(y))) * dir;
      });
    }
    if (!rows.length) {
      rowsEl.innerHTML = `<div class="empty">${LIB.rows.length && filtering ? "Nothing here matches the SHOW filters." : LIB.dir ? "No audio files here. Open a subdirectory on the left, or search to look in every folder below this one." : "Nothing played yet."}</div>`;
      rowsEl.shown = []; return;
    }
    let h = `<div class="lib-row hdr web">` + COLS.map(([k, label, cls]) =>
      `<span class="${cls || ""}" data-sort="${k}">${label}${LIB.sort?.[0] === k ? (LIB.sort[1] > 0 ? " ▴" : " ▾") : ""}</span>`).join("") + `<span>LOAD</span></div>`;
    rows.forEach((t, i) => {
      const bpmOk = ref.bpm && t.bpm && [0.5, 1, 2].some((m) => Math.abs(t.bpm * m - ref.bpm) / ref.bpm < 0.04);
      const keyOk = ref.key && t.key && window.neonKeyCompatible(ref.key, t.key);
      const played = LIB.played.has(t.path);
      h += `<div class="lib-row web${LIB.selected?.path === t.path ? " sel" : ""}${played ? " played" : ""}" data-i="${i}">` +
        `<span class="t">${played ? "<i>✓</i> " : ""}${t.stems ? '<b class="stm" title="stems ready">◆</b> ' : ""}${escapeHtml(t.title)}</span><span>${escapeHtml(t.artist)}</span>` +
        `<span class="w" title="${t.sections ? `${t.sections} sections` : "not analysed yet"}${t.key_changes ? ` · ${t.key_changes} key change${t.key_changes > 1 ? "s" : ""}` : ""}">${waveSvg(t.wave)}</span>` +
        `<span class="n${bpmOk ? " ok" : ""}">${t.bpm ? Number(t.bpm).toFixed(1) : ""}</span><span class="k${keyOk ? " ok" : ""}">${escapeHtml(t.key)}${t.key_changes ? "<sup>±</sup>" : ""}</span>` +
        `<span class="n e" style="--e:${(t.energy || 0) / 10}">${t.energy || ""}</span><span class="n">${t.lufs != null ? Number(t.lufs).toFixed(1) : ""}</span>` +
        `<span class="n">${t.length_s ? fmtTime(t.length_s).slice(0, -2) : ""}</span>` +
        `<span class="ld"><button data-load="1">A</button><button data-load="2">B</button><button data-q="1" title="Add to the auto mix queue">+Q</button></span></div>`;
    });
    if (note) h += `<div class="empty">${escapeHtml(note)}</div>`;
    rowsEl.innerHTML = h;
    rowsEl.shown = rows;
  }
  LIB.redraw = () => { if (LIB.rows.length) drawRows(""); };
  LIB.history_changed = () => { drawTree(); if (!LIB.dir) showHistory(); };

  function playingRef() {
    if (!ENG) return {};
    const d = [1, 2].map((n) => ENG.decks[n]).find((x) => x.v.play && x.v.loaded) || [1, 2].map((n) => ENG.decks[n]).find((x) => x.v.loaded);
    return d ? { bpm: d.v.bpm, key: d.keyName } : {};
  }

  let markTimer = 0;
  function select(row) {
    LIB.selected = row; ENG.selected = row;
    if (LIB.dir && row) {
      LIB.marks.last[LIB.dir] = row.path;
      clearTimeout(markTimer);
      const dir = LIB.dir;
      markTimer = setTimeout(() => post("/api/bookmarks", { last: { dir, path: row.path } }).catch(() => {}), 1500);
    }
    $$(".lib-row.sel", rowsEl).forEach((r) => r.classList.remove("sel"));
  }
  // a controller's BROWSE knob: move the selection n rows
  LIB.move = (n) => {
    const rows = rowsEl.shown || [];
    if (!rows.length) return;
    const at = rows.indexOf(LIB.selected);
    const i = clamp((at < 0 ? (n > 0 ? -1 : rows.length) : at) + n, 0, rows.length - 1);
    select(rows[i]);
    const el = $(`.lib-row[data-i="${i}"]`, rowsEl);
    if (el) { el.classList.add("sel"); el.scrollIntoView({ block: "nearest" }); }
  };

  let lastTap = { i: -1, t: 0 };
  rowsEl.addEventListener("click", (e) => {
    const sortEl = e.target.closest("[data-sort]");
    if (sortEl) {
      const k = sortEl.dataset.sort;
      LIB.sort = LIB.sort?.[0] === k ? (LIB.sort[1] > 0 ? [k, -1] : null) : [k, 1];
      drawRows(""); return;
    }
    const r = e.target.closest(".lib-row[data-i]"); if (!r) return;
    const row = rowsEl.shown[Number(r.dataset.i)];
    select(row); r.classList.add("sel");
    const lb = e.target.closest("[data-load]");
    if (lb) { ENG.start(); loadToDeck(Number(lb.dataset.load), row); return; }
    if (e.target.closest("[data-q]")) {
      ENG.automix.command({ op: "queue", path: row.path, meta: row, at: "end" });
      addMsg({ who: "neon", text: `Queued ${row.title} for auto mix (${ENG.automix.queue.length} in the queue).` });
      return;
    }
    const now = performance.now();
    if (lastTap.i === Number(r.dataset.i) && now - lastTap.t < 350) {
      const d = freeDeck();
      if (d) { ENG.start(); loadToDeck(d, row); } else addMsg({ who: "system", text: "Both decks are playing. Stop one first." });
      lastTap = { i: -1, t: 0 };
    } else lastTap = { i: Number(r.dataset.i), t: now };
  });

  // mouse: drag a row onto a deck
  rowsEl.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "mouse" || e.button !== 0) return;
    const r = e.target.closest(".lib-row[data-i]"); if (!r || e.target.closest("button")) return;
    const row = rowsEl.shown[Number(r.dataset.i)];
    const x0 = e.clientX, y0 = e.clientY;
    let ghost = null;
    const mv = (ev) => {
      if (!ghost && Math.hypot(ev.clientX - x0, ev.clientY - y0) > 8) {
        ghost = document.createElement("div"); ghost.className = "drag-ghost"; ghost.textContent = row.title;
        document.body.appendChild(ghost);
      }
      if (ghost) {
        ghost.style.left = ev.clientX + 12 + "px"; ghost.style.top = ev.clientY + 8 + "px";
        $$(".deck").forEach((d) => d.classList.toggle("drop", d.contains(document.elementFromPoint(ev.clientX, ev.clientY))));
      }
    };
    const upH = (ev) => {
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", upH);
      if (!ghost) return;
      ghost.remove();
      const target = $$(".deck").find((d) => d.classList.contains("drop"));
      $$(".deck").forEach((d) => d.classList.remove("drop"));
      if (target) { select(row); ENG.start(); loadToDeck(Number(target.dataset.deck), row); }
    };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", upH);
  });

  // ---- library analysis ------------------------------------------------
  // One track at a time in the analysis worker (the decks never stall):
  // BPM, key, grid, song structure, loudness, energy and a waveform preview,
  // saved to the track data. ANALYSE does the tracks in this list; AUTO
  // works through every library in the background, but only while no deck
  // is playing. The AI structure analyser (structure_ai.py) is queued for
  // the same tracks and runs on its own in the background.
  const status = $("#lib-status"), anBtn = $("#lib-analyse"), autoBtn = $("#lib-auto");
  const LIB_V = 1, failed = new Set();
  let job = null; // { kind: "list"|"auto", done, total, stop }
  let auto = true;
  try { auto = localStorage.getItem("neon.lib.auto") !== "0"; } catch (e) { /* private window */ }
  autoBtn.classList.toggle("on", auto);
  const anyPlaying = () => !!ENG && [1, 2].some((n) => ENG.decks[n].v.play);
  let aiNote = "";
  async function aiStatus() {
    try {
      const j = await getJSON("/api/structure/status");
      aiNote = !j.available ? "AI analyser not installed" : j.running || j.queued ? `AI analyser: ${j.queued + (j.running ? 1 : 0)} to go` : "AI analyser ready";
      status.title = j.note || "";
    } catch (e) { aiNote = ""; }
    if (!job) showStatus();
  }
  aiStatus(); setInterval(aiStatus, 30000);
  function showStatus() {
    if (!job) { anBtn.textContent = "ANALYSE"; anBtn.classList.remove("on"); status.textContent = aiNote; return; }
    if (job.kind === "list") { anBtn.textContent = `ANALYSING ${job.done + 1}/${job.total} · STOP`; anBtn.classList.add("on"); }
    else status.textContent = job.paused ? "auto analyse waits while a deck plays" : `analysing your libraries… ${job.done} done`;
  }
  async function analyseOne(path) {
    const bytes = await fetch(`/api/audio?path=${encodeURIComponent(path)}`).then((x) => { if (!x.ok) throw new Error(x.statusText); return x.arrayBuffer(); });
    const buf = await ENG.ctx.decodeAudioData(bytes);
    const known = await fetch(`/api/trackdata?path=${encodeURIComponent(path)}`).then((r) => r.json()).catch(() => ({}));
    const rec = await window.neonAnalyseForLibrary(buf);
    // a grid the DJ already set (or a deck already analysed) is kept as it is
    if (known.grid_v === 2 && known.bpm) { delete rec.offset; delete rec.grid_v; rec.bpm = known.bpm; }
    else if (known.bpm && !known.grid_v) { delete rec.offset; rec.bpm = known.bpm; delete rec.grid_v; }
    if (known.key) rec.key = known.key;
    rec.an_err = 0;
    await post("/api/trackdata", { path, data: rec });
    return Object.assign({}, known, rec);
  }
  function applyRow(path, rec) {
    const r = LIB.rows.find((x) => x.path === path);
    if (r) { Object.assign(r, rec, { analysed: rec.an_v || 1 }); if (!job || job.kind === "list" || job.done % 5 === 0) drawRows(""); }
  }
  async function queueAI(paths) {
    if (!paths.length) return;
    try { await post("/api/structure", { paths }); } catch (e) { /* the AI analyser runs only where it's installed */ }
  }
  anBtn.addEventListener("click", async () => {
    if (job && job.kind === "list") { job.stop = true; return; }
    if (job) job.stop = true; // a background run gives way
    const todo = LIB.rows.filter((r) => (r.analysed || 0) < LIB_V);
    if (!todo.length) { addMsg({ who: "neon", text: "Every track in this list is analysed already." }); return; }
    while (job) await new Promise((res) => setTimeout(res, 100));
    await ENG.start();
    job = { kind: "list", done: 0, total: todo.length };
    queueAI(todo.map((r) => r.path));
    for (const r of todo) {
      if (job.stop) break;
      showStatus();
      try { applyRow(r.path, await analyseOne(r.path)); }
      catch (e) { failed.add(r.path); post("/api/trackdata", { path: r.path, data: { an_v: LIB_V, an_err: 1 } }).catch(() => {}); }
      job.done++;
      await new Promise((res) => setTimeout(res, 30)); // let the decks breathe
    }
    const done = job.done; job = null; showStatus(); drawRows("");
    addMsg({ who: "neon", text: `Analysed ${done} track${done === 1 ? "" : "s"}: BPM, key, song structure, loudness and energy now show in the list, and I can use them to suggest what to play next.` });
    if (auto) setTimeout(autoLoop, 5000);
  });
  autoBtn.addEventListener("click", () => {
    auto = !auto; autoBtn.classList.toggle("on", auto);
    try { localStorage.setItem("neon.lib.auto", auto ? "1" : "0"); } catch (e) { /* fine */ }
    if (auto) autoLoop(); else if (job && job.kind === "auto") job.stop = true;
  });
  // background: a batch of un-analysed library tracks at a time, only while
  // no deck plays (so the CPU is never busy mid-set), then a rest
  async function autoLoop() {
    if (!auto || job || !ENG || !ENG.ctx) { if (auto && !job) setTimeout(autoLoop, 20000); return; }
    let paths = [];
    try { paths = (await getJSON(`/api/library/todo?v=${LIB_V}&limit=25`)).paths.filter((p) => !failed.has(p)); } catch (e) { paths = []; }
    if (!paths.length) { setTimeout(autoLoop, 5 * 60000); return; }
    job = { kind: "auto", done: 0, total: paths.length };
    queueAI(paths);
    for (const p of paths) {
      if (job.stop || !auto) break;
      while (anyPlaying() && !job.stop && auto) { job.paused = true; showStatus(); await new Promise((res) => setTimeout(res, 5000)); }
      if (job.stop || !auto) break;
      job.paused = false; showStatus();
      try { applyRow(p, await analyseOne(p)); }
      catch (e) { failed.add(p); post("/api/trackdata", { path: p, data: { an_v: LIB_V, an_err: 1 } }).catch(() => {}); }
      job.done++;
      await new Promise((res) => setTimeout(res, 300));
    }
    const more = !job.stop; job = null; showStatus(); LIB.redraw();
    if (auto) setTimeout(autoLoop, more ? 2000 : 30000);
  }
  LIB.startAuto = () => setTimeout(autoLoop, 8000); // once audio has started

  // ---- filters and bookmarks ----------------------------------------------
  $("#lib-filters").addEventListener("click", (e) => {
    const b = e.target.closest("[data-f]"); if (!b) return;
    const f = b.dataset.f;
    if (f === "energy") LIB.filter.energy = LIB.filter.energy === b.dataset.v ? "" : b.dataset.v;
    else LIB.filter[f] = !LIB.filter[f];
    $$("#lib-filters [data-f]").forEach((x) => x.classList.toggle("on", x.dataset.f === "energy" ? LIB.filter.energy === x.dataset.v : !!LIB.filter[x.dataset.f]));
    drawRows("");
  });
  $("#lib-mark").addEventListener("click", async () => {
    if (!LIB.dir) { addMsg({ who: "system", text: "Open a library or a directory first, then ★ bookmarks it." }); return; }
    const term = q.value.trim(), base = LIB.dir.split("/").filter(Boolean).pop() || "/";
    const name = (term ? `${base}: ${term}` : base) + (LIB.selected ? ` · ${LIB.selected.title}` : "");
    const j = await post("/api/bookmarks", { save: { dir: LIB.dir, recursive: LIB.recursive, q: term, path: LIB.selected?.path || "", name } });
    if (j.saved) { LIB.marks = j; drawTree(); addMsg({ who: "neon", text: `Bookmarked ${name}. It's under BOOKMARKS on the left.` }); }
    else addMsg({ who: "system", text: j.error || "Couldn't save that bookmark." });
  });
  getJSON("/api/bookmarks").then((j) => { LIB.marks = j; drawTree(); }).catch(() => {});
  LIB.startAuto();

  $("#lib-stems").addEventListener("click", async () => {
    const todo = LIB.rows.filter((r) => !r.stems).map((r) => r.path);
    if (!todo.length) { addMsg({ who: "neon", text: "Every track in this list already has stems." }); return; }
    const j = await post("/api/stems", { paths: todo });
    if (!j.ok) { addMsg({ who: "system", text: j.error || "Couldn't start stem separation." }); return; }
    const st = await fetch(`/api/stems?path=${encodeURIComponent(todo[0])}`).then((r) => r.json()).catch(() => ({}));
    addMsg({ who: "neon", text: st.available === false
      ? `Stem separation isn't installed on this computer yet. ${st.note || ""}`
      : `Separating stems for ${todo.length} track${todo.length === 1 ? "" : "s"} in the background (${st.note || "separator"}). A ◆ marks each one as it finishes; tracks you load jump the queue.` });
    pollStems();
  });
  let stemPoll = 0;
  function pollStems() {
    clearTimeout(stemPoll);
    stemPoll = setTimeout(async () => {
      const pending = LIB.rows.filter((r) => !r.stems);
      let changed = false, busy = false;
      for (const r of pending.slice(0, 40)) {
        const st = await fetch(`/api/stems?path=${encodeURIComponent(r.path)}`).then((x) => x.json()).catch(() => ({}));
        if (st.state === "done") { r.stems = true; changed = true; }
        else if (st.state === "queued" || st.state === "running") busy = true;
      }
      if (changed) drawRows("");
      if (busy) pollStems();
    }, 5000);
  }

  $("#lib-big").addEventListener("click", () => { document.body.classList.toggle("lib-big"); $("#lib-big").classList.toggle("on", document.body.classList.contains("lib-big")); });
  $("#lib-toggle").addEventListener("pointerdown", (e) => {
    e.preventDefault(); document.body.classList.toggle("lib-hidden");
    $("#lib-toggle").classList.toggle("on", !document.body.classList.contains("lib-hidden"));
  });
  $("#lib-toggle").classList.add("on");
  const rec = $("#rec");
  rec.addEventListener("pointerdown", async (e) => {
    e.preventDefault();
    try {
      const path = await ENG.toggleRecording();
      if (path) { rec.title = `Saved: ${path}`; rec.classList.add("saved"); setTimeout(() => rec.classList.remove("saved"), 5000); }
    } catch (err) { rec.title = String(err.message || err); }
  });
  setInterval(() => {
    const on = !!ENG.g.recording;
    rec.classList.toggle("on", on);
    const s = ENG.g.rec_secs || 0;
    rec.textContent = on ? `● ${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}` : rec.classList.contains("saved") ? "✓ SAVED" : "● REC";
  }, 250);

  refreshRoots().then(() => { if (libs.length) openDir(libs[0], true); });
}

function escapeHtml(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

// ---------------------------------------------------------------- auto mix
// The bar above the AI chips: on/off, MIX NOW, how transitions are picked,
// their length, and which styles SMART PICK and SHUFFLE may use.
function buildAutoMix() {
  const AM = ENG.automix, M = window.NeonAutoMix;
  const box = $("#automix");
  const chk = (id) => `<label title="${escapeHtml(M.STYLES[id].about)}"><input type="checkbox" data-style="${id}" checked> ${escapeHtml(M.STYLES[id].label)}</label>`;
  const fixedOpts = M.STYLE_IDS.map((id) => `<option value="fixed:${id}">ALWAYS ${M.STYLES[id].label.toUpperCase()}</option>`).join("");
  box.innerHTML = `
    <button class="hud sm am-on" id="am-on" title="Play the queue (or the open list) by itself, mixing every track into the next">AUTO MIX</button>
    <button class="hud sm" id="am-now" title="Start the next transition on the next bar">MIX NOW</button>
    <select id="am-mode" title="How each transition is picked">
      <option value="smart">SMART PICK</option><option value="random">SHUFFLE</option>${fixedOpts}
    </select>
    <select id="am-bars" title="Transition length"><option value="0">AUTO LENGTH</option>${M.BAR_CHOICES.map((b) => `<option value="${b}">${b} BARS</option>`).join("")}</select>
    <button class="hud sm" id="am-styles-btn" title="Which transitions SMART PICK and SHUFFLE may use">STYLES ▾</button>
    <span class="am-status" id="am-status"></span>
    <div class="am-pop" id="am-pop" hidden>
      <div class="am-grp"><b>EQ / FX</b>${M.STYLE_IDS.filter((id) => !M.STYLES[id].stems).map(chk).join("")}</div>
      <div class="am-grp"><b>STEMS</b>${M.STYLE_IDS.filter((id) => M.STYLES[id].stems).map(chk).join("")}</div>
      <div class="am-row"><button class="hud sm" data-all="1">ALL</button><button class="hud sm" data-all="stems">STEMS ONLY</button><button class="hud sm" id="am-clear">CLEAR QUEUE</button></div>
    </div>`;
  const pop = $("#am-pop"), status = $("#am-status");
  $("#am-on").addEventListener("click", () => { ENG.start().then(() => AM.command({ op: "on", value: !AM.on })); });
  $("#am-now").addEventListener("click", () => { const r = AM.mixNow(); if (r !== "ok") addMsg({ who: "system", text: `Can't mix now: ${r}.` }); });
  $("#am-mode").addEventListener("change", (e) => AM.command({ op: "settings", mode: e.target.value }));
  $("#am-bars").addEventListener("change", (e) => AM.command({ op: "settings", bars: Number(e.target.value) }));
  $("#am-styles-btn").addEventListener("click", () => { pop.hidden = !pop.hidden; });
  pop.addEventListener("change", () => AM.command({ op: "settings", styles: $$("[data-style]", pop).filter((x) => x.checked).map((x) => x.dataset.style) }));
  pop.addEventListener("click", (e) => {
    const b = e.target.closest("[data-all]"); if (!b) return;
    $$("[data-style]", pop).forEach((x) => { x.checked = b.dataset.all === "1" || M.STYLES[x.dataset.style].stems; });
    pop.dispatchEvent(new Event("change"));
  });
  $("#am-clear").addEventListener("click", () => AM.command({ op: "clear_queue" }));
  let last = "";
  return function render() {
    const st = AM.status();
    $("#am-on").classList.toggle("lit", st.on);
    const mode = st.mode === "fixed" ? `fixed:${st.fixed}` : st.mode, ms = $("#am-mode"), bs = $("#am-bars");
    if (document.activeElement !== ms && ms.value !== mode) ms.value = mode;
    if (document.activeElement !== bs && bs.value !== String(st.bars)) bs.value = String(st.bars);
    if (pop.hidden) $$("[data-style]", pop).forEach((x) => { x.checked = st.styles.includes(x.dataset.style); });
    let t;
    if (st.mixing) t = `MIXING ▸ ${M.STYLES[st.mixing.style].label.toUpperCase()} · ${st.mixing.bars} BARS`;
    else if (!st.on) t = st.queue_len ? `${st.queue_len} QUEUED` : "";
    else {
      const nx = st.next?.style ? M.STYLES[st.next.style].label.toUpperCase() : st.mode === "fixed" ? M.STYLES[st.fixed].label.toUpperCase() : st.mode === "random" ? "SHUFFLE" : "SMART";
      t = `NEXT ▸ ${nx}${st.seconds_to_mix != null ? ` IN ${fmtTime(st.seconds_to_mix).slice(0, -2)}` : ""}${st.queue_len ? ` · ${st.queue_len} QUEUED` : ""}`;
    }
    if (t !== last) { status.textContent = t; last = t; }
  };
}

function buildAI() {
  const chat = $("#chat"), input = $("#ask");
  async function ask(text) {
    text = text.trim(); if (!text) return;
    const r = await post("/api/ai", { text });
    if (!r.ok) addMsg({ who: "system", text: r.error || "Couldn't send that." });
  }
  $("#prompt").addEventListener("submit", (e) => { e.preventDefault(); ask(input.value); input.value = ""; });
  $$("#chips [data-say]").forEach((b) => b.addEventListener("click", () => ask(b.dataset.say)));
  $("#panic").addEventListener("pointerdown", (e) => { e.preventDefault(); post("/api/panic"); });
  $("#reset").addEventListener("click", () => post("/api/reset"));
  $("#yes").addEventListener("click", () => S?.ai?.confirm && post("/api/confirm", { id: S.ai.confirm.id, ok: true }));
  $("#no").addEventListener("click", () => S?.ai?.confirm && post("/api/confirm", { id: S.ai.confirm.id, ok: false }));
  $("#auto").addEventListener("change", (e) => post("/api/settings", { auto: e.target.checked }));
  addMsg({ who: "neon", text: "Ready. Type what you want, or tap a quick action. PANIC takes every control back." });
}

function addMsg(m) {
  if (m.who === "neon" || m.who === "system") lastAi = m.text;
  const chat = $("#chat");
  const div = document.createElement("div");
  div.className = "msg " + m.who;
  div.textContent = m.text;
  chat.appendChild(div);
  while (chat.children.length > 200) chat.firstChild.remove();
  chat.scrollTop = chat.scrollHeight;
}

// ------------------------------------------------- panel windows
// A stand-in engine for windows that don't play audio: it mirrors the decks
// window's state (sent by the server) and asks the server to load tracks.
let remoteState = null;
class RemoteEngine {
  constructor() {
    this.decks = { 1: this._deck(), 2: this._deck() };
    this.g = {};
    this.selected = null;
    // QUEUE in a library window goes to the decks window's auto mix
    this.automix = {
      queue: [],
      command: (c) => { post("/api/automix", c); this.automix.queue.push(c); },
      status: () => ({}),
    };
    // decodes audio for BPM/key analysis without opening a sound output
    try { this.ctx = new OfflineAudioContext(2, 44100, 44100); } catch (e) { this.ctx = null; }
  }
  _deck() { return { v: { play: 0, loaded: 0, bpm: 0, position: 0, duration: 0 }, keyName: "", track: null, path: null, peaks: null }; }
  sync(st) {
    if (!st) return;
    for (const n of [1, 2]) {
      const src = st.decks?.[n] || {}, d = this.decks[n];
      Object.assign(d.v, src);
      d.track = src.track || null;
      d.path = d.track?.path || null;
      d.keyName = src.key_name || d.track?.key || "";
    }
    this.g = st.global || {};
    if (st.automix && Number.isFinite(st.automix.queue_len)) this.automix.queue = new Array(st.automix.queue_len).fill(0);
  }
  start() { return Promise.resolve(); }
  loadPath(deck, path) { return post("/api/load", { deck, path }).then((r) => { if (r && r.ok === false) throw new Error(r.error || "the decks window didn't take it"); }); }
  panic() { post("/api/panic"); }
  tick() {}
  snapshot() {
    const decks = {};
    for (const n of [1, 2]) decks[n] = Object.assign({}, this.decks[n].v, { track: this.decks[n].track, key_name: this.decks[n].keyName });
    return { decks, global: Object.assign({}, this.g) };
  }
  // the decks belong to the decks window; these are never reached from a panel
  set() {} setRaw() {} press() {} touch() {} jog() {} fade() {}
}

// The glasses' wide status strip: both decks and the AI at a glance.
let lastAi = "";
function buildHud() {
  const root = $("#hudstrip");
  root.hidden = PANEL !== "hud";
  if (root.hidden) return () => {};
  const decks = $$(".hdeck", root).map((el) => {
    const d = Number(el.dataset.deck);
    const els = { t: $(".t", el), a: $(".a", el), bpm: $(".bpm", el), key: $(".key", el), rem: $(".rem", el) };
    return () => {
      const v = S?.decks?.[d] || {};
      const tr = v.track;
      els.t.textContent = tr ? tr.title || "UNKNOWN" : (v.loaded ? "LOADED" : "NO TRACK");
      els.a.textContent = tr ? tr.artist || "" : "";
      els.bpm.textContent = v.bpm ? Number(v.bpm).toFixed(1) : "--.-";
      els.key.textContent = v.key_name || "--";
      const left = Math.max(0, (1 - (v.position || 0)) * (v.duration || 0));
      els.rem.textContent = "-" + fmtTime(left).slice(0, -2);
      el.classList.toggle("playing", !!v.play);
      el.classList.toggle("ending", !!v.play && v.duration > 0 && left < 30);
    };
  });
  const clock = $("#h-clock"), ai = $("#h-ai");
  return () => {
    decks.forEach((r) => r());
    clock.textContent = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const c = S?.ai?.confirm;
    ai.textContent = c ? `AI WANTS TO: ${c.text}?` : S?.ai?.busy ? "NEON // AI thinking..." : (lastAi || "NEON // AI ready");
    ai.classList.toggle("ask", !!c);
  };
}
let hudRender = () => {};

// ------------------------------------------------------------------- main
let deckRenders = [], mixerRender = () => {}, automixRender = () => {};
let seenChat = 0;

// commands from the AI (web mode): the server queues them, the page runs them
const MOMENTARY = /^(cue|hotcue_\d(_clear)?|loop_auto|reloop|loop_in|loop_out|loop_halve|loop_double|jump_back|jump_fwd|bend_up|bend_down|load|eject|roll|censor|brake|spinback|echo_out|grid_\w+|bpm_(up|down)|section_(loop_)?\d{1,2}|section_(next|prev)|loop_(section|phrase)|edit_clear)$/;
function runCommand(c) {
  if (c.t === "panic") ENG.panic();
  else if (c.t === "load") {
    const meta = Object.assign(metaFromPath(c.path), LIB.rows.find((r) => r.path === c.path) || {});
    ENG.loadPath(c.deck, c.path, meta).catch((e) => addMsg({ who: "system", text: `Couldn't load ${meta.title}: ${e.message}` }));
  } else if (c.deck != null && MOMENTARY.test(c.name)) ENG.press(c.deck, c.name, c.value > 0);
  else if (c.t === "automix") {
    if (c.op === "queue" && !c.meta) c.meta = Object.assign(metaFromPath(c.path), LIB.rows.find((r) => r.path === c.path) || {});
    ENG.start().then(() => ENG.automix.command(c));
  } else if (c.t === "transition") {
    const r = ENG.automix.transition(c.from, c.to, c.style, c.bars);
    if (r !== "ok") addMsg({ who: "system", text: r });
  } else if (c.t === "fade") ENG.fade(c.deck, c.name, c.value, c.ms, c.delay);
  else if (c.t === "set") ENG.setRaw(c.deck, c.name, c.value);
}

function connect() {
  if (standingBy) return;
  const es = new EventSource(REMOTE ? "/events?engine=0" : `/events?cid=${encodeURIComponent(CID)}`);
  es.onmessage = (e) => {
    const f = JSON.parse(e.data);
    if (!REMOTE && f.engine === false) { es.close(); handOver(); return; }
    lastFrameAt = performance.now();
    serverAI = f.ai;
    if (REMOTE && f.state) { remoteState = f.state; ENG.sync(f.state); }
    for (const c of f.cmds || []) runCommand(c);
    for (const m of f.chat || []) if (m.id > seenChat) { seenChat = m.id; addMsg(m); }
  };
  es.onerror = () => { es.close(); setTimeout(connect, 1000); };
}

// Another window runs NEON: this one stands by, with a button to take over
// (only allowed when nothing is playing there, so a set is never cut).
function standby(text) {
  standingBy = true;
  const box = $("#standby");
  box.hidden = false;
  $("#standby-text").textContent = text;
  $("#standby-take").onclick = async () => {
    const r = await post("/api/engine", { cid: CID, force: true });
    if (r.engine) location.reload();
    else $("#standby-text").textContent = "Music is playing in the other NEON window. Stop it there first, or keep using that window.";
  };
}
// The role moved to another window (it took over while nothing was playing).
function handOver() {
  if (ENG && ENG.ctx) { ENG.live = false; ENG.ctx.close().catch(() => {}); }
  standby("NEON moved to another window. This one is standing by.");
}

// web mode: tell the server what the decks are doing, for the AI
let lastStatePost = 0;
function postState() {
  const now = performance.now();
  if (now - lastStatePost < 100 || !S) return;
  lastStatePost = now;
  const decks = {}, tracks = {};
  for (const n of [1, 2]) {
    const d = S.decks[n], o = {};
    for (const [k, v] of Object.entries(d)) if (typeof v === "number") o[k] = v;
    decks[n] = o;
    tracks[n] = d.loaded && d.track ? { artist: d.track.artist, title: d.track.title, path: d.track.path, key: d.key_name, key_now: d.track_key,
      section: d.section, next_section: d.next_section, lufs: d.lufs, energy: d.energy, structure: d.structure } : null;
  }
  post("/api/state", { cid: CID, decks, global: S.global, selected: LIB.selected?.path || null, tracks, automix: ENG.automix.status() });
}

async function boot() {
  document.body.classList.add("web");
  if (!REMOTE) {
    const force = new URLSearchParams(location.search).get("takeover") === "1";
    const r = await post("/api/engine", { cid: CID, force }).catch(() => ({ engine: true }));
    if (r && r.engine === false) {
      standby(r.playing ? "NEON is already open in another window, and music is playing there. Use that window."
        : "NEON is already open in another window. Use that one, or take over here.");
      return;
    }
  }
  if (REMOTE) {
    ENG = new RemoteEngine();
    buildWebLibrary();
    buildAI();
    hudRender = buildHud();
    connect();
    requestAnimationFrame(frame);
    return;
  }
  ENG = new window.NeonEngine();
  ENG.onError = (m) => addMsg({ who: "system", text: m });
  ENG.onLoaded = () => LIB.redraw && LIB.redraw();
  const kick = () => ENG.start();
  window.addEventListener("pointerdown", kick, { capture: true });
  window.addEventListener("keydown", kick, { capture: true });
  ENG.start(); // works straight away when the browser allows audio without a tap
  $("#audio").addEventListener("click", kick);
  deckRenders = $$(".deck").map(buildDeck);
  mixerRender = buildMixer($("#mixer"));
  buildWebLibrary();
  ENG.automix = new window.NeonAutoMix.AutoMix(ENG, {
    listRows: () => (LIB.dir ? LIB.rows : LIB.history.slice().reverse()),
    played: () => [...LIB.played.keys()],
    say: (text) => addMsg({ who: "neon", text }),
  });
  automixRender = buildAutoMix();
  buildAI();
  connect();
  startControlClock();
  requestAnimationFrame(frame);
}

// what controllers.js (DJ controllers, audio outputs) uses
window.NeonApp = {
  get ENG() { return ENG; },
  post,
  ask: (text) => post("/api/ai", { text }).then((r) => { if (!r.ok) addMsg({ who: "system", text: r.error || "Couldn't send that." }); }),
  confirm: (ok) => S?.ai?.confirm && post("/api/confirm", { id: S.ai.confirm.id, ok }),
  browse: (n) => LIB.move && LIB.move(n),
  say: (text) => addMsg({ who: "system", text }),
};

// mark tracks as played once they've been playing for a while (like Serato's blue rows)
const playClock = { 1: 0, 2: 0 };
function trackPlays(dt) {
  for (const n of [1, 2]) {
    const d = ENG.decks[n];
    if (!d.v.play || !d.path) { playClock[n] = 0; continue; }
    playClock[n] += dt;
    if (playClock[n] > 20 && !LIB.played.has(d.path)) {
      LIB.played.set(d.path, Date.now());
      LIB.history.push(Object.assign({ path: d.path, bpm: d.v.file_bpm, key: d.keyName, length_s: d.v.duration }, d.track));
      LIB.history_changed && LIB.history_changed();
      LIB.redraw && LIB.redraw();
    }
  }
}

let lastTick = performance.now();
function frame() {
  if (standingBy) return;
  try { drawFrame(); } catch (e) { console.error(e); }
  requestAnimationFrame(frame);
}

// The control clock: auto mix, fades, sync and the state the AI sees. It runs
// off a worker's timer, not the screen refresh, because Chromium stops screen
// refreshes when the window is minimized or on another workspace, and a mix
// must not freeze halfway because the DJ looked at something else.
function controlTick() {
  if (standingBy || REMOTE || !ENG) return;
  const nowT = performance.now();
  try {
    ENG.tick();
    S = Object.assign(ENG.snapshot(), { ai: serverAI || {} });
    trackPlays((nowT - lastTick) / 1000);
    postState();
  } catch (e) { console.error(e); }
  lastTick = nowT;
}
function startControlClock() {
  let fallback = 0;
  try {
    const src = "let t=setInterval(()=>postMessage(0),10);onmessage=(e)=>{if(e.data==='stop')clearInterval(t)}";
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    w.onmessage = controlTick;
    w.onerror = () => { if (!fallback) fallback = setInterval(controlTick, 10); };
  } catch (e) { fallback = setInterval(controlTick, 10); }
}

function drawFrame() {
  const nowT = performance.now();
  const up = nowT - lastFrameAt < 1500;
  $("#link").classList.toggle("up", up);
  if (REMOTE) {
    S = Object.assign(ENG.snapshot(), { ai: serverAI || {} });
    $("#audio").hidden = true;
    hudRender();
  } else {
    if (!S) controlTick();
    $("#audio").hidden = !!ENG.ctx && ENG.ctx.state === "running";
  }
  if (S) {
    deckRenders.forEach((r) => r());
    mixerRender();
    automixRender();
    $("#mvu-l").style.setProperty("--lvl", S.global?.vu_left || 0);
    $("#mvu-r").style.setProperty("--lvl", S.global?.vu_right || 0);
    // the limiter is turning the master down by more than 3 dB: ease off the gain
    const lim = (S.global?.limit_db || 0) > 3;
    $("#mvu-l").classList.toggle("lim", lim); $("#mvu-r").classList.toggle("lim", lim);
    $("#busy").classList.toggle("on", !!S.ai?.busy);
    const auto = $("#auto");
    if (document.activeElement !== auto) auto.checked = !!S.ai?.auto;
    const c = S.ai?.confirm, box = $("#confirm");
    box.hidden = !c;
    if (c) $("#confirm-text").textContent = c.text + "?";
  }
}
boot();

// keyboard, for mouse users (ignored while typing)
const KEYS = {
  "z": [1, "cue", "hold"], "x": [1, "play", "toggle"], "m": [2, "cue", "hold"], ",": [2, "play", "toggle"],
  "1": [1, "hotcue_1", "hold"], "2": [1, "hotcue_2", "hold"], "3": [1, "hotcue_3", "hold"], "4": [1, "hotcue_4", "hold"],
  "7": [2, "hotcue_1", "hold"], "8": [2, "hotcue_2", "hold"], "9": [2, "hotcue_3", "hold"], "0": [2, "hotcue_4", "hold"],
};
document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT" || e.repeat) return;
  if (e.key === "Escape") { post("/api/panic"); return; }
  if (e.key === "/") { e.preventDefault(); $("#ask").focus(); return; }
  const k = KEYS[e.key]; if (!k) return;
  e.preventDefault();
  if (k[2] === "hold") press(k[0], k[1], true); else setCtl(k[0], k[1], val(k[0], k[1]) ? 0 : 1, true);
});
document.addEventListener("keyup", (e) => {
  if (e.target.tagName === "INPUT") return;
  const k = KEYS[e.key]; if (k && k[2] === "hold") press(k[0], k[1], false);
});
document.addEventListener("contextmenu", (e) => e.preventDefault());
