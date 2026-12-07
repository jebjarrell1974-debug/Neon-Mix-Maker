// One FX unit, running on the audio thread, locked to the beat.
//
// Types (the reverb is a native convolver beside this, so it isn't here):
//  ECHO    beat-timed delay, lows and highs rolled off in the repeats so they
//          sit behind the mix; output is the repeats only, and they ring on
//          after the deck is taken out (the tail).
//  FLANGER short swept delay, one sweep every 8 beats; AMT = feedback.
//  PHASER  six all-pass stages swept every 4 beats; AMT = resonance.
//  GATE    chops the sound on the beat grid; AMT = 1, 1/2, 1/4, 1/8 beat.
//  CRUSH   bit depth and sample-rate reduction; AMT = how much.
// For everything but ECHO the output is the whole processed sound; the deck's
// dry signal is turned down by the same amount in the mixer.
"use strict";

const ECHO_BEATS = [1 / 8, 1 / 4, 3 / 8, 1 / 2, 3 / 4, 1, 2];
const GATE_BEATS = [1, 1 / 2, 1 / 4, 1 / 8];
const TYPES = ["echo", "reverb", "flanger", "phaser", "gate", "crush"];

class FxProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.type = "echo"; this.next = null; this.fade = 1;
    this.amt = 0.5; this.bpm = 120; this.beatAt = 0;
    const N = Math.ceil(sampleRate * 4.2);
    this.eL = new Float32Array(N); this.eR = new Float32Array(N); this.eN = N; this.ew = 0;
    this.eD = sampleRate * 0.375; // smoothed echo time in frames
    this.eClear = N;              // < N while the echo memory is being emptied
    this.hpL = 0; this.hpR = 0; this.lpL = 0; this.lpR = 0;
    const F = Math.ceil(sampleRate * 0.02);
    this.fL = new Float32Array(F); this.fR = new Float32Array(F); this.fN = F; this.fw = 0;
    this.apL = new Float32Array(6); this.apR = new Float32Array(6); this.pfL = 0; this.pfR = 0;
    this.env = 0; this.hold = 0; this.hL = 0; this.hR = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type !== undefined) { const t = TYPES[m.type] || "echo"; if (t !== this.type) this.next = t; }
      if (m.amt !== undefined) this.amt = m.amt;
      if (m.bpm) this.bpm = m.bpm;
      if (m.beatAt !== undefined) this.beatAt = m.beatAt;
    };
  }

  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    const oL = out[0], oR = out[1] || out[0], n = oL.length;
    const iL = inp && inp[0] ? inp[0] : null, iR = inp && inp[1] ? inp[1] : iL;
    const sr = sampleRate, bps = this.bpm / 60, amt = this.amt;
    const t0 = currentTime - this.beatAt;
    // switching to echo empties its 4.2 s memory a slice per block (all at
    // once was a CPU spike on the audio thread); it stays silent till done
    if (this.eClear < this.eN) {
      const end = Math.min(this.eN, this.eClear + 16384);
      this.eL.fill(0, this.eClear, end); this.eR.fill(0, this.eClear, end);
      this.eClear = end;
    }
    for (let i = 0; i < n; i++) {
      // switching type: fade out, swap, fade in (no clicks)
      if (this.next) {
        this.fade -= 1 / 256;
        if (this.fade <= 0) { this.type = this.next; this.next = null; this.fade = 0; if (this.type === "echo") this.eClear = 0; }
      }
      else if (this.fade < 1 && this.eClear >= this.eN) this.fade = Math.min(1, this.fade + 1 / 256);
      const xl = iL ? iL[i] : 0, xr = iR ? iR[i] : 0;
      const phase = (t0 + i / sr) * bps; // in beats
      let yl = 0, yr = 0;
      switch (this.type) {
        case "echo": {
          const beats = ECHO_BEATS[Math.min(ECHO_BEATS.length - 1, Math.floor(amt * ECHO_BEATS.length))];
          const D = Math.min(this.eN - 4, beats * sr / bps);
          this.eD += (D - this.eD) * 0.0004;
          let rp = this.ew - this.eD; if (rp < 0) rp += this.eN;
          const i0 = Math.floor(rp), f = rp - i0, i1 = (i0 + 1) % this.eN;
          yl = this.eL[i0] + (this.eL[i1] - this.eL[i0]) * f;
          yr = this.eR[i0] + (this.eR[i1] - this.eR[i0]) * f;
          // repeats lose lows (no mud) and highs (like tape)
          this.lpL += (yl - this.lpL) * 0.5; this.lpR += (yr - this.lpR) * 0.5;
          this.hpL += (this.lpL - this.hpL) * 0.012; this.hpR += (this.lpR - this.hpR) * 0.012;
          const fb = 0.55;
          this.eL[this.ew] = xl + (this.lpL - this.hpL) * fb;
          this.eR[this.ew] = xr + (this.lpR - this.hpR) * fb;
          this.ew = (this.ew + 1) % this.eN;
          break;
        }
        case "flanger": {
          const lfo = 0.5 - 0.5 * Math.cos(2 * Math.PI * phase / 8);
          const d = sr * (0.0004 + 0.0045 * lfo), fb = 0.2 + amt * 0.7;
          let rp = this.fw - d; if (rp < 0) rp += this.fN;
          const i0 = Math.floor(rp), f = rp - i0, i1 = (i0 + 1) % this.fN;
          const dl = this.fL[i0] + (this.fL[i1] - this.fL[i0]) * f, dr = this.fR[i0] + (this.fR[i1] - this.fR[i0]) * f;
          this.fL[this.fw] = xl + dl * fb; this.fR[this.fw] = xr + dr * fb;
          this.fw = (this.fw + 1) % this.fN;
          yl = (xl + dl) * 0.6; yr = (xr + dr) * 0.6;
          break;
        }
        case "phaser": {
          const lfo = 0.5 - 0.5 * Math.cos(2 * Math.PI * phase / 4);
          const fc = 250 * Math.pow(14, lfo), tn = Math.tan(Math.PI * fc / sr), a = (tn - 1) / (tn + 1);
          const fb = amt * 0.75;
          let l = xl + this.pfL * fb, r = xr + this.pfR * fb;
          for (let s = 0; s < 6; s++) {
            // first-order all-pass, direct form: y = a*x + z; z = x - a*y
            const yl1 = a * l + this.apL[s]; this.apL[s] = l - a * yl1; l = yl1;
            const yr1 = a * r + this.apR[s]; this.apR[s] = r - a * yr1; r = yr1;
          }
          this.pfL = l; this.pfR = r;
          yl = (xl + l) * 0.6; yr = (xr + r) * 0.6;
          break;
        }
        case "gate": {
          const step = GATE_BEATS[Math.min(3, Math.floor(amt * 4))];
          const p = ((phase / step) % 1 + 1) % 1;
          const open = p < 0.5 ? 1 : 0;
          this.env += (open - this.env) * (open ? 0.02 : 0.006);
          yl = xl * this.env; yr = xr * this.env;
          break;
        }
        case "crush": {
          const holdN = 1 + Math.floor(amt * amt * 24);
          if (++this.hold >= holdN) { this.hold = 0; this.hL = xl; this.hR = xr; }
          const q = Math.pow(2, 15 - amt * 11);
          yl = Math.round(this.hL * q) / q; yr = Math.round(this.hR * q) / q;
          break;
        }
        default: yl = 0; yr = 0;
      }
      oL[i] = yl * this.fade; if (oR !== oL) oR[i] = yr * this.fade;
    }
    return true;
  }
}

