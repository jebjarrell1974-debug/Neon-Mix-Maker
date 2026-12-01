// What the library keeps about a track (analysis.js libraryRecord), from one
// pass of the worker's "library" op. Run: node --test tests/js/*.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const A = require("../../neonmix/gui/static/analysis.js");
const { makeTrack, EDM } = require("./synth.js");

const T = makeTrack({ sections: EDM, pickupBeats: 3 });
const rec = A.runInline({ op: "library", L: T.L, R: null, sr: T.sr }).rec;

test("one pass gives the grid, key, structure, loudness, energy and a preview", () => {
  assert.equal(rec.an_v, A.LIBRARY_V);
  assert.equal(rec.bpm, 126);
  assert.equal(rec.grid_v, 2);
  assert.ok(Math.abs(rec.offset - T.downbeat) < 0.03, `${rec.offset} vs ${T.downbeat}`);
  assert.equal(rec.sections, EDM.length);
  assert.equal(rec.key_changes, 1);
  assert.ok(rec.lufs < -5 && rec.lufs > -30);
  assert.ok(rec.energy >= 1 && rec.energy <= 10);
  assert.equal(rec.length_s, Math.round(T.L.length / T.sr));
  assert.match(rec.wave, /^[0-9]{64}$/);
});

test("the preview shows quiet parts as quiet, and a lone spike doesn't flatten it", () => {
  const amp = new Float32Array(640).fill(0.5);
  for (let i = 0; i < 160; i++) amp[i] = 0.1; // a quiet intro
  amp[600] = 50; // one click
  const w = A.waveDigits(amp);
  assert.equal(w.length, 64);
  assert.ok(Number(w[2]) <= 1, w);
  assert.ok(Number(w[40]) >= 8, w);
  assert.equal(A.waveDigits(null), "");
});

test("energy rises with loudness, busyness and tempo", () => {
  const st = (lufs, dens) => ({ loudness: { lufs }, bars: { dens: new Array(32).fill(dens) } });
  const calm = A.energyRating(st(-18, 0.2), 90), hot = A.energyRating(st(-7, 0.9), 128);
  assert.ok(calm <= 3, `calm ${calm}`);
  assert.ok(hot >= 8, `hot ${hot}`);
  assert.ok(A.energyRating(st(-12, 0.5), 120) > calm);
  assert.equal(A.energyRating(null, 0) >= 1, true);
});

test("silence and short files still give a record, without a structure", () => {
  const r = A.runInline({ op: "library", L: new Float32Array(22050 * 5), R: null, sr: 22050 }).rec;
  assert.equal(r.an_v, A.LIBRARY_V);
  assert.ok(!r.sections);
});
