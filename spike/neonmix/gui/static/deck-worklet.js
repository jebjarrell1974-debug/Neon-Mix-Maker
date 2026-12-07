// One deck's playhead, running on the audio thread.
//
// The transport (position, speed, loops, scratching, smooth jumps) runs per
// sample. Sound comes from one of two places:
//  - direct: the track read at the playhead with 4-point Hermite
//    interpolation, so speed changes the pitch like a turntable (and
//    scratching, spin-ups and brakes sound right);
//  - stretched: Signalsmith Stretch (MIT, WASM) re-synthesises the audio
//    around the playhead at the deck's speed with the pitch held (key lock)
//    or moved by whole semitones (key shift). It is fed straight from the
//    track around the playhead every block, reading ahead to cover its own
//    latency, so what you hear stays exactly where the playhead is.
// The two are crossfaded when switching, so key lock on/off and grabbing the
// platter never click. With stems loaded (vocals, drums, bass, melody, 16-bit)
// each is mixed at its own smoothed level before either path.
//
// Slip: while a scratch, loop, roll, held cue or censor is happening, a
// ghost playhead keeps running at the deck's speed; when it ends the deck
// crossfades back to the ghost, as if the track had played on underneath.
// Brake and spinback stop the deck like a turntable motor cut or a hand
// spinning the platter backwards.
"use strict";

const S16 = 1 / 32768;
const XFADE = 1 / 512; // direct <-> stretched crossfade step per sample

class DeckProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.L = null; this.R = null; this.len = 0;
    this.stems = null;       // [{L, R}] x4, Int16Array: vocals, drums, bass, melody
    this.gain = [1, 1, 1, 1]; // vocals, drums, bass, melody (target)
    this.g = [1, 1, 1, 1];    // smoothed
    this.pos = 0;            // in frames, fractional
    this.playing = false;
    this.tempo = 1;          // pitch fader x bend x sync
    this.rate = 0;           // what's actually applied (smoothed)
    this.scratching = false;
    this.scratchVel = 0;     // target speed while the platter is held
    this.scratchAt = 0;
    this.loop = null;        // {start, end} in frames
    this.reportEvery = 0;
    this.jump = null;        // {to, at, xfade}: pending smooth jump (at = frame to wait for, or -1 for now)
    this.old = -1;           // the head we're fading out of during a jump
    this.xi = 0; this.xn = 0;
    this.sl = 0; this.sr = 0; // last sample read
    this.keylock = false; this.keyShift = 0;
    this.mix = 0;            // 0 = direct, 1 = stretched (smoothed)
    this.dL = new Float32Array(128); this.dR = new Float32Array(128);
    this.st = null;          // the stretcher, once its WASM is up
    this.ghost = -1;         // slip: where the track would be, or -1
    this.reverse = false;    // censor: play backwards
    this.stop = null;        // {type: "brake" | "spin", t, n, v0}: a turntable stop in progress
    this.playAt = null;      // audio-clock time to start playing at (a scheduled start)
    this.stDirty = true; this.stFed = null; this.stSemis = null; // stretcher feed state (see stretchBlock)
    const factory = globalThis.NeonStretchModule;
    if (factory) factory().then((m) => this.initStretch(m)).catch(() => {});
    this.port.onmessage = (e) => this.onMsg(e.data);
  }

  initStretch(m) {
    m._main && m._main();
    m._presetDefault(2, sampleRate);
    const inLat = m._inputLatency(), outLat = m._outputLatency();
    const len = inLat + outLat;
    const ptr = m._setBuffers(2, len);
    this.st = { m, inLat, outLat, len, ptr };
    this.port.postMessage({ stretchReady: true, latency: (inLat + outLat) / sampleRate });
  }

  onMsg(m) {
    if (m.load || m.seek !== undefined || m.stems !== undefined || m.loop !== undefined || m.reverse !== undefined) this.stDirty = true;
    if (m.load) { this.L = m.load.L; this.R = m.load.R || m.load.L; this.len = this.L.length; this.pos = 0; this.loop = null; this.playing = false; this.stems = null; this.jump = null; this.old = -1; }
    if (m.unload) { this.L = this.R = null; this.len = 0; this.playing = false; this.stems = null; }
    if (m.stems !== undefined) this.stems = m.stems && m.stems.length === 4 ? m.stems : null;
    if (m.stemGain) this.gain = m.stemGain;
    if (m.play !== undefined) { this.playing = m.play; this.playAt = null; }
    if (m.playAt !== undefined) this.playAt = m.playAt; // start at this audio-clock time
    if (m.seek !== undefined) { this.pos = Math.max(0, Math.min(this.len - 1, m.seek)); this.jump = null; this.old = -1; }
    if (m.tempo !== undefined) this.tempo = m.tempo;
    if (m.scratch !== undefined) { this.scratching = m.scratch; this.scratchVel = 0; }
    if (m.scratchVel !== undefined) { this.scratchVel = m.scratchVel; this.scratchAt = currentTime; }
    if (m.loop !== undefined) this.loop = m.loop;
    if (m.jump !== undefined) this.jump = m.jump; // null cancels
    if (m.keylock !== undefined) this.keylock = !!m.keylock;
    if (m.keyShift !== undefined) this.keyShift = m.keyShift || 0;
    if (m.slipStart && this.ghost < 0) this.ghost = this.pos;
    if (m.slipEnd && this.ghost >= 0) {
      this.jump = { to: this.ghost, at: -1, xfade: Math.round(sampleRate * 0.025) };
      this.ghost = -1;
    }
    if (m.slipCancel) this.ghost = -1;
    if (m.reverse !== undefined) this.reverse = !!m.reverse;
    if (m.stop !== undefined) {
      if (!m.stop) this.stop = null;
      else if (this.playing) this.stop = { type: m.stop.type, t: 0, n: Math.max(1, m.stop.secs * sampleRate), v0: this.rate || this.tempo };
    }
  }

  process(_in, outputs) {
    const out = outputs[0];
    const oL = out[0], oR = out[1] || out[0];
    const n = oL.length;
    if (!this.L) { oL.fill(0); if (oR !== oL) oR.fill(0); return true; }
    if (this.playAt != null && currentTime + n / sampleRate > this.playAt) { this.playing = true; this.playAt = null; }
    let target;
    if (this.scratching) {
      // the finger stopped moving: ease to a stop
      if (currentTime - this.scratchAt > 0.03) this.scratchVel *= 0.6;
      target = this.scratchVel;
    } else {
      target = this.playing ? (this.reverse ? -this.tempo : this.tempo) : 0;
    }
    const stopping = !!this.stop;
    // Stretched sound only for steady forward play; scratches, brakes and
    // spin-ups stay on the direct path, where they sound like vinyl.
    const st = this.st;
    const wantStretch = !!st && (this.keylock || this.keyShift !== 0) && !this.scratching &&
      this.playing && this.rate > 0.25 && this.old < 0 && !stopping && !this.reverse;
    const stretchRate = this.rate, startPos = this.pos;

    // ---- transport + direct sound, per sample
    const len = this.len, g = this.g, G = this.gain, dL = this.dL, dR = this.dR;
    for (let i = 0; i < n; i++) {
      // a smooth jump: wait for its beat, then crossfade from the old spot to the new one
      const J = this.jump;
      if (J && this.rate > 0 && (J.at < 0 || this.pos >= J.at)) {
        const over = J.at < 0 ? 0 : this.pos - J.at;
        this.old = this.pos; this.xi = 0; this.xn = Math.max(1, J.xfade | 0);
        this.pos = Math.max(0, Math.min(len - 3, J.to + over));
        this.jump = null; this.stDirty = true;
        this.port.postMessage({ jumped: this.pos });
      }
      // a turntable stop: brake slows evenly to nothing; spinback flicks
      // backwards and winds down
      let k = this.scratching ? 0.02 : 0.004;
      const sp = this.stop;
      if (sp && !this.scratching) {
        const f = sp.t / sp.n;
        if (sp.type === "brake") target = sp.v0 * (1 - f);
        else { target = f < 0.04 ? -3.2 : -3.2 * Math.pow(1 - (f - 0.04) / 0.96, 2); k = f < 0.04 ? 0.01 : 0.004; }
        if (++sp.t >= sp.n) { this.stop = null; this.playing = false; target = 0; this.port.postMessage({ stopped: true }); }
      }
      if (this.ghost >= 0) { this.ghost += this.playing || this.stop ? this.tempo : 0; if (this.ghost > len - 3) this.ghost = len - 3; }
      // short ramp so starts/stops/scratches don't click
      this.rate += (target - this.rate) * k;
      if (Math.abs(this.rate) < 1e-5 && target === 0) { this.rate = 0; dL[i] = 0; dR[i] = 0; continue; }
      if (this.stems) for (let k = 0; k < 4; k++) g[k] += (G[k] - g[k]) * 0.002;
      this.read(this.pos);
      if (this.old >= 0) {
        // equal-power crossfade, old head out, new head in
        const nl = this.sl, nr = this.sr, t = this.xi / this.xn;
        const gi = Math.sin(t * Math.PI / 2), go = Math.cos(t * Math.PI / 2);
        this.read(this.old);
        dL[i] = nl * gi + this.sl * go; dR[i] = nr * gi + this.sr * go;
        this.old += this.rate;
        if (++this.xi >= this.xn || this.old >= len - 2 || this.old < 0) this.old = -1;
      } else { dL[i] = this.sl; dR[i] = this.sr; }
      this.pos += this.rate;
      if (this.loop && this.rate > 0 && this.pos >= this.loop.end) { this.pos = this.loop.start + (this.pos - this.loop.end); this.stDirty = true; }
      if (this.pos < 0) this.pos = 0;
      if (this.pos >= len - 2) { this.pos = len - 2; if (!this.scratching) { this.playing = false; } }
    }

    // ---- stretched sound for this block, then the crossfade between the two
    const stretching = (wantStretch || this.mix > 0) && st;
    if (stretching) this.stretchBlock(startPos, stretchRate > 0.25 ? stretchRate : 1, n);
    else this.stDirty = true; // next time it starts, start from a clean window
    for (let i = 0; i < n; i++) {
      if (wantStretch) { if (this.mix < 1) this.mix = Math.min(1, this.mix + XFADE); }
      else if (this.mix > 0) this.mix = Math.max(0, this.mix - XFADE);
      if (this.mix <= 0) { oL[i] = dL[i]; oR[i] = dR[i]; continue; }
      const a = Math.sin(this.mix * Math.PI / 2), b = Math.cos(this.mix * Math.PI / 2);
      oL[i] = this.sOutL[i] * a + dL[i] * b; oR[i] = this.sOutR[i] * a + dR[i] * b;
    }

    if (++this.reportEvery >= 4) { // about every 10 ms
      this.reportEvery = 0;
      this.port.postMessage({ pos: this.pos, playing: this.playing, rate: this.rate, t: currentTime + n / sampleRate, ghost: this.ghost });
    }
    return true;
  }
}