registerProcessor("neon-fx", FxProcessor);

// The mix recorder: master output as 16-bit interleaved stereo, handed to the
// page about twice a second to stream to the server.
class RecProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false; this.buf = new Int16Array(Math.round(sampleRate / 2) * 2); this.n = 0;
    this.port.onmessage = (e) => { if (e.data.rec !== undefined) { if (!e.data.rec) { this.flush(); this.port.postMessage({ done: true }); } this.on = !!e.data.rec; this.n = 0; } };
  }
  flush() {
    if (!this.n) return;
    const pcm = this.buf.slice(0, this.n);
    this.port.postMessage({ pcm }, [pcm.buffer]);
    this.n = 0;
  }
  process(inputs) {
    if (!this.on) return true;
    const inp = inputs[0], L = inp && inp[0], R = inp && (inp[1] || inp[0]);
    const len = L ? L.length : 128;
    for (let i = 0; i < len; i++) {
      const l = L ? Math.max(-1, Math.min(1, L[i])) : 0, r = R ? Math.max(-1, Math.min(1, R[i])) : 0;
      this.buf[this.n++] = l < 0 ? l * 32768 : l * 32767;
      this.buf[this.n++] = r < 0 ? r * 32768 : r * 32767;
      if (this.n >= this.buf.length) this.flush();
    }
    return true;
  }
}
registerProcessor("neon-rec", RecProcessor);

