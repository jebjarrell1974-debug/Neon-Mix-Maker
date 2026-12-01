// Track analysis for NEON MIX MAKER: waveform peaks, BPM, beat offset, key,
// and the stems' 16-bit conversion and waveforms. Pure functions, so they run
// in a Web Worker (analysis-worker.js) and never hold up the page: on the main
// thread a 4-minute track's analysis took about 370 ms, long enough to freeze
// jog wheels, faders and a running transition.
//
// On the page this file also provides the worker client:
//   neonAnalyseTrack(L, R, sr, known)  -> {an, L, R}   (L/R handed back)
//   neonPrepareStems(chans, sr, mix)   -> {stems, peaks}
//   neonAnalyseBuffer(audioBuffer)     -> an
//   neonAnalyseForLibrary(audioBuffer) -> rec           (batch ANALYSE: what the library keeps)
//   neonAnalyseStructure(L, R, sr, bpm, offset, keepDownbeat) -> st
//     sections, phrases, downbeat, key over time, loudness (structure.js)
"use strict";

// Per-stem waveform: peak level of each stem in the same bins as the mix
// waveform, all on one scale so a quiet stem looks quiet. stemPeakRaw does
// one stem; normalizeStemPeaks puts the four on one scale.
function stemPeakRaw(b, mix) {
  const sr = b.sampleRate, hop = Math.max(1, Math.round(sr / mix.pps)), bins = mix.bins ?? mix.amp.length;
  const a = b.getChannelData(0), c = b.numberOfChannels > 1 ? b.getChannelData(1) : a;
  const pk = new Float32Array(bins);
  const n = Math.min(a.length, bins * hop);
  for (let j = 0, i = 0; j < bins && i < n; j++) {
    let m = 0;
    const end = Math.min(n, i + hop);
    for (; i < end; i += 2) { const x = Math.abs(a[i] + c[i]); if (x > m) m = x; }
    i = end;
    pk[j] = m * 0.5;
  }
  return pk;
}
function normalizeStemPeaks(out) {
  let mx = 0;
  for (const pk of out) for (let j = 0; j < pk.length; j++) if (pk[j] > mx) mx = pk[j];
  const norm = mx > 0 ? 1 / mx : 1;
  for (const pk of out) for (let j = 0; j < pk.length; j++) pk[j] = Math.pow(pk[j] * norm, 0.8);
  return out;
}
function stemPeaks(bufs, mix) {
  if (!mix || !bufs.length) return null;
  return normalizeStemPeaks(bufs.map((b) => stemPeakRaw(b, mix)));
}

