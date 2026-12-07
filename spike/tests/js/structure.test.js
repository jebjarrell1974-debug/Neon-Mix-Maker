// Song structure (structure.js): downbeats, phrases, sections, key changes,
// loudness, and the phrase maths the decks use. Run: node --test tests/js/*.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const A = require("../../neonmix/gui/static/analysis.js");
const S = require("../../neonmix/gui/static/structure.js");
const AM = require("../../neonmix/gui/static/automix.js");
const { makeTrack, EDM } = require("./synth.js");

function run(T) {
  const an = A.analyse(A.bufferOf(T.L, T.L, T.sr), null);
  return { an, st: S.analyse(T.L, null, T.sr, an.bpm, an.offset) };
}

const edm = makeTrack({ sections: EDM, pickupBeats: 3 });
const res = run(edm);

test("finds the tempo and puts bar 1 on the downbeat, past a pickup", () => {
  assert.equal(res.an.bpm, 126);
  assert.ok(Math.abs(res.st.downbeat - edm.downbeat) < 0.03, `downbeat ${res.st.downbeat} vs ${edm.downbeat}`);
});

test("labels a build-and-drop track's sections on the right bars", () => {
  const got = res.st.sections.map((s) => `${s.type}@${s.bar}`);
  const want = edm.truth.map((s) => `${s.type}@${s.bar}`);
  assert.deepEqual(got, want);
  assert.equal(res.st.edm, true);
  assert.deepEqual(res.st.sections.filter((s) => s.type === "drop").map((s) => s.name), ["DROP 1", "DROP 2"]);
  // in seconds, on the bar grid
  const d1 = res.st.sections.find((s) => s.name === "DROP 1");
  assert.ok(Math.abs(d1.start - (edm.downbeat + 56 * edm.barSec)) < 0.05);
});

test("phrases line up with the sections", () => {
  assert.equal(res.st.phraseBar, 0);
  for (const s of res.st.sections) assert.equal((s.bar - res.st.phraseBar) % 8, 0, `${s.name} starts mid-phrase`);
});

test("follows a key change inside the track", () => {
  const k = res.st.keys;
  assert.equal(k.length, 2, JSON.stringify(k));
  assert.ok(["8B", "8A"].includes(k[0].key)); // C major / A minor progression
  assert.ok(["10B", "10A"].includes(k[1].key)); // two semitones up
  assert.equal(k[1].bar, 88);
  const mid = (k[1].start + k[1].end) / 2;
  assert.equal(S.keyAt(res.st, mid), k[1].key);
  assert.equal(S.keyAt(res.st, 10), k[0].key);
});

test("finds the downbeat whatever the pickup", () => {
  for (const pickupBeats of [0, 1, 2]) {
    const T = makeTrack({ sections: EDM.slice(0, 5), pickupBeats });
    const { st } = run(T);
    assert.ok(Math.abs(st.downbeat - T.downbeat) < 0.03, `pickup ${pickupBeats}: ${st.downbeat} vs ${T.downbeat}`);
  }
});

test("loudness: EBU Tech 3341 case 1 (stereo 1 kHz at -23 dBFS reads -23 LUFS)", () => {
  const sr = 48000, n = sr * 20, a = Math.pow(10, -23 / 20), L = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = a * Math.sin(2 * Math.PI * 1000 * i / sr);
  const R = new Float32Array(L);
  const l = S.loudness(L, R, sr);
  assert.ok(Math.abs(l.lufs - -23) <= 0.1, `${l.lufs}`);
  assert.ok(Math.abs(l.true_peak_db - -23) <= 0.2, `${l.true_peak_db}`);
  assert.ok(l.lra < 0.5);
  // and the analysed track has a sensible reading
  assert.ok(res.st.loudness.lufs < -5 && res.st.loudness.lufs > -30);
});

test("true peak catches overs between samples", () => {
  // a sine at a quarter of the sample rate, phased so every sample misses the crest by 45 degrees
  const sr = 44100, n = sr * 3, L = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = 0.9 * Math.sin(Math.PI / 2 * i + Math.PI / 4);
  const l = S.loudness(L, L, sr);
  assert.ok(l.true_peak_db > l.peak_db + 2.5, `${l.true_peak_db} vs sample peak ${l.peak_db}`);
});

// a hand-made structure for the phrase maths
const hand = {
  downbeat: 1, barSec: 2, phraseBars: 8, phraseBar: 0, keys: [],
  sections: [
    { type: "intro", name: "INTRO", bar: 0, bars: 16, start: 1, end: 33, color: 1 },
    { type: "buildup", name: "BUILDUP", bar: 16, bars: 8, start: 33, end: 49, color: 2 },
    { type: "drop", name: "DROP", bar: 24, bars: 16, start: 49, end: 81, color: 3 },
    { type: "outro", name: "OUTRO", bar: 40, bars: 8, start: 81, end: 97, color: 4 },
  ],
};