// One block of stretched audio. The stretcher is fed only the new input since
// the last block (about 128 x speed frames), which is how it is meant to run.
// It is re-seeked (its whole window refilled from the track around the
// playhead) only when the playhead jumps: a seek, a smooth jump, a loop wrap,
// a new track or stems, or when stretching starts. Re-seeking every block, as
// before, cost about 10x the CPU. The array views on the WASM memory are made
// once and only remade if that memory grows.
DeckProcessor.prototype.stretchBlock = function (pos, rate, n) {
  const { m, inLat, outLat, len: W, ptr } = this.st;
  const semis = this.keyShift + (this.keylock ? 0 : 12 * Math.log2(rate));
  if (semis !== this.stSemis) { m._setTransposeSemitones(semis, 8000 / sampleRate); this.stSemis = semis; }
  const mem = (m.exports ? m.exports.memory.buffer : m.HEAP8.buffer);
  if (mem !== this.stMem || !this.sOutL || this.sOutL.length !== n) {
    this.stMem = mem;
    this.stInL = new Float32Array(mem, ptr, W); this.stInR = new Float32Array(mem, ptr + W * 4, W);
    this.stOutL = new Float32Array(mem, ptr + W * 8, n); this.stOutR = new Float32Array(mem, ptr + W * 12, n);
    this.sOutL = new Float32Array(n); this.sOutR = new Float32Array(n);
  }
  const inL = this.stInL, inR = this.stInR;
  // the input frame that should come out of the stretcher at the end of this block
  const want = Math.round(pos + outLat * rate + inLat);
  const feed = want - this.stFed;
  const loop = this.loop;
  if (this.stDirty || this.stFed == null || feed < 0 || feed > W || feed > n * 9) {
    // (re)seek: fill the whole window ending at `want`
    const first = want - W;
    for (let j = 0; j < W; j++) {
      let f = first + j;
      if (loop && f >= loop.end && pos < loop.end) f = loop.start + ((f - loop.end) % (loop.end - loop.start));
      this.readInt(f);
      inL[j] = this.sl; inR[j] = this.sr;
    }
    m._seek(W, rate);
    m._process(0, n);
    this.stDirty = false;
  } else {
    // steady play: just the new frames
    const from = this.stFed;
    for (let j = 0; j < feed; j++) {
      let f = from + j;
      if (loop && f >= loop.end && pos < loop.end) f = loop.start + ((f - loop.end) % (loop.end - loop.start));
      this.readInt(f);
      inL[j] = this.sl; inR[j] = this.sr;
    }
    m._process(feed, n);
  }
  this.stFed = want;
  this.sOutL.set(this.stOutL);
  this.sOutR.set(this.stOutR);
};