// ---------------------------------------------------------------- analysis
// Waveform peaks (amplitude plus a bass/treble split for colour) at 150 per
// second, BPM from an onset envelope + comb search, and the first-beat offset.
function analyse(buf, known) {
  const sr = buf.sampleRate, n = buf.length;
  const a = buf.getChannelData(0), b = buf.numberOfChannels > 1 ? buf.getChannelData(1) : a;
  const PPS = 150, hop = Math.max(1, Math.round(sr / PPS)), bins = Math.ceil(n / hop);
  const amp = new Float32Array(bins), low = new Float32Array(bins), high = new Float32Array(bins);
  const ONSET_HOP = 256, on = new Float32Array(Math.ceil(n / ONSET_HOP));
  let lp = 0, lpE = 0, prevE = 0, e = 0, cnt = 0, lpk = 0, hpk = 0, pk = 0;
  const alpha = 1 - Math.exp(-2 * Math.PI * 180 / sr);
  for (let i = 0; i < n; i++) {
    const x = (a[i] + b[i]) * 0.5;
    lp += alpha * (x - lp);
    const hi = x - lp;
    const ax = Math.abs(x);
    if (ax > pk) pk = ax;
    if (Math.abs(lp) > lpk) lpk = Math.abs(lp);
    if (Math.abs(hi) > hpk) hpk = Math.abs(hi);
    e += x * x + 3 * lp * lp; cnt++;
    if ((i + 1) % hop === 0 || i === n - 1) { const j = Math.floor(i / hop); amp[j] = pk; low[j] = lpk; high[j] = hpk; pk = lpk = hpk = 0; }
    if (cnt === ONSET_HOP) {
      const le = Math.log(1e-9 + e / cnt);
      on[Math.floor(i / ONSET_HOP)] = Math.max(0, le - prevE);
      prevE = le; e = 0; cnt = 0;
    }
  }
  let mx = 0; for (const v of amp) mx = Math.max(mx, v);
  const norm = mx > 0 ? 1 / mx : 1;
  for (let i = 0; i < bins; i++) { amp[i] *= norm; low[i] *= norm; high[i] *= norm; }
  const peaks = { amp, low, high, pps: sr / hop };
  const key = known?.key || detectKey(buf);
  if (known && known.bpm) return { bpm: known.bpm, offset: known.offset || 0, peaks, key };

  const fps = sr / ONSET_HOP;
  // smooth the onset curve a little
  const o = new Float32Array(on.length);
  for (let i = 1; i < on.length - 1; i++) o[i] = (on[i - 1] + 2 * on[i] + on[i + 1]) / 4;
  // coarse: autocorrelation over 70..180 BPM
  let best = 0, bestLag = 0;
  const lo = Math.floor(fps * 60 / 180), hiLag = Math.ceil(fps * 60 / 70);
  for (let lag = lo; lag <= hiLag; lag++) {
    let s = 0; for (let i = lag; i < o.length; i++) s += o[i] * o[i - lag];
    const bpm = fps * 60 / lag;
    s *= Math.exp(-0.5 * Math.pow(Math.log2(bpm / 122) / 0.9, 2)); // prefer the usual dance range
    if (s > best) { best = s; bestLag = lag; }
  }
  if (!bestLag) return { bpm: 0, offset: 0, peaks, key };
  let coarse = fps * 60 / bestLag;
  // fine: comb search around the coarse value, 0.05 BPM steps
  let fineBest = -1, fineBpm = coarse, fineOff = 0;
  for (let bpm = coarse - 3; bpm <= coarse + 3; bpm += 0.05) {
    const p = fps * 60 / bpm;
    for (let ph = 0; ph < p; ph += 1) {
      let s = 0; for (let t = ph; t < o.length; t += p) s += o[Math.round(t)] || 0;
      if (s > fineBest) { fineBest = s; fineBpm = bpm; fineOff = ph; }
    }
  }
  let bpm = Math.round(fineBpm * 10) / 10;
  if (Math.abs(bpm - Math.round(bpm)) < 0.15) bpm = Math.round(bpm);
  return { bpm, offset: fineOff / fps, peaks, key };
}

// Musical key: a chromagram (FFT bins folded onto the 12 pitch classes) matched
// against the Krumhansl-Kessler major/minor profiles. Returned in Camelot
// notation ("8A" = A minor), which is what DJs mix by.
const CAMELOT_MAJOR = ["8B", "3B", "10B", "5B", "12B", "7B", "2B", "9B", "4B", "11B", "6B", "1B"]; // C, C#, D ...
const CAMELOT_MINOR = ["5A", "12A", "7A", "2A", "9A", "4A", "11A", "6A", "1A", "8A", "3A", "10A"];
const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

function detectKey(buf) {
  const sr0 = buf.sampleRate, f = Math.max(1, Math.round(sr0 / 11025)), sr = sr0 / f;
  const a = buf.getChannelData(0), b = buf.numberOfChannels > 1 ? buf.getChannelData(1) : a;
  const n = Math.floor(buf.length / f), x = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < f; k++) s += a[i * f + k] + b[i * f + k]; x[i] = s / (2 * f); }
  const N = 8192, chroma = new Float64Array(12), win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const binPc = new Int8Array(N / 2).fill(-1), binW = new Float32Array(N / 2);
  for (let k = 1; k < N / 2; k++) {
    const hz = k * sr / N;
    if (hz < 60 || hz > 2000) continue;
    const midi = 69 + 12 * Math.log2(hz / 440), near = Math.round(midi);
    if (Math.abs(midi - near) > 0.35) continue; // only bins close to a semitone
    binPc[k] = ((near % 12) + 12) % 12; binW[k] = 1 - Math.abs(midi - near) / 0.35;
  }
  const re = new Float32Array(N), im = new Float32Array(N);
  const step = Math.max(N, Math.floor((n - N) / 400)); // at most ~400 frames
  for (let s = 0; s + N <= n; s += step) {
    for (let i = 0; i < N; i++) { re[i] = x[s + i] * win[i]; im[i] = 0; }
    fft(re, im);
    const frame = new Float64Array(12); let tot = 0;
    for (let k = 1; k < N / 2; k++) if (binPc[k] >= 0) { const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * binW[k]; frame[binPc[k]] += m; tot += m; }
    if (tot > 0) for (let p = 0; p < 12; p++) chroma[p] += frame[p] / tot; // each frame counts equally
  }
  const corr = (prof, root) => {
    let mx = 0, mp = 0; for (let i = 0; i < 12; i++) { mx += chroma[i]; mp += prof[i]; } mx /= 12; mp /= 12;
    let num = 0, dx = 0, dp = 0;
    for (let i = 0; i < 12; i++) { const u = chroma[(i + root) % 12] - mx, v = prof[i] - mp; num += u * v; dx += u * u; dp += v * v; }
    return dx && dp ? num / Math.sqrt(dx * dp) : 0;
  };
  let best = -2, key = "";
  for (let r = 0; r < 12; r++) {
    const M = corr(KK_MAJOR, r), m = corr(KK_MINOR, r);
    if (M > best) { best = M; key = CAMELOT_MAJOR[r]; }
    if (m > best) { best = m; key = CAMELOT_MINOR[r]; }
  }
  return best > 0.2 ? key : "";
}