// The master limiter: look-ahead brickwall at -1 dBFS. The sound is delayed
// 1.5 ms; the gain needed for anything in that window is known before it
// arrives, so the gain is already down when a peak gets there, then it
// recovers over about 120 ms. A last hard clamp guarantees nothing goes over,
// so the speakers and the mix recording never clip. Every ~100 ms it reports
// how much it is turning down (dB) for the meter's limit light.
class LimiterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ceil = Math.pow(10, -1 / 20);
    this.L = Math.max(8, Math.round(sampleRate * 0.0015));
    this.dL = new Float32Array(this.L); this.dR = new Float32Array(this.L); this.need = new Float64Array(this.L).fill(1); // 64-bit: compared exactly with this.cur
    this.w = 0; this.g = 1;
    this.att = 1 - Math.exp(-1 / (this.L / 3));
    this.rel = 1 - Math.exp(-1 / (sampleRate * 0.12));
    this.minGr = 1; this.n = 0; this.cur = 1;
  }
  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    const oL = out[0], oR = out[1] || out[0], n = oL.length;
    const iL = inp && inp[0] ? inp[0] : null, iR = inp && inp[1] ? inp[1] : iL;
    const L = this.L, ceil = this.ceil, need = this.need, dL = this.dL, dR = this.dR;
    for (let i = 0; i < n; i++) {
      let xl = iL ? iL[i] : 0, xr = iR ? iR[i] : 0;
      if (!(xl === xl)) xl = 0; if (!(xr === xr)) xr = 0; // a NaN never reaches the speakers
      const pk = Math.max(Math.abs(xl), Math.abs(xr));
      // the lowest gain anything in the look-ahead window needs (rescanned
      // only when the value leaving the window was the lowest)
      const was = need[this.w], now = pk > ceil ? ceil / pk : 1;
      need[this.w] = now;
      if (now <= this.cur) this.cur = now;
      else if (was <= this.cur) { let m = 1; for (let k = 0; k < L; k++) if (need[k] < m) m = need[k]; this.cur = m; }
      const target = this.cur;
      this.g += (target - this.g) * (target < this.g ? this.att : this.rel);
      const g = Math.min(this.g, 1);
      // the delayed sound (oldest in the ring) goes out
      const yl = dL[this.w] * g, yr = dR[this.w] * g;
      dL[this.w] = xl; dR[this.w] = xr;
      this.w = (this.w + 1) % L;
      oL[i] = yl > ceil ? ceil : yl < -ceil ? -ceil : yl;
      if (oR !== oL) oR[i] = yr > ceil ? ceil : yr < -ceil ? -ceil : yr;
      if (g < this.minGr) this.minGr = g;
    }
    if (++this.n >= 37) { this.n = 0; this.port.postMessage(-20 * Math.log10(this.minGr || 1)); this.minGr = 1; }
    return true;
  }
}
registerProcessor("neon-limiter", LimiterProcessor);
