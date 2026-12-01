// NEON song structure: what a DJ hears in a track, worked out from the audio.
//
//  - downbeats: which beat of the grid is the "1" of each bar
//  - phrases: 8-bar blocks, lined up with where the music actually changes
//  - sections: intro, verse, chorus, buildup, drop, breakdown, bridge,
//    instrumental, outro, each on the bar grid
//  - key over time: the key of each stretch of the track, so a key change
//    halfway through is followed instead of averaged away
//  - loudness: integrated loudness (LUFS, ITU-R BS.1770 / EBU R128 gating),
//    loudness range (LU) and true peak (dBTP)
//
// Everything is our own code and runs in the analysis worker on every track
// as it loads (a few hundred milliseconds), with no model to download. An
// optional AI analyser (structure_ai.py, e.g. All-In-One) can supply better
// section boundaries and verse/chorus labels later; merge() folds those in
// and keeps our buildup/drop reading on top.
//
// Pure functions: also loaded by node tests, and by the page for the phrase
// maths (where am I in the phrase, when is the next one, what comes next).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NeonStructure = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Section kinds, in the colours the waveforms use.
  const TYPES = {
    intro:        { name: "INTRO", color: 0x3d7bff },
    verse:        { name: "VERSE", color: 0x2ee6a6 },
    chorus:       { name: "CHORUS", color: 0xff4fa3 },
    buildup:      { name: "BUILDUP", color: 0xffb000 },
    drop:         { name: "DROP", color: 0xff3b30 },
    breakdown:    { name: "BREAKDOWN", color: 0x9b6bff },
    bridge:       { name: "BRIDGE", color: 0x00d0ff },
    instrumental: { name: "INSTRUMENTAL", color: 0x8fd14f },
    outro:        { name: "OUTRO", color: 0x2f5bd0 },
  };
  const PHRASE_BARS = 8;
  const VERSION = 1;

  const CAMELOT_MAJOR = ["8B", "3B", "10B", "5B", "12B", "7B", "2B", "9B", "4B", "11B", "6B", "1B"];
  const CAMELOT_MINOR = ["5A", "12A", "7A", "2A", "9A", "4A", "11A", "6A", "1A", "8A", "3A", "10A"];
  const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  const mod = (a, n) => ((a % n) + n) % n;
  const mean = (xs, a = 0, b = xs.length) => { let s = 0, n = 0; for (let i = Math.max(0, a); i < Math.min(xs.length, b); i++) { s += xs[i]; n++; } return n ? s / n : 0; };
  const pct = (xs, p) => { const v = Array.from(xs).sort((a, b) => a - b); return v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : 0; };
  const db = (x) => 10 * Math.log10(Math.max(1e-12, x));

  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < half; k++) {
          const a = i + k, b = a + half;
          const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
          const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
        }
      }
    }
  }

  // ------------------------------------------------------------ spectrum
  // Short-time spectrum at ~11 kHz: band energies (bass < 150 Hz, mids,
  // highs > 2 kHz), onset strength (spectral flux, all and bass only) and a
  // 12-note chroma per frame. About 11 frames a second.
  function frames(L, R, sr) {
    const f = Math.max(1, Math.round(sr / 11025)), fs = sr / f;
    const n = Math.floor(L.length / f), x = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0; const b = i * f;
      for (let k = 0; k < f; k++) s += L[b + k] + (R ? R[b + k] : L[b + k]);
      x[i] = s / (2 * f);
    }
    const N = 2048, hop = 1024, H = N / 2, nf = n >= N ? Math.floor((n - N) / hop) + 1 : 0;
    const win = new Float32Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
    const band = new Int8Array(H), pc = new Int8Array(H).fill(-1), pw = new Float32Array(H);
    for (let k = 1; k < H; k++) {
      const hz = k * fs / N;
      band[k] = hz < 150 ? 0 : hz < 2000 ? 1 : 2;
      if (hz >= 100 && hz <= 2100) {
        const midi = 69 + 12 * Math.log2(hz / 440), near = Math.round(midi), d = Math.abs(midi - near);
        if (d < 0.45) { pc[k] = mod(near, 12); pw[k] = 1 - d / 0.45; }
      }
    }
    const low = new Float32Array(nf), midE = new Float32Array(nf), high = new Float32Array(nf);
    const flux = new Float32Array(nf), lowFlux = new Float32Array(nf), chroma = new Float32Array(nf * 12);
    const re = new Float32Array(N), im = new Float32Array(N), prev = new Float32Array(H);
    for (let j = 0; j < nf; j++) {
      const s = j * hop;
      for (let i = 0; i < N; i++) { re[i] = x[s + i] * win[i]; im[i] = 0; }
      fft(re, im);
      let e0 = 0, e1 = 0, e2 = 0, fl = 0, lf = 0;
      for (let k = 1; k < H; k++) {
        const p = re[k] * re[k] + im[k] * im[k], m = Math.sqrt(p);
        if (band[k] === 0) e0 += p; else if (band[k] === 1) e1 += p; else e2 += p;
        const lm = Math.log(1 + 1000 * m), d = lm - prev[k];
        prev[k] = lm;
        if (d > 0) { fl += d; if (band[k] === 0) lf += d; }
        if (pc[k] >= 0) chroma[j * 12 + pc[k]] += m * pw[k];
      }
      low[j] = e0; midE[j] = e1; high[j] = e2; flux[j] = j ? fl : 0; lowFlux[j] = j ? lf : 0;
    }
    return { fps: fs / hop, t0: (N / 2) / fs, n: nf, low, mid: midE, high, flux, lowFlux, chroma };
  }

  // Per beat of the grid: mean band energies, onset strength right on the
  // beat, and the chroma over the beat.
  function beatFeatures(F, bpm, offset, duration) {
    const beat = 60 / bpm, nb = Math.max(0, Math.floor((duration - offset) / beat));
    const B = { n: nb, beat, low: new Float32Array(nb), mid: new Float32Array(nb), high: new Float32Array(nb),
      flux: new Float32Array(nb), onLow: new Float32Array(nb), onAll: new Float32Array(nb), chroma: new Float32Array(nb * 12) };
    const fi = (t) => (t - F.t0) * F.fps;
    for (let b = 0; b < nb; b++) {
      const t = offset + b * beat;
      const j0 = Math.max(0, Math.ceil(fi(t))), j1 = Math.min(F.n, Math.ceil(fi(t + beat)));
      let c = 0;
      for (let j = j0; j < j1; j++) {
        B.low[b] += F.low[j]; B.mid[b] += F.mid[j]; B.high[b] += F.high[j]; B.flux[b] += F.flux[j];
        for (let p = 0; p < 12; p++) B.chroma[b * 12 + p] += F.chroma[j * 12 + p];
        c++;
      }
      if (c) { B.low[b] /= c; B.mid[b] /= c; B.high[b] /= c; B.flux[b] /= c; }
      let s = 0; for (let p = 0; p < 12; p++) s += B.chroma[b * 12 + p];
      if (s > 0) for (let p = 0; p < 12; p++) B.chroma[b * 12 + p] /= s;
      const k = Math.round(fi(t));
      for (const j of [k - 1, k, k + 1]) if (j >= 0 && j < F.n) { B.onLow[b] = Math.max(B.onLow[b], F.lowFlux[j]); B.onAll[b] = Math.max(B.onAll[b], F.flux[j]); }
    }
    return B;
  }

  // Which beat in four is the "1". Harmony changes, the bass lands, and
  // sections start on downbeats, so each of the four phases is scored on
  // chord change into the beat, bass onset on it, and level jumps at it.
  function downbeatPhase(B) {
    if (B.n < 16) return 0;
    const cos = (a, b) => { let s = 0, na = 0, nb = 0; for (let p = 0; p < 12; p++) { const x = B.chroma[a * 12 + p], y = B.chroma[b * 12 + p]; s += x * y; na += x * x; nb += y * y; } return na && nb ? s / Math.sqrt(na * nb) : 1; };
    const harm = new Float32Array(B.n), jump = new Float32Array(B.n);
    for (let b = 1; b < B.n; b++) {
      harm[b] = 1 - cos(b - 1, b);
      const e0 = B.low[b - 1] + B.mid[b - 1] + B.high[b - 1], e1 = B.low[b] + B.mid[b] + B.high[b];
      jump[b] = Math.abs(db(e1 + 1e-9) - db(e0 + 1e-9));
    }
    const norm = (a) => { const m = mean(a) || 1; return a.map((x) => x / m); };
    const H = norm(harm), J = norm(jump), O = norm(B.onLow), A = norm(B.onAll);
    const sc = [0, 0, 0, 0], cnt = [0, 0, 0, 0];
    for (let b = 1; b < B.n; b++) { const k = b % 4; sc[k] += 1.6 * H[b] + 0.8 * J[b] + 0.6 * O[b] + 0.3 * A[b]; cnt[k]++; }
    let best = 0;
    for (let k = 1; k < 4; k++) if (sc[k] / cnt[k] > sc[best] / cnt[best]) best = k;
    return best;
  }

  // Bars from the first downbeat on: level (dB below the loud parts), bass,
  // highs and busyness relative to the track, and chroma.
  function barFeatures(B, phase) {
    const nBars = Math.max(0, Math.floor((B.n - phase) / 4));
    const tot = new Float32Array(nBars), low = new Float32Array(nBars), high = new Float32Array(nBars), dens = new Float32Array(nBars);
    const chroma = new Float32Array(nBars * 12);
    for (let k = 0; k < nBars; k++) {
      for (let i = 0; i < 4; i++) {
        const b = phase + 4 * k + i;
        tot[k] += B.low[b] + B.mid[b] + B.high[b]; low[k] += B.low[b]; high[k] += B.high[b]; dens[k] += B.flux[b];
        for (let p = 0; p < 12; p++) chroma[k * 12 + p] += B.chroma[b * 12 + p] / 4;
      }
    }
    const loud = pct(tot, 0.9) || 1, lowRef = pct(low, 0.75) || 1, highRef = pct(high, 0.75) || 1, densRef = pct(dens, 0.75) || 1;
    const bars = { n: nBars, level: [], bass: [], high: [], dens: [], chroma };
    for (let k = 0; k < nBars; k++) {
      bars.level.push(Math.max(-60, db(tot[k] / loud)));
      bars.bass.push(low[k] / lowRef); bars.high.push(high[k] / highRef); bars.dens.push(dens[k] / densRef);
    }
    return bars;
  }

  // A feature vector per bar for comparing stretches of music.
  function barVec(bars, k) {
    const l2 = (x) => Math.log2(0.05 + x);
    const v = [bars.level[k] / 4, l2(bars.bass[k]), 0.7 * l2(bars.high[k]), 0.7 * l2(bars.dens[k])];
    for (let p = 0; p < 12; p++) v.push(1.2 * bars.chroma[k * 12 + p]);
    return v;
  }
  const dist2 = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2; return s; };
  const avgVec = (vs, a, b) => { const o = new Array(vs[0].length).fill(0); let n = 0; for (let k = Math.max(0, a); k < Math.min(vs.length, b); k++) { for (let i = 0; i < o.length; i++) o[i] += vs[k][i]; n++; } return n ? o.map((x) => x / n) : o; };

  // Where 8-bar phrases start: the bar phase (0..7) where the music changes most.
  function phraseOrigin(vecs) {
    const n = vecs.length;
    if (n < 24) return 0;
    const nov = new Float32Array(n);
    for (let k = 4; k <= n - 4; k++) nov[k] = Math.sqrt(dist2(avgVec(vecs, k - 4, k), avgVec(vecs, k, k + 4)));
    let best = 0, bestS = -1;
    for (let p = 0; p < PHRASE_BARS; p++) {
      let s = 0, c = 0;
      for (let k = p; k < n; k += PHRASE_BARS) if (k >= 4 && k <= n - 4) { s += nov[k]; c++; }
      s = c ? s / c : 0;
      if (p === 0) s *= 1.08; // tracks usually start on a phrase
      if (s > bestS) { bestS = s; best = p; }
    }
    return best;
  }

  // Split the bars into sections: 4-bar blocks (aligned to the phrases),
  // grouped by dynamic programming so each section is as uniform as possible,
  // with a cost per section and a nudge toward lengths in whole phrases.
  function segment(vecs, origin, lamK = 0.4) {
    const n = vecs.length;
    if (!n) return [];
    const starts = [0];
    for (let k = mod(origin, 4) || 4; k < n; k += 4) starts.push(k);
    const blocks = starts.map((s, i) => ({ b0: s, b1: i + 1 < starts.length ? starts[i + 1] : n }));
    const dim = vecs[0].length;
    const bv = blocks.map((b) => avgVec(vecs, b.b0, b.b1));
    // normalise each dimension over the blocks
    const mu = new Array(dim).fill(0), sd = new Array(dim).fill(0);
    for (const v of bv) for (let i = 0; i < dim; i++) mu[i] += v[i] / bv.length;
    for (const v of bv) for (let i = 0; i < dim; i++) sd[i] += (v[i] - mu[i]) ** 2 / bv.length;
    const W = [1.3, 1.3, 0.9, 0.9, ...new Array(12).fill(0.35)];
    const z = bv.map((v) => v.map((x, i) => W[i] * (x - mu[i]) / Math.max(0.15, Math.sqrt(sd[i]))));
    const wsum = W.reduce((s, w) => s + w * w, 0);
    const lam = lamK * wsum;
    const m = blocks.length, best = new Float64Array(m + 1).fill(Infinity), from = new Int32Array(m + 1);
    best[0] = 0;
    for (let j = 1; j <= m; j++) {
      for (let i = Math.max(0, j - 16); i < j; i++) {
        // within-section spread, weighted by bars
        const mean_ = new Array(dim).fill(0); let wt = 0;
        for (let b = i; b < j; b++) { const w = (blocks[b].b1 - blocks[b].b0) / 4; wt += w; for (let d = 0; d < dim; d++) mean_[d] += w * z[b][d]; }
        for (let d = 0; d < dim; d++) mean_[d] /= wt;
        let cost = 0;
        for (let b = i; b < j; b++) cost += (blocks[b].b1 - blocks[b].b0) / 4 * dist2(z[b], mean_);
        const bars = blocks[j - 1].b1 - blocks[i].b0;
        const edge = i === 0 || j === m;
        const shape = edge || bars % PHRASE_BARS === 0 ? 0 : 0.35 * lam;
        const c = best[i] + cost + lam + shape;
        if (c < best[j]) { best[j] = c; from[j] = i; }
      }
    }
    const segs = [];
    for (let j = m; j > 0; j = from[j]) segs.unshift({ b0: blocks[from[j]].b0, b1: blocks[j - 1].b1 });
    return segs;
  }

  // ------------------------------------------------------------- labels
  function describe(bars, s) {
    const len = s.b1 - s.b0, q = Math.max(1, Math.floor(len / 4));
    const lv = mean(bars.level, s.b0, s.b1), bass = mean(bars.bass, s.b0, s.b1);
    const hi = mean(bars.high, s.b0, s.b1), dn = mean(bars.dens, s.b0, s.b1);
    const rise = (mean(bars.level, s.b1 - q, s.b1) - mean(bars.level, s.b0, s.b0 + q)) / 3 +
      1.5 * (mean(bars.dens, s.b1 - q, s.b1) - mean(bars.dens, s.b0, s.b0 + q)) +
      1.0 * (mean(bars.high, s.b1 - q, s.b1) - mean(bars.high, s.b0, s.b0 + q));
    return Object.assign(s, { level: lv, bass, high: hi, dens: dn, rise });
  }
  const isFull = (s) => s.bass >= 0.55 && s.level >= -7;

  function label(bars, vecs, segs) {
    const n = bars.n;
    segs.forEach((s) => describe(bars, s));
    // lead-in and run-out without the full groove
    let a = 0; while (a < segs.length && !isFull(segs[a]) && segs[a].b1 <= n * 0.45) a++;
    let z = segs.length; while (z > a && !isFull(segs[z - 1]) && segs[z - 1].b0 >= n * 0.55) z--;
    for (let i = 0; i < a; i++) segs[i].type = "intro";
    for (let i = z; i < segs.length; i++) segs[i].type = "outro";
    // a build at the end of the intro, right before the first full section
    if (a > 0 && a < segs.length) {
      const s = segs[a - 1];
      if (a > 1 && s.rise > 0.9 && s.b1 - s.b0 <= 16) s.type = "buildup";
    }
    // a lift just before a full section: split off a buildup from a long low stretch
    for (let i = a; i < z; i++) {
      const s = segs[i], next = segs[i + 1];
      if (isFull(s) || !next || !isFull(next)) continue;
      const len = s.b1 - s.b0;
      if (len >= 16) {
        for (const tail of [8, 4]) {
          const t = describe(bars, { b0: s.b1 - tail, b1: s.b1 });
          const before = describe(bars, { b0: s.b0, b1: s.b1 - tail });
          if (t.rise > 0.9 || t.dens - before.dens > 0.35 || t.level - before.level > 2.5) {
            segs.splice(i + 1, 0, Object.assign(t, { type: "buildup" }));
            Object.assign(s, before);
            z++; i++;
            break;
          }
        }
      }
    }
    // is this a build-and-drop track? (bass falls away mid-track, then slams back)
    const mid = segs.slice(a, z);
    const lowMid = mid.filter((s) => !isFull(s) && s.type !== "buildup");
    const edm = mid.some((s, i) => !isFull(s) && s.b1 - s.b0 >= 8 && i + 1 < mid.length && isFull(mid[i + 1]) && mid[i + 1].bass > 1.8 * Math.max(0.05, s.bass));
    // repeated material: group sections that sound alike
    const vecOf = (s) => avgVec(vecs, s.b0, s.b1);
    const groups = [];
    for (const s of mid) {
      const v = vecOf(s);
      let g = groups.find((G) => dist2(G.v, v) < 0.9);
      if (!g) { g = { v, members: [] }; groups.push(g); }
      g.members.push(s); s.group = groups.indexOf(g);
    }
    for (let i = 0; i < mid.length; i++) {
      const s = mid[i];
      if (s.type) continue;
      const prev = i > 0 ? mid[i - 1] : segs[a - 1], next = mid[i + 1];
      if (!isFull(s)) {
        if (next && isFull(next) && (s.rise > 0.9 || (edm && s.b1 - s.b0 <= 8))) s.type = "buildup";
        else if (edm || s.bass < 0.35) s.type = "breakdown";
        else s.type = "bridge";
        continue;
      }
      if (edm) {
        s.type = prev && !isFull(prev) && prev.type !== "intro" ? "drop"
          : prev && prev.type === "buildup" ? "drop" : "verse";
        if (s.type === "verse" && prev && (prev.type === "drop") && groups[s.group].members.some((m) => m.type === "drop")) s.type = "drop";
      }
    }
    // songs: the loudest repeated material is the chorus, other repeats are verses
    if (!edm) {
      const full = mid.filter((s) => !s.type);
      const score = (G) => G.members.reduce((t, s) => t + s.level + 2 * s.high + 2 * s.dens, 0) / G.members.length;
      const rep = groups.filter((G) => G.members.filter((s) => !s.type).length >= 2);
      const ch = rep.length ? rep.reduce((x, y) => (score(y) > score(x) ? y : x)) : null;
      const med = pct(full.map((s) => s.level + 2 * s.high), 0.5);
      for (const s of full) {
        const G = groups[s.group];
        if (ch) s.type = G === ch ? "chorus" : rep.includes(G) ? "verse" : (s.level + 2 * s.high > score(ch) / G.members.length - 0.5 ? "instrumental" : "bridge");
        else s.type = s.level + 2 * s.high > med ? "chorus" : "verse";
      }
      // a song that opens straight into a verse has no intro label; one-off sections are bridges
    }
    for (const s of segs) if (!s.type) s.type = isFull(s) ? "verse" : "breakdown";
    // merge neighbours that ended up with the same label
    const out = [];
    for (const s of segs) {
      const p = out[out.length - 1];
      if (p && p.type === s.type && s.type !== "drop" && s.type !== "chorus") { p.b1 = s.b1; describe(bars, p); }
      else out.push(s);
    }
    return { sections: out, edm };
  }

  // ------------------------------------------------------- key over time
  // Key per phrase (Krumhansl-Kessler profiles on the chroma), smoothed with
  // a Viterbi pass that charges for every change, so only a real modulation
  // (one that holds) shows up.
  function keyTimeline(bars, origin) {
    const n = bars.n;
    if (n < 8) return [];
    const cuts = [0];
    for (let k = mod(origin, PHRASE_BARS) || PHRASE_BARS; k < n; k += PHRASE_BARS) cuts.push(k);
    const wins = cuts.map((b0, i) => ({ b0, b1: i + 1 < cuts.length ? cuts[i + 1] : n }));
    if (wins.length > 1 && wins[wins.length - 1].b1 - wins[wins.length - 1].b0 < 4) wins[wins.length - 2].b1 = wins.pop().b1;
    const prof = (P, root) => { const m = P.reduce((a, b) => a + b) / 12; return Array.from({ length: 12 }, (_, i) => P[mod(i - root, 12)] - m); };
    const keys = [];
    for (let r = 0; r < 12; r++) { keys.push({ cam: CAMELOT_MAJOR[r], p: prof(KK_MAJOR, r) }); keys.push({ cam: CAMELOT_MINOR[r], p: prof(KK_MINOR, r) }); }
    const corr = (c, p) => { const m = c.reduce((a, b) => a + b) / 12; let s = 0, dx = 0, dp = 0; for (let i = 0; i < 12; i++) { const u = c[i] - m; s += u * p[i]; dx += u * u; dp += p[i] * p[i]; } return dx && dp ? s / Math.sqrt(dx * dp) : 0; };
    const S = wins.map((w) => {
      const c = new Array(12).fill(0);
      for (let k = w.b0; k < w.b1; k++) for (let p = 0; p < 12; p++) c[p] += bars.chroma[k * 12 + p];
      // how tonal the stretch is: drums and noise give a flat chroma, which
      // says nothing about the key, so those stretches follow their neighbours
      const m = c.reduce((a, b) => a + b) / 12;
      const sd = Math.sqrt(c.reduce((a, b) => a + (b - m) ** 2, 0) / 12);
      w.tonal = m > 0 ? sd / m : 0;
      return keys.map((K) => corr(c, K.p));
    });
    const medT = pct(wins.map((w) => w.tonal), 0.5) || 1;
    wins.forEach((w, i) => { const wt = Math.max(0, Math.min(1, (w.tonal / medT - 0.6) / 0.4)); S[i] = S[i].map((x) => x * wt); });
    const PEN = 0.8, K = keys.length;
    let prev = S[0].slice();
    const back = [];
    for (let w = 1; w < S.length; w++) {
      let bi = 0; for (let k = 1; k < K; k++) if (prev[k] > prev[bi]) bi = k;
      const cur = new Array(K), bp = new Int16Array(K);
      for (let k = 0; k < K; k++) {
        const stay = prev[k], jump = prev[bi] - PEN;
        if (stay >= jump) { cur[k] = stay + S[w][k]; bp[k] = k; } else { cur[k] = jump + S[w][k]; bp[k] = bi; }
      }
      back.push(bp); prev = cur;
    }
    let k = 0; for (let i = 1; i < K; i++) if (prev[i] > prev[k]) k = i;
    const path = [k];
    for (let w = back.length - 1; w >= 0; w--) { k = back[w][k]; path.unshift(k); }
    const segs = [];
    path.forEach((ki, w) => {
      const last = segs[segs.length - 1];
      if (last && last.key === keys[ki].cam) last.b1 = wins[w].b1;
      else segs.push({ b0: wins[w].b0, b1: wins[w].b1, key: keys[ki].cam, conf: 0 });
    });
    for (const s of segs) {
      const ws = wins.map((w, i) => [w, i]).filter(([w]) => w.b0 >= s.b0 && w.b1 <= s.b1).map(([, i]) => i);
      const ki = keys.findIndex((K2) => K2.cam === s.key);
      s.conf = ws.length ? Math.round(100 * mean(ws.map((i) => S[i][ki]))) / 100 : 0;
    }
    // a key needs to hold for two phrases to count as a change
    for (let i = 0; i < segs.length && segs.length > 1; i++) {
      if (segs[i].b1 - segs[i].b0 >= 2 * PHRASE_BARS) continue;
      const into = i === 0 ? segs[1] : i === segs.length - 1 ? segs[i - 1] : (segs[i - 1].b1 - segs[i - 1].b0 >= segs[i + 1].b1 - segs[i + 1].b0 ? segs[i - 1] : segs[i + 1]);
      into.b0 = Math.min(into.b0, segs[i].b0); into.b1 = Math.max(into.b1, segs[i].b1);
      segs.splice(i, 1); i = -1;
    }
    // relative major/minor (8A/8B) share their notes: one key for DJ purposes, the longer one's name
    const num = (k) => parseInt(k, 10);
    for (let i = 1; i < segs.length; i++) {
      const a = segs[i - 1], b = segs[i];
      if (a.key === b.key || num(a.key) === num(b.key)) {
        if (b.b1 - b.b0 > a.b1 - a.b0) a.key = b.key;
        a.b1 = b.b1; segs.splice(i, 1); i--;
      }
    }
    return segs;
  }

  // ----------------------------------------------------------- loudness
  // ITU-R BS.1770-4: K-weighting (a high shelf, then a high-pass), mean
  // square per 400 ms block every 100 ms, absolute gate -70 LUFS, relative
  // gate -10 LU. Loudness range per EBU Tech 3342 (3 s blocks, -20 LU gate,
  // 10th to 95th percentile). True peak: 4x oversampled around the peaks.
  function kWeights(sr) {
    let f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
    let K = Math.tan(Math.PI * f0 / sr);
    const Vh = Math.pow(10, G / 20), Vb = Math.pow(Vh, 0.4996667741545416);
    let a0 = 1 + K / Q + K * K;
    const shelf = { b0: (Vh + Vb * K / Q + K * K) / a0, b1: 2 * (K * K - Vh) / a0, b2: (Vh - Vb * K / Q + K * K) / a0, a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0 };
    f0 = 38.13547087602444; Q = 0.5003270373238773; K = Math.tan(Math.PI * f0 / sr);
    a0 = 1 + K / Q + K * K;
    const hp = { b0: 1, b1: -2, b2: 1, a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0 };
    return [shelf, hp];
  }
  function loudness(L, R, sr) {
    const chans = R && R !== L ? [L, R] : [L];
    const n = L.length, sub = Math.max(1, Math.round(sr * 0.1)), nSub = Math.floor(n / sub);
    if (nSub < 4) return null;
    const z = new Float64Array(nSub);
    const [f1, f2] = kWeights(sr);
    let peak = 0;
    for (const x of chans) {
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0, u1 = 0, u2 = 0, w1 = 0, w2 = 0;
      for (let i = 0; i < nSub * sub; i++) {
        const v = x[i], av = v < 0 ? -v : v;
        if (av > peak) peak = av;
        const y = f1.b0 * v + f1.b1 * x1 + f1.b2 * x2 - f1.a1 * y1 - f1.a2 * y2;
        x2 = x1; x1 = v; y2 = y1; y1 = y;
        const w = f2.b0 * y + f2.b1 * u1 + f2.b2 * u2 - f2.a1 * w1 - f2.a2 * w2;
        u2 = u1; u1 = y; w2 = w1; w1 = w;
        z[(i / sub) | 0] += w * w;
      }
    }
    for (let j = 0; j < nSub; j++) z[j] /= sub;
    if (chans.length === 1) for (let j = 0; j < nSub; j++) z[j] *= 2; // mono plays from both speakers
    const lufs = (ms) => -0.691 + 10 * Math.log10(Math.max(1e-12, ms));
    const gated = (blockSubs, step, relGate) => {
      const bl = [];
      for (let j = 0; j + blockSubs <= nSub; j += step) { let s = 0; for (let i = 0; i < blockSubs; i++) s += z[j + i]; bl.push(s / blockSubs); }
      const abs = bl.filter((m) => lufs(m) > -70);
      if (!abs.length) return { blocks: [], thr: -70 };
      const thr = lufs(abs.reduce((a, b) => a + b) / abs.length) + relGate;
      return { blocks: abs.filter((m) => lufs(m) > thr), thr };
    };
    const I = gated(4, 1, -10);
    const integrated = I.blocks.length ? lufs(I.blocks.reduce((a, b) => a + b) / I.blocks.length) : -70;
    const S = gated(30, 10, -20);
    const st = S.blocks.map(lufs).sort((a, b) => a - b);
    const lra = st.length > 1 ? st[Math.floor(0.95 * (st.length - 1))] - st[Math.floor(0.1 * (st.length - 1))] : 0;
    // true peak: 4x oversampling (windowed sinc, 16 taps a phase) near the peaks only
    let tp = peak;
    if (peak > 0) {
      const T = 8, taps = [1, 2, 3].map((ph) => {
        const fr = ph / 4, h = [];
        for (let k = -T + 1; k <= T; k++) { const t = k - fr, s = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t); h.push(s * (0.5 + 0.5 * Math.cos(Math.PI * t / T))); }
        return h;
      });
      const thr = peak * 0.7;
      for (const x of chans) {
        for (let i = T; i < n - T; i++) {
          const v = x[i];
          if ((v < 0 ? -v : v) < thr) continue;
          for (const h of taps) {
            let s = 0; for (let k = 0; k < h.length; k++) s += h[k] * x[i - T + 1 + k];
            if (s < 0) s = -s;
            if (s > tp) tp = s;
          }
        }
      }
    }
    const r1 = (x) => Math.round(x * 10) / 10;
    return { lufs: r1(integrated), lra: r1(lra), peak_db: r1(20 * Math.log10(Math.max(1e-9, peak))), true_peak_db: r1(20 * Math.log10(Math.max(1e-9, tp))) };
  }

  // --------------------------------------------------------------- main
  // L, R: Float32Arrays (R may be null), sr: sample rate, bpm/offset: the
  // beat grid (offset = a beat). Returns the structure, and `downbeat`: the
  // time of the first downbeat, to use as the grid offset so bar 1 is a "1".
  function analyse(L, R, sr, bpm, offset, opts = {}) {
    const duration = L.length / sr;
    const out = { v: VERSION, bpm, downbeat: offset || 0, barSec: bpm ? 240 / bpm : 0, phraseBars: PHRASE_BARS, phraseBar: 0,
      sections: [], keys: [], energy: [], edm: false, loudness: null, source: "neon" };
    try { out.loudness = loudness(L, R, sr); } catch (e) { out.loudness = null; }
    if (!bpm || duration < 20) return out;
    const F = frames(L, R, sr);
    const B = beatFeatures(F, bpm, offset, duration);
    const phase = opts.keepDownbeat ? 0 : downbeatPhase(B);
    out.downbeat = offset + phase * B.beat;
    const bars = barFeatures(B, phase);
    if (bars.n < 8) return out;
    const vecs = []; for (let k = 0; k < bars.n; k++) vecs.push(barVec(bars, k));
    out.phraseBar = phraseOrigin(vecs);
    const { sections, edm } = label(bars, vecs, segment(vecs, out.phraseBar, opts.lam));
    out.edm = edm;
    out.sections = finish(out, sections);
    out.keys = keyTimeline(bars, out.phraseBar).map((s) => ({ start: r3(out.downbeat + s.b0 * out.barSec), end: r3(out.downbeat + s.b1 * out.barSec), bar: s.b0, bars: s.b1 - s.b0, key: s.key, conf: s.conf }));
    out.energy = bars.level.map((l, k) => Math.round(Math.max(0, Math.min(1, (l + 24) / 24 * 0.7 + 0.3 * Math.min(1, bars.dens[k]))) * 100) / 100);
    out.bars = { level: bars.level.map(r1), bass: bars.bass.map(r2), high: bars.high.map(r2), dens: bars.dens.map(r2) };
    return out;
  }
  const r1 = (x) => Math.round(x * 10) / 10, r2 = (x) => Math.round(x * 100) / 100, r3 = (x) => Math.round(x * 1000) / 1000;

  // sections in seconds, with names ("DROP 2") and colours
  function finish(st, segs) {
    const count = {}, seen = {};
    for (const s of segs) count[s.type] = (count[s.type] || 0) + 1;
    return segs.map((s) => {
      seen[s.type] = (seen[s.type] || 0) + 1;
      const T = TYPES[s.type] || TYPES.verse;
      return {
        type: s.type, name: T.name + (count[s.type] > 1 ? " " + seen[s.type] : ""), color: T.color,
        bar: s.b0, bars: s.b1 - s.b0, start: r3(st.downbeat + s.b0 * st.barSec), end: r3(st.downbeat + s.b1 * st.barSec),
        level: s.level != null ? r1(s.level) : undefined,
      };
    });
  }

  // ------------------------------------------- AI analyser results merged in
  // ext: { downbeats: [s...]?, segments: [{start, end, label}] } (All-In-One
  // style labels). Boundaries snap to our bar grid; our bar readings still
  // decide buildups and drops, which song-structure datasets don't label.
  const EXT_LABELS = { intro: "intro", verse: "verse", chorus: "chorus", bridge: "bridge", inst: "instrumental", solo: "instrumental",
    break: "breakdown", breakdown: "breakdown", outro: "outro", buildup: "buildup", build: "buildup", drop: "drop", instrumental: "instrumental", prechorus: "buildup", "pre-chorus": "buildup" };
  function merge(st, ext) {
    if (!st || !ext || !st.barSec) return st;
    const o = JSON.parse(JSON.stringify(st));
    if (Array.isArray(ext.downbeats) && ext.downbeats.length > 4) {
      // the downbeat phase that most of the AI's downbeats agree with
      const beat = st.barSec / 4, votes = [0, 0, 0, 0];
      for (const t of ext.downbeats) votes[mod(Math.round((t - st.downbeat) / beat), 4)]++;
      const k = votes.indexOf(Math.max(...votes));
      if (k) { o.downbeat = r3(st.downbeat + k * beat - (k > 2 ? st.barSec : 0)); if (o.downbeat < 0) o.downbeat = r3(o.downbeat + st.barSec); }
    }
    const segs = (ext.segments || []).filter((s) => EXT_LABELS[String(s.label).toLowerCase()] && s.end > s.start);
    if (!segs.length) { o.source = "ai"; return o; }
    const toBar = (t) => Math.max(0, Math.round((t - o.downbeat) / o.barSec));
    let bs = segs.map((s) => ({ b0: toBar(s.start), b1: toBar(s.end), type: EXT_LABELS[String(s.label).toLowerCase()] })).filter((s) => s.b1 > s.b0);
    // close gaps, drop overlaps
    bs.sort((a, b) => a.b0 - b.b0);
    for (let i = 1; i < bs.length; i++) bs[i].b0 = bs[i - 1].b1;
    bs = bs.filter((s) => s.b1 > s.b0);
    const bars = st.bars;
    if (bars) {
      const B = { n: bars.level.length, level: bars.level, bass: bars.bass, high: bars.high, dens: bars.dens };
      for (let i = 0; i < bs.length; i++) {
        const s = describe(B, bs[i]), next = bs[i + 1] && describe(B, bs[i + 1]);
        if (next && isFull(next) && !isFull(s) && s.type !== "intro" && (s.rise > 0.9 || s.b1 - s.b0 <= 8)) s.type = "buildup";
      }
      for (let i = 1; i < bs.length; i++) {
        const s = bs[i], prev = bs[i - 1];
        if ((s.type === "chorus" || s.type === "instrumental") && isFull(s) && (prev.type === "buildup" || prev.type === "breakdown") && s.bass > 1.8 * Math.max(0.05, prev.bass)) s.type = "drop";
      }
    }
    o.sections = finish(o, bs);
    o.source = "ai";
    return o;
  }

  // The DJ moved the beat grid: keep the sections on the same bars.
  function regrid(st, bpm, downbeat) {
    if (!st || !bpm) return st;
    const o = Object.assign({}, st, { bpm, downbeat, barSec: 240 / bpm });
    const at = (b) => r3(downbeat + b * o.barSec);
    o.sections = (st.sections || []).map((s) => Object.assign({}, s, { start: at(s.bar), end: at(s.bar + s.bars) }));
    o.keys = (st.keys || []).map((k) => Object.assign({}, k, { start: at(k.bar), end: at(k.bar + k.bars) }));
    return o;
  }

  // ------------------------------------------------- phrase maths (runtime)
  // Bar number (from the first downbeat, 0-based, fractional) at time t.
  const barAt = (st, t) => (t - st.downbeat) / st.barSec;
  function sectionIndex(st, t) {
    const S = st?.sections || [];
    for (let i = S.length - 1; i >= 0; i--) if (t >= S[i].start - 1e-3) return i;
    return S.length ? -1 : -1;
  }
  // Everything the phrase meter and pre-triggering need at time t.
  function where(st, t) {
    if (!st || !st.barSec) return null;
    const b = barAt(st, t), bar = Math.floor(b + 1e-6), beat = Math.floor(mod(b, 1) * 4 + 1e-6);
    const pb = st.phraseBars || PHRASE_BARS;
    const inPhrase = mod(bar - (st.phraseBar || 0), pb);
    const phraseStartBar = bar - inPhrase;
    const i = sectionIndex(st, t), sec = st.sections[i] || null, next = st.sections[i + 1] || null;
    return {
      bar, beat, inPhrase, phraseBars: pb,
      phraseStart: st.downbeat + phraseStartBar * st.barSec,
      nextPhrase: st.downbeat + (phraseStartBar + pb) * st.barSec,
      section: sec, index: i, next,
      barsToNext: next ? Math.max(0, Math.round((next.start - t) / st.barSec * 4) / 4) : null,
      key: keyAt(st, t),
    };
  }
  // The next boundary after t: unit "beat" | "bar" | "phrase" | "section".
  function nextBoundary(st, t, unit) {
    if (!st || !st.barSec) return null;
    const eps = 1e-3;
    if (unit === "beat") { const q = st.barSec / 4; return st.downbeat + Math.ceil((t + eps - st.downbeat) / q) * q; }
    if (unit === "bar") return st.downbeat + Math.ceil((t + eps - st.downbeat) / st.barSec) * st.barSec;
    if (unit === "section") { const S = st.sections || []; for (const s of S) if (s.start > t + eps) return s.start; return null; }
    const pb = st.phraseBars || PHRASE_BARS, b = Math.ceil(barAt(st, t + eps));
    return st.downbeat + (b + mod(st.phraseBar - b, pb)) * st.barSec;
  }
  function keyAt(st, t) {
    const K = st?.keys || [];
    if (K.length < 2) return null;
    for (let i = K.length - 1; i >= 0; i--) if (t >= K[i].start - 1e-3) return K[i].key;
    return K[0].key;
  }

  // Up to eight cue points from the structure, in time order: the first
  // sound, then the moments DJs mix and jump to (first verse/chorus, builds,
  // drops, breakdowns, the outro), then any other section starts.
  function autoCues(st, max = 8) {
    const S = st?.sections || [];
    if (!S.length) return [];
    const rank = { drop: 0, chorus: 0, intro: 1, buildup: 2, breakdown: 2, outro: 2, verse: 3, bridge: 3, instrumental: 4 };
    const picks = [S[0]];
    const rest = S.slice(1).map((s, i) => ({ s, r: (rank[s.type] ?? 5) + (S.slice(0, i + 1).some((x) => x.type === s.type) ? 1.5 : 0) + i * 0.01 }));
    rest.sort((a, b) => a.r - b.r);
    for (const { s } of rest) { if (picks.length >= max) break; picks.push(s); }
    return picks.sort((a, b) => a.start - b.start).map((s) => ({ pos: Math.max(0, s.start), type: s.type, name: s.name, color: s.color }));
  }

  // A small summary for the AI and the library.
  function summary(st) {
    if (!st) return null;
    return {
      sections: (st.sections || []).map((s) => ({ name: s.name, type: s.type, bar: s.bar + 1, bars: s.bars, start_s: Math.round(s.start) })),
      key_changes: (st.keys || []).length > 1 ? st.keys.map((k) => ({ key: k.key, bar: k.bar + 1 })) : [],
      lufs: st.loudness ? st.loudness.lufs : null,
      phrase_bars: st.phraseBars,
      source: st.source,
    };
  }

  return { TYPES, PHRASE_BARS, VERSION, analyse, loudness, merge, regrid, where, nextBoundary, sectionIndex, keyAt, autoCues, summary, _internal: { frames, beatFeatures, downbeatPhase, barFeatures, segment, label, keyTimeline, kWeights } };
});