// 16-bit copy of a channel (stems are kept at 16-bit: half the memory)
function toI16(f) {
  const o = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) { const x = f[i] * 32767; o[i] = x > 32767 ? 32767 : x < -32768 ? -32768 : x; }
  return o;
}

// An AudioBuffer-shaped view of plain channel arrays.
function bufferOf(L, R, sr) {
  return { sampleRate: sr, length: L.length, duration: L.length / sr, numberOfChannels: R && R !== L ? 2 : 1, getChannelData: (c) => (c && R ? R : L) };
}

// What the library keeps about a track once it's analysed (tracks.json):
// the grid and key, loudness, a 1-10 energy rating, the number of sections,
// and a tiny waveform for the library row (WAVE_BINS digits, 0-9).
const LIBRARY_V = 1, WAVE_BINS = 64;
function waveDigits(amp, bins = WAVE_BINS) {
  if (!amp || !amp.length) return "";
  const out = new Array(bins).fill(0), per = amp.length / bins;
  let mx = 0;
  for (let j = 0; j < bins; j++) {
    let m = 0, c = 0;
    for (let i = Math.floor(j * per), e = Math.max(i + 1, Math.floor((j + 1) * per)); i < e && i < amp.length; i++, c++) m += amp[i];
    out[j] = c ? m / c : 0;
  }
  mx = out.slice().sort((a, b) => a - b)[Math.floor(bins * 0.9)]; // a lone spike doesn't flatten the rest
  // the average level per bin, squared so quiet parts read as quiet
  return out.map((m) => String(Math.min(9, Math.round(mx > 0 ? Math.pow(m / mx, 2) * 9 : 0)))).join("");
}
// Energy 1-10: how loud, busy and driving the track is overall. Loudness
// (LUFS), how busy the busier half of its bars is, and tempo, blended. It's
// NEON's own estimate, for sorting and filtering, not a standard.
function energyRating(st, bpm) {
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const lufs = st && st.loudness && Number.isFinite(st.loudness.lufs) ? st.loudness.lufs : null;
  const dens = st && st.bars && st.bars.dens && st.bars.dens.length ? st.bars.dens.slice().sort((a, b) => b - a) : null;
  const busy = dens ? dens.slice(0, Math.max(1, Math.ceil(dens.length / 2))).reduce((a, b) => a + b, 0) / Math.ceil(dens.length / 2) : 0.5;
  const loud = lufs == null ? 0.5 : clamp01((lufs + 20) / 14);
  const fast = bpm ? clamp01((bpm - 80) / 60) : 0.5;
  return Math.max(1, Math.min(10, Math.round(1 + 9 * (0.45 * loud + 0.35 * clamp01(busy) + 0.2 * fast))));
}
function libraryRecord(an, st, duration) {
  const rec = { an_v: LIBRARY_V, bpm: an.bpm, key: an.key, length_s: Math.round(duration), wave: waveDigits(an.peaks && an.peaks.amp) };
  if (st) {
    rec.offset = st.downbeat; rec.grid_v = 2;
    rec.sections = st.sections.length;
    rec.energy = energyRating(st, an.bpm);
    if (st.loudness && Number.isFinite(st.loudness.lufs)) rec.lufs = st.loudness.lufs;
    if (st.keys && st.keys.length > 1) rec.key_changes = st.keys.length - 1;
  } else rec.offset = an.offset;
  return rec;
}

// structure.js: loaded before this file on the page and in the worker
const Structure = typeof NeonStructure !== "undefined" ? NeonStructure
  : typeof self !== "undefined" && self.NeonStructure ? self.NeonStructure
  : typeof require === "function" ? require("./structure.js") : null;