test("phrase meter maths: where am I, what's next", () => {
  const w = S.where(hand, 1 + 2 * 11 + 1.1); // bar 11, beat 3
  assert.equal(w.bar, 11); assert.equal(w.beat, 2); assert.equal(w.inPhrase, 3);
  assert.equal(w.phraseStart, 1 + 8 * 2); assert.equal(w.nextPhrase, 1 + 16 * 2);
  assert.equal(w.section.name, "INTRO"); assert.equal(w.next.name, "BUILDUP");
  assert.equal(Math.ceil(w.barsToNext), 5);
});

test("next boundaries for pre-triggering", () => {
  assert.equal(S.nextBoundary(hand, 2.2, "beat"), 2.5);
  assert.equal(S.nextBoundary(hand, 2.2, "bar"), 3);
  assert.equal(S.nextBoundary(hand, 2.2, "phrase"), 17);
  assert.equal(S.nextBoundary(hand, 17, "phrase"), 33); // on a boundary: the next one
  assert.equal(S.nextBoundary(hand, 40, "section"), 49);
  assert.equal(S.nextBoundary({ ...hand, phraseBar: 3 }, 2.2, "phrase"), 1 + 3 * 2);
});

test("auto cues: in time order, the drop included, at most eight", () => {
  const c = S.autoCues(hand);
  assert.deepEqual(c.map((x) => x.name), ["INTRO", "BUILDUP", "DROP", "OUTRO"]);
  const many = S.autoCues(res.st);
  assert.ok(many.length <= 8);
  assert.ok(many.some((x) => x.name === "DROP 1") && many.some((x) => x.name === "DROP 2"));
  for (let i = 1; i < many.length; i++) assert.ok(many[i].pos > many[i - 1].pos);
});

test("an AI analyser's sections merge onto the bar grid, keeping our drops", () => {
  const ext = {
    segments: [
      { start: 0.0, end: edm.downbeat + 32 * edm.barSec + 0.2, label: "intro" },
      { start: edm.downbeat + 32 * edm.barSec + 0.2, end: edm.downbeat + 48 * edm.barSec, label: "break" },
      { start: edm.downbeat + 48 * edm.barSec, end: edm.downbeat + 56 * edm.barSec, label: "verse" },
      { start: edm.downbeat + 56 * edm.barSec, end: edm.downbeat + 72 * edm.barSec, label: "chorus" },
      { start: edm.downbeat + 72 * edm.barSec, end: edm.downbeat + 120 * edm.barSec, label: "outro" },
      { start: edm.downbeat + 120 * edm.barSec, end: edm.downbeat + 121 * edm.barSec, label: "end" },
    ],
  };
  const m = S.merge(res.st, ext);
  assert.equal(m.source, "ai");
  assert.deepEqual(m.sections.map((s) => `${s.type}@${s.bar}`), ["intro@0", "breakdown@32", "buildup@48", "drop@56", "outro@72"]);
  assert.equal(res.st.source, "neon"); // the original is untouched
});

test("regrid keeps sections on their bars when the DJ moves the grid", () => {
  const r = S.regrid(hand, 120, 1.5);
  assert.equal(r.sections[2].start, 1.5 + 24 * 2);
  assert.equal(r.sections[2].bar, 24);
});

test("summary for the AI", () => {
  const sm = S.summary(res.st);
  assert.equal(sm.sections[0].name, "INTRO");
  assert.equal(sm.sections[0].bar, 1);
  assert.equal(sm.key_changes.length, 2);
  assert.equal(typeof sm.lufs, "number");
});

test("auto mix mixes out at the OUTRO section, on a phrase", () => {
  const pk = A.analyse(A.bufferOf(edm.L, edm.L, edm.sr), null).peaks;
  const a = { bpm: res.an.bpm, offset: res.st.downbeat, duration: edm.L.length / edm.sr, pps: pk.pps, amp: pk.amp, low: pk.low };
  const withSt = AM.mixPoints(Object.assign({ structure: res.st }, a));
  const outro = res.st.sections.find((s) => s.type === "outro");
  assert.ok(Math.abs(withSt.outAt - outro.start) < 0.05, `${withSt.outAt} vs ${outro.start}`);
  assert.equal(withSt.introBars, 16);
  // short tracks and no structure still work as before
  assert.ok(AM.mixPoints(a).outAt > 0);
});

test("silence and very short audio don't break it", () => {
  const st = S.analyse(new Float32Array(44100 * 5), null, 44100, 120, 0);
  assert.deepEqual(st.sections, []);
  const st2 = S.analyse(new Float32Array(44100 * 40), null, 44100, 120, 0);
  assert.ok(Array.isArray(st2.sections));
});
