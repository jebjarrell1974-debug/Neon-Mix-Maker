// A synthetic dance track with a known structure, for the structure tests:
// kick, hats, bass, chords, snare-roll builds and a riser, laid out in
// sections we choose, optionally with a key change and a pickup before bar 1.
"use strict";

const NOTE = { A: 57, B: 59, C: 48, D: 50, E: 52, F: 53, G: 55 }; // MIDI, around the bass/chord range
const hz = (m) => 440 * Math.pow(2, (m - 69) / 12);

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 * 2 - 1; }; }

// sections: [{ type, bars, kick, hat, bass, chords, roll, riser, gain, shift }]
function makeTrack({ sr = 22050, bpm = 126, sections, pickupBeats = 0, lead = 0.3 } = {}) {
  const beat = 60 / bpm, bar = beat * 4;
  const totalBars = sections.reduce((s, x) => s + x.bars, 0);
  const start = lead + pickupBeats * beat; // time of the first downbeat
  const L = new Float32Array(Math.ceil((start + totalBars * bar + 2) * sr));
  const noise = rng(7);
  const add = (t, len, fn) => { const i0 = Math.floor(t * sr), n = Math.floor(len * sr); for (let i = 0; i < n && i0 + i < L.length; i++) if (i0 + i >= 0) L[i0 + i] += fn(i / sr); };
  const kick = (t, g) => add(t, 0.3, (x) => g * Math.sin(2 * Math.PI * (50 * x + 70 * (1 - Math.exp(-x * 30)) / 30)) * Math.exp(-x * 9));
  const hat = (t, g) => add(t, 0.04, (x) => g * noise() * Math.exp(-x * 90) * 0.5);
  const snare = (t, g) => add(t, 0.09, (x) => g * (noise() * 0.8 + 0.3 * Math.sin(2 * Math.PI * 190 * x)) * Math.exp(-x * 35));
  const tone = (t, len, f, g, harm = [1]) => add(t, len, (x) => { let s = 0; harm.forEach((a, k) => { s += a * Math.sin(2 * Math.PI * f * (k + 1) * x); }); const env = Math.min(1, x / 0.01) * Math.min(1, (len - x) / 0.02); return g * s * env; });
  // A minor: Am F C G (roots A F C G), triads
  const prog = [[NOTE.A, [0, 3, 7]], [NOTE.F, [0, 4, 7]], [NOTE.C, [0, 4, 7]], [NOTE.G, [0, 4, 7]]];
  // pickup: hats before the first downbeat
  for (let b = 0; b < pickupBeats; b++) { hat(lead + b * beat, 0.4); hat(lead + (b + 0.5) * beat, 0.3); }
  let barNo = 0;
  const truth = [];
  for (const S of sections) {
    truth.push({ type: S.type, bar: barNo, bars: S.bars });
    const g = S.gain ?? 1, shift = S.shift || 0;
    for (let k = 0; k < S.bars; k++, barNo++) {
      const t0 = start + barNo * bar;
      const [root, tri] = prog[barNo % 4];
      for (let q = 0; q < 4; q++) {
        const t = t0 + q * beat;
        if (S.kick) kick(t, 0.9 * g);
        if (S.hat) { hat(t + beat / 2, 0.35 * g); if (S.hat > 1) { hat(t, 0.2 * g); hat(t + beat / 4, 0.15 * g); hat(t + 3 * beat / 4, 0.15 * g); } }
        if (S.bass) for (const e of [0, 0.5]) tone(t + e * beat, beat * 0.45, hz(root - 24 + shift), 0.5 * g, [1, 0.5, 0.25]);
        if (S.roll) {
          const prog01 = (k * 4 + q) / (S.bars * 4), div = prog01 < 0.5 ? 2 : prog01 < 0.75 ? 4 : 8;
          for (let d = 0; d < div; d++) snare(t + d * beat / div, (0.15 + 0.5 * prog01) * g);
        }
      }
      if (S.chords) for (const iv of tri) tone(t0, bar * 0.98, hz(root + 12 + iv + shift), 0.12 * g * (S.chords || 1), [1, 0.3]);
      if (S.riser) { const p0 = k / S.bars; add(t0, bar, (x) => g * 0.25 * (p0 + x / bar / S.bars) * noise()); }
    }
  }
  // gentle normalise
  let pk = 0; for (const x of L) pk = Math.max(pk, Math.abs(x));
  for (let i = 0; i < L.length; i++) L[i] *= 0.9 / pk;
  return { L, sr, bpm, downbeat: start, barSec: bar, truth };
}

const EDM = [
  { type: "intro", bars: 16, kick: 1, hat: 1, gain: 0.8 },
  { type: "verse", bars: 16, kick: 1, hat: 1, bass: 1, chords: 1 },
  { type: "breakdown", bars: 16, hat: 1, chords: 1.4, gain: 0.7 },
  { type: "buildup", bars: 8, roll: 1, riser: 1, chords: 1, gain: 0.8 },
  { type: "drop", bars: 16, kick: 1, hat: 2, bass: 1, chords: 1.2 },
  { type: "breakdown", bars: 8, chords: 1.4, gain: 0.6 },
  { type: "buildup", bars: 8, roll: 1, riser: 1, chords: 1, gain: 0.8 },
  { type: "drop", bars: 16, kick: 1, hat: 2, bass: 1, chords: 1.2, shift: 2 },
  { type: "outro", bars: 16, kick: 1, hat: 1, chords: 0.6, gain: 0.8, shift: 2 },
];

module.exports = { makeTrack, EDM };
