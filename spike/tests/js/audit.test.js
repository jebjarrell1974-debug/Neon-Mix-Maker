// node --test spike/tests/js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const N = require("../../neonmix/gui/static/analysis.js");
const A = require("../../neonmix/gui/static/automix.js");

const SR = 44100;
function clicks(bpm, secs) {
  const n = SR * secs, L = new Float32Array(n), every = Math.round((SR * 60) / bpm);
  for (let i = 0; i < n; i += every) for (let k = 0; k < 400 && i + k < n; k++) L[i + k] = Math.sin(k / 3) * (1 - k / 400);
  return L;
}

test("analysis runs off the page: tempo found, arrays handed back", () => {
  const L = clicks(124, 20);
  const r = N.runInline({ op: "track", L, R: null, sr: SR, known: null });
  assert.ok(Math.abs(r.an.bpm - 124) < 1, `bpm ${r.an.bpm}`);
  assert.equal(r.L, L);
});

test("stems are converted to 16-bit with a peak for levelling", () => {
  const L = new Float32Array([0, 0.5, -1, 1]);
  const r = N.runInline({ op: "stem", L, R: null, sr: SR, mix: null });
  assert.ok(r.stem.L instanceof Int16Array);
  assert.deepEqual(Array.from(r.stem.L), [0, 16383, -32767, 32767]);
  assert.equal(r.stem.R, r.stem.L);
  assert.throws(() => N.runInline({ op: "nope" }));
});

function loadWorklets() {
  const procs = {};
  class AudioWorkletProcessor { constructor() { this.port = { posted: [], postMessage(m) { this.posted.push(m); }, onmessage: null }; } }
  const ctx = { sampleRate: SR, currentTime: 0, AudioWorkletProcessor, registerProcessor: (n, c) => (procs[n] = c), Math, Float32Array, Float64Array, Int16Array };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../../neonmix/gui/static/fx-worklet.js"), "utf8"), ctx);
  return procs;
}

test("limiter never lets anything past -1 dBFS and then recovers", () => {
  const Lim = loadWorklets()["neon-limiter"];
  const lim = new Lim();
  const ceil = Math.pow(10, -1 / 20);
  let max = 0, last = 0;
  for (let b = 0; b < 2000; b++) {
    const loud = b > 100 && b < 300;
    const L = new Float32Array(128), R = new Float32Array(128);
    for (let i = 0; i < 128; i++) { const x = Math.sin((b * 128 + i) / 7) * (loud ? 3 : 0.3); L[i] = x; R[i] = -x; }
    L[5] = b === 150 ? NaN : L[5];
    const oL = new Float32Array(128), oR = new Float32Array(128);
    lim.process([[L, R]], [[oL, oR]]);
    for (let i = 0; i < 128; i++) { assert.ok(oL[i] === oL[i], "NaN got out"); max = Math.max(max, Math.abs(oL[i]), Math.abs(oR[i])); }
    if (b === 1999) last = Math.max(...oL.map(Math.abs));
  }
  assert.ok(max <= ceil + 1e-6, `peak ${max}`);
  assert.ok(last > 0.29, `quiet part still turned down: ${last}`);
  assert.ok(lim.port.posted.some((db) => db > 6), "reports turning down");
});

test("auto mix hands the incoming deck's start to the audio thread ahead of time", () => {
  const calls = [];
  const eng = { playAt: (d, s) => calls.push(["playAt", d, s]), setRaw: (...a) => calls.push(["setRaw", ...a]), cancelFade: () => {}, fade: () => {}, press: () => {} };
  const tl = new A.Timeline(eng);
  tl.steps = [{ t: 1000, deck: 2, name: "play", value: 1, ms: 0 }];
  tl.tick(900);
  assert.equal(calls.length, 0);
  tl.tick(970);
  assert.deepEqual(calls, [["playAt", 2, 0.03]]);
  tl.tick(1005); // already sent: not pressed a second time
  assert.equal(calls.length, 1);
  assert.equal(tl.steps.length, 0);
});