const NeonAnalysis = { analyse, detectKey, stemPeaks, stemPeakRaw, normalizeStemPeaks, toI16, bufferOf, runInline, libraryRecord, waveDigits, energyRating, LIBRARY_V };
if (typeof self !== "undefined") self.NeonAnalysis = NeonAnalysis;
if (typeof module === "object" && module.exports) module.exports = NeonAnalysis;

// ---------------------------------------------------------- page side
if (typeof window !== "undefined" && typeof document !== "undefined") {
  let worker = null, nextId = 1;
  const waiting = new Map();
  const getWorker = () => {
    if (worker !== null) return worker;
    try {
      worker = new Worker("/static/analysis-worker.js");
      worker.onmessage = (e) => { const w = waiting.get(e.data.id); if (w) { waiting.delete(e.data.id); e.data.error ? w.reject(new Error(e.data.error)) : w.resolve(e.data); } };
      worker.onerror = () => { for (const w of waiting.values()) w.reject(new Error("analysis worker failed")); waiting.clear(); worker = false; };
    } catch (e) { worker = false; }
    return worker;
  };
  const call = (msg, transfer) => {
    const w = getWorker();
    if (!w) return Promise.resolve(runInline(msg)); // no workers: do it here (slower, but works)
    const id = nextId++;
    return new Promise((resolve, reject) => { waiting.set(id, { resolve, reject }); w.postMessage(Object.assign({ id }, msg), transfer); });
  };
  const uniq = (xs) => [...new Set(xs.filter(Boolean))];
  window.neonAnalyseTrack = (L, R, sr, known) => call({ op: "track", L, R, sr, known }, uniq([L.buffer, R && R.buffer]));
  // one stem at a time, so only one decoded stem is ever held as 32-bit
  window.neonPrepareStem = (L, R, sr, mix) => call({ op: "stem", L, R, sr, mix }, uniq([L.buffer, R && R.buffer]));
  window.neonNormalizeStemPeaks = normalizeStemPeaks;
  window.neonAnalyseBuffer = async (buf) => {
    const L = new Float32Array(buf.getChannelData(0)), R = buf.numberOfChannels > 1 ? new Float32Array(buf.getChannelData(1)) : null;
    return (await window.neonAnalyseTrack(L, R, buf.sampleRate, null)).an;
  };
  // one call per track after it loads; the deck plays meanwhile
  window.neonAnalyseStructure = (L, R, sr, bpm, offset, keepDownbeat) =>
    call({ op: "structure", L, R, sr, bpm, offset, keepDownbeat }, uniq([L.buffer, R && R.buffer])).then((r) => r.st);
  // one track for the library: BPM, key, grid, loudness, energy, sections, mini waveform
  window.neonAnalyseForLibrary = async (buf) => {
    const L = new Float32Array(buf.getChannelData(0)), R = buf.numberOfChannels > 1 ? new Float32Array(buf.getChannelData(1)) : null;
    return (await call({ op: "library", L, R, sr: buf.sampleRate }, uniq([L.buffer, R && R.buffer]))).rec;
  };
  window.neonLibraryRecord = libraryRecord;
  window.neonAnalyse = analyse;
  window.neonDetectKey = detectKey;
}

// What the worker does; also the fallback when there are no workers.
function runInline(m) {
  if (m.op === "track") {
    const R = m.R || m.L;
    return { an: analyse(bufferOf(m.L, R, m.sr), m.known), L: m.L, R: m.R };
  }
  if (m.op === "stem") {
    const R = m.R || m.L;
    const peak = m.mix ? stemPeakRaw(bufferOf(m.L, R, m.sr), m.mix) : null;
    const L16 = toI16(m.L);
    return { stem: { L: L16, R: R !== m.L ? toI16(R) : L16 }, peak };
  }
  if (m.op === "structure") {
    if (!Structure) throw new Error("structure analysis isn't loaded");
    return { st: Structure.analyse(m.L, m.R && m.R !== m.L ? m.R : null, m.sr, m.bpm, m.offset, { keepDownbeat: !!m.keepDownbeat }) };
  }
  if (m.op === "library") {
    // batch ANALYSE: everything the library shows, in one pass (no audio handed back)
    const R = m.R || m.L, b = bufferOf(m.L, R, m.sr);
    const an = analyse(b, null);
    let st = null;
    if (Structure && an.bpm) { try { st = Structure.analyse(m.L, m.R && m.R !== m.L ? m.R : null, m.sr, an.bpm, an.offset, {}); } catch (e) { st = null; } }
    return { rec: libraryRecord(an, st, b.duration) };
  }
  throw new Error(`unknown analysis op ${m.op}`);
}
if (typeof self !== "undefined") self.neonRunAnalysis = runInline;