// The track (or the stems at their levels) at a whole frame.
DeckProcessor.prototype.readInt = function (i) {
  if (i < 0 || i >= this.len) { this.sl = 0; this.sr = 0; return; }
  const st = this.stems;
  if (!st) { this.sl = this.L[i]; this.sr = this.R[i]; return; }
  let l = 0, r = 0;
  const g = this.g;
  for (let k = 0; k < 4; k++) {
    const a = st[k].L;
    if (i >= a.length) continue;
    l += a[i] * g[k]; r += st[k].R[i] * g[k];
  }
  this.sl = l * S16; this.sr = r * S16;
};

// The track at a fractional position: 4-point, 3rd-order Hermite.
function hermite(x0, x1, x2, x3, t) {
  const c1 = 0.5 * (x2 - x0), c2 = x0 - 2.5 * x1 + 2 * x2 - 0.5 * x3, c3 = 0.5 * (x3 - x0) + 1.5 * (x1 - x2);
  return ((c3 * t + c2) * t + c1) * t + x1;
}
DeckProcessor.prototype.read = function (p) {
  const i1 = Math.floor(p), t = p - i1, len = this.len;
  if (i1 < 1 || i1 >= len - 2) { this.sl = 0; this.sr = 0; return; }
  const st = this.stems;
  if (!st) {
    const L = this.L, R = this.R;
    this.sl = hermite(L[i1 - 1], L[i1], L[i1 + 1], L[i1 + 2], t);
    this.sr = hermite(R[i1 - 1], R[i1], R[i1 + 1], R[i1 + 2], t);
    return;
  }
  let l = 0, r = 0;
  const g = this.g;
  for (let k = 0; k < 4; k++) {
    const a = st[k].L, b = st[k].R;
    if (i1 + 2 >= a.length) continue;
    l += hermite(a[i1 - 1], a[i1], a[i1 + 1], a[i1 + 2], t) * g[k];
    r += hermite(b[i1 - 1], b[i1], b[i1 + 1], b[i1 + 2], t) * g[k];
  }
  this.sl = l * S16; this.sr = r * S16;
};

registerProcessor("neon-deck", DeckProcessor);
