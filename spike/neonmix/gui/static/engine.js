// NEON MIX MAKER built-in player: a two-deck DJ engine on Web Audio.
//
// Speaks logical controls (deck 1 "eq_low", "play", "hotcue_3", ...), the
// same names the AI uses through the server. Each deck: AudioWorklet playhead
// -> trim -> 3-band isolator EQ -> filter -> line fader -> crossfader -> master.
// Two beat-synced FX units (echo, reverb, flanger, phaser, gate, crush) take
// each deck after its crossfader, so echo and reverb tails ring on. Tracks are analysed on load (BPM, beat phase,
// waveform) and the results cached on the server next to hot cues. Then, while the deck is already usable,
// the song structure (structure.js): downbeats, phrases, sections, key over time and loudness. That drives
// the section colours, the phrase meter, auto cue points, phrase sync, section pads (jump, loop, queue
// a live re-edit) and auto mix's mix points.
"use strict";

const STEM_KEYS = ["stem_vocals", "stem_drums", "stem_bass", "stem_melody"];
const STEM_FILES = ["vocals", "drums", "bass", "other"];
const CUE_COLORS = [0xff2e88, 0x00e5ff, 0xffd400, 0x7cff4f, 0xb066ff, 0xff7a1a, 0x3d7bff, 0xffffff];
const dB = (x) => Math.pow(10, x / 20);
const FX_TYPES = ["ECHO", "REVERB", "FLANGER", "PHASER", "GATE", "CRUSH"];
const FX_INSERT = (t) => t >= 2; // these replace the dry sound by the mix amount; echo and reverb add to it

class Deck {
  constructor(eng, n) {
    this.eng = eng; this.n = n;
    this.v = {
      play: 0, cue_lit: 0, play_lit: 0, sync: 0, keylock: 0, slip: 0, quantize: 1, pfl: 0,
      rate: 0, rate_range: 0.08, volume: 1, gain: 0, eq_high: 0, eq_mid: 0, eq_low: 0,
      kill_high: 0, kill_mid: 0, kill_low: 0, filter: 0, filter_on: 1, position: 0, vu: 0,
      loaded: 0, duration: 0, samples: 0, bpm: 0, file_bpm: 0, key: 0, beat_active: 0,
      loop_size: 4, loop_on: 0, jump_size: 4, fx1: 0, fx2: 0,
      stem_vocals: 1, stem_drums: 1, stem_bass: 1, stem_melody: 1, stems_ready: 0,
      key_match: 0, key_shift: 0, leader: 0, sync_locked: 0,
      roll_size: 0.25, roll_on: 0, censor: 0, slipping: 0,
      phrase_sync: 1, // start, jump and sync on the musical phrase when there's a structure
      armed: 0, phrase_bar: 0, phrase_beat: 0, bars_to_next: -1, section_index: 0,
    };
    this.ghost = -1; this.slipping = false; this.taps = [];
    this.syncBend = 0; this.syncFresh = false;
    this.stemState = "none"; // none | queued | running | loading | done | error | off
    for (let i = 1; i <= 8; i++) { this.v[`hotcue_${i}_status`] = 0; this.v[`hotcue_${i}_pos`] = -1; this.v[`hotcue_${i}_color`] = CUE_COLORS[i - 1]; }
    this.track = null; this.path = null; this.sr = 44100; this.frames = 0; this.pos = 0;
    this.offset = 0; this.bend = 0; this.nudge = 0; this.cuePoint = 0; this.cueHeld = false;
    this.loop = null; this.peaks = null; this.loading = false; this.keyName = "";
    this.stemPeaks = null;   // [vocals, drums, bass, melody] amplitude per waveform bin, once stems load
    this.pendingJump = null; // {to, at} while a smooth jump waits for its beat
    this.loadTicket = 0;     // bumped by every load; an older load that sees a newer ticket gives up
    this.dPos = 0; this.dAt = 0; this.posAt = 0; this.rateNow = 0;
    this.structure = null;   // structure.js result for the loaded track, once analysed
    this.structureSummary = null;
    this.cueNames = {};      // hot cue number -> name ("DROP 1") for auto cues
    this.editQueue = [];     // section numbers queued to play next (a live re-edit)
    this.pendingLoop = null; // a loop to set once a pending jump lands
  }

  // The playhead for drawing: the worklet reports every ~10 ms, so between
  // reports run it forward on the clock, and pull gently toward each report
  // so the waveform glides instead of stepping.
  displayPos() {
    const now = performance.now();
    if (!this.v.loaded) return 0;
    const rate = this.rateNow || 0;
    // measure against the audio clock (what you hear), not message arrival
    const at = this.eng.audioNow();
    const measured = at != null && this.posT != null
      ? this.pos + (at - this.posT) * this.sr * rate
      : this.pos + Math.max(0, now - (this.posAt || now)) / 1000 * this.sr * rate;
    let p = this.dPos + (now - (this.dAt || now)) / 1000 * this.sr * rate;
    const err = measured - p;
    if (Math.abs(err) > this.sr * 0.04 || rate === 0) p = measured; else p += err * 0.08;
    this.dPos = Math.max(0, Math.min(this.frames, p)); this.dAt = now;
    return this.dPos;
  }

  // Jump to a spot (a click on the overview). Stopped: go straight there.
  // Playing: land on the beat nearest the spot, on the next beat, with a
  // short crossfade, so the groove carries on instead of cutting.
  jumpTo(frame) {
    if (!this.v.loaded) return;
    frame = Math.max(0, Math.min(this.frames - 1, frame));
    if (this.loop && this.v.loop_on && (frame < this.loop.start || frame > this.loop.end)) { this.v.loop_on = 0; this.loop = null; this.post({ loop: null }); }
    const bf = this.beatFrames;
    if (!this.v.play || this.scratching()) { this.seek(frame); this.pendingJump = null; return; }
    const xfade = Math.round(this.sr * 0.09);
    if (!this.v.quantize || !bf) { this.post({ jump: { to: frame, at: -1, xfade } }); this.pendingJump = { to: frame, at: -1 }; return; }
    const off = this.offset * this.sr;
    const lead = this.sr * 0.03 * this.tempo(); // time for the message to reach the audio thread
    const at = off + Math.ceil((this.pos + lead - off) / bf) * bf;
    const to = off + Math.round((frame - off) / bf) * bf;
    this.post({ jump: { to, at, xfade } });
    this.pendingJump = { to, at };
  }

  build(ctx) {
    const c = ctx;
    this.node = new AudioWorkletNode(c, "neon-deck", { outputChannelCount: [2] });
    this.node.port.onmessage = (e) => {
      if (e.data.jumped !== undefined) {
        this.pendingJump = null; this.pos = e.data.jumped; this.posAt = performance.now();
        if (this.pendingLoop) { const L = this.pendingLoop; this.pendingLoop = null; this.setLoop(L.start, L.end); }
        return;
      }
      if (e.data.stretchReady) { this.stretchOk = true; return; }
      if (e.data.stopped) { this.v.play = 0; return; }
      this.ghost = e.data.ghost ?? -1;
      this.pos = e.data.pos; this.posAt = performance.now(); this.posT = e.data.t; this.rateNow = e.data.rate; if (!e.data.playing && this.v.play && !this.cueHeld && this.pos >= this.frames - 2) this.v.play = 0; };
    this.trim = c.createGain();
    // Isolator EQ: Linkwitz-Riley 4th-order splits at 250 Hz and 2.5 kHz. The
    // bands add back to a flat all-pass (the low band goes through the
    // matching 2.5 kHz all-pass), so at noon it's transparent, with no
    // comb-filtering, and each band turns fully off at the bottom.
    // (Web Audio takes low/high-pass Q in dB: -3.01 dB is Butterworth, Q 0.707)
    const bq = (type, f) => { const b = c.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = type === "allpass" ? Math.SQRT1_2 : -3.0103; return b; };
    const chain = (...n) => { for (let i = 0; i < n.length - 1; i++) n[i].connect(n[i + 1]); return n[n.length - 1]; };
    this.eqIn = c.createGain(); this.eqOut = c.createGain();
    this.gLow = c.createGain(); this.gMid = c.createGain(); this.gHigh = c.createGain();
    chain(this.eqIn, bq("lowpass", 250), bq("lowpass", 250), bq("allpass", 2500), this.gLow, this.eqOut);
    const rest = chain(this.eqIn, bq("highpass", 250), bq("highpass", 250));
    chain(rest, bq("lowpass", 2500), bq("lowpass", 2500), this.gMid, this.eqOut);
    chain(rest, bq("highpass", 2500), bq("highpass", 2500), this.gHigh, this.eqOut);
    this.lp = c.createBiquadFilter(); this.lp.type = "lowpass"; this.lp.frequency.value = 22000; this.lp.Q.value = 0.9;
    this.hp = c.createBiquadFilter(); this.hp.type = "highpass"; this.hp.frequency.value = 10; this.hp.Q.value = 0.9;
    this.fader = c.createGain();
    this.xf = c.createGain();
    this.meter = c.createAnalyser(); this.meter.fftSize = 1024;
    this.send1 = c.createGain(); this.send1.gain.value = 0;
    this.send2 = c.createGain(); this.send2.gain.value = 0;
    this.dry = c.createGain();
    this.eoSend = c.createGain(); this.eoSend.gain.value = 0;
    this.node.connect(this.trim).connect(this.eqIn);
    this.eqOut.connect(this.lp).connect(this.hp).connect(this.fader);
    this.fader.connect(this.meter);
    // headphone cue (PFL): taken before the channel fader, like a club mixer
    this.cueTap = c.createGain(); this.cueTap.gain.value = 0;
    this.hp.connect(this.cueTap).connect(this.eng.cueBus);
    this.fader.connect(this.xf).connect(this.dry).connect(this.eng.master);
    this.xf.connect(this.send1).connect(this.eng.fx[0].inp);
    this.xf.connect(this.send2).connect(this.eng.fx[1].inp);
    this.xf.connect(this.eoSend).connect(this.eng.echoOut.inp);
    this.meterBuf = new Float32Array(1024);
    this.applyAll();
  }

  get beatFrames() { return this.v.file_bpm ? this.sr * 60 / this.v.file_bpm : 0; }
  tempo() { return (1 + this.v.rate * this.v.rate_range) * (1 + this.bend + this.nudge + this.syncBend); }
  sendPitch() { this.post({ keylock: !!this.v.keylock, keyShift: this.v.key_shift || 0 }); }
  // the key you hear: the track's key, moved by the key shift, and by the
  // speed when key lock is off
  heardKey() {
    const k = this.trackKey();
    if (!k) return "";
    const st = (this.v.key_shift || 0) + (this.v.keylock ? 0 : Math.round(12 * Math.log2(this.tempo() || 1)));
    return camelotShift(k, st);
  }
  // the track's key here: follows key changes inside the track
  trackKey() { return (this.structure && window.NeonStructure?.keyAt(this.structure, this.pos / this.sr)) || this.keyName; }
  post(m, transfer) { this.node && this.node.port.postMessage(m, transfer || []); }
  sendStemGain() { this.post({ stemGain: STEM_KEYS.map((k) => this.v[k]) }); }

  // ---------------------------------------------------------------- stems
  // Ask the server about this track's stems; with ask=true, queue separation
  // (at the front of the line). Ready stems are fetched and handed to the
  // playhead, which then plays them instead of the mix.
  async checkStems(ask) {
    const path = this.path;
    if (!path) return;
    clearTimeout(this.stemTimer);
    let st;
    try {
      st = ask
        ? (await fetch("/api/stems", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, now: true }) }).then((r) => r.json())).jobs?.[path]
        : await fetch(`/api/stems?path=${encodeURIComponent(path)}`).then((r) => r.json());
    } catch { return; }
    if (path !== this.path || !st) return;
    if (st.available === false && st.state === "none") { this.stemState = "off"; this.stemMsg = st.note || ""; return; }
    this.stemState = st.state; this.stemMsg = st.error || "";
    if (st.state === "done") return this.loadStems(path);
    if (st.state === "queued" || st.state === "running") this.stemTimer = setTimeout(() => this.checkStems(false), 3000);
  }
  async loadStems(path) {
    this.stemState = "loading";
    const ticket = this.loadTicket;
    try {
      // one stem at a time: fetch, decode, hand to the analysis worker for the
      // 16-bit copy and its waveform, so the page never stalls and only one
      // 32-bit stem is in memory at once
      const mix = this.peaks ? { pps: this.peaks.pps, bins: this.peaks.amp.length } : null;
      const stems = [], peaks = [];
      for (const s of STEM_FILES) {
        const bytes = await fetch(`/api/stemfile?path=${encodeURIComponent(path)}&stem=${s}`)
          .then((r) => { if (!r.ok) throw new Error("stem missing"); return r.arrayBuffer(); });
        if (path !== this.path || ticket !== this.loadTicket) return;
        const b = await this.eng.ctx.decodeAudioData(bytes);
        const L = new Float32Array(b.getChannelData(0)), R = b.numberOfChannels > 1 ? new Float32Array(b.getChannelData(1)) : null;
        const r = await window.neonPrepareStem(L, R, b.sampleRate, mix);
        stems.push(r.stem); peaks.push(r.peak);
      }
      if (path !== this.path || ticket !== this.loadTicket) return;
      this.stemPeaks = mix && peaks.every(Boolean) ? window.neonNormalizeStemPeaks(peaks) : null;
      const transfer = [];
      for (const st of stems) { transfer.push(st.L.buffer); if (st.R !== st.L) transfer.push(st.R.buffer); }
      this.post({ stems }, transfer);
      this.sendStemGain();
      this.stemState = "done"; this.v.stems_ready = 1;
      this.eng.onStems && this.eng.onStems(this.n, path);
    } catch (e) { if (path === this.path) { this.stemState = "error"; this.stemMsg = e.message; } }
  }
  sendTempo() { this.post({ tempo: this.tempo() }); }

  snapBeat(frame) {
    const bf = this.beatFrames;
    if (!this.v.quantize || !bf) return frame;
    const off = this.offset * this.sr;
    return off + Math.round((frame - off) / bf) * bf;
  }

  applyAll() {
    const v = this.v, t = this.eng.ctx.currentTime, k = 0.012;
    // knob left = off, noon = flat, right = +6 dB
    const eq = (x, kill) => kill ? 0 : x < 0 ? (1 + x) * dB(20 * x) : dB(6 * x);
    this.trim.gain.setTargetAtTime(dB(v.gain * 12), t, k);
    this.gLow.gain.setTargetAtTime(eq(v.eq_low, v.kill_low), t, k);
    this.gMid.gain.setTargetAtTime(eq(v.eq_mid, v.kill_mid), t, k);
    this.gHigh.gain.setTargetAtTime(eq(v.eq_high, v.kill_high), t, k);
    const f = v.filter_on ? v.filter : 0;
    this.lp.frequency.setTargetAtTime(f < -0.02 ? Math.max(60, 22000 * Math.pow(2, f * 8.5)) : 22000, t, k);
    this.hp.frequency.setTargetAtTime(f > 0.02 ? Math.min(12000, 15 * Math.pow(2, f * 9.5)) : 10, t, k);
    this.fader.gain.setTargetAtTime(v.volume * v.volume, t, k); // audio taper
    this.applyFx();
  }
  // FX sends, and the dry sound turned down under insert effects
  applyFx() {
    const v = this.v, g = this.eng.g, t = this.eng.ctx.currentTime, k = 0.012;
    this.send1.gain.setTargetAtTime(v.fx1 ? 1 : 0, t, k);
    this.send2.gain.setTargetAtTime(v.fx2 ? 1 : 0, t, k);
    this.cueTap.gain.setTargetAtTime(v.pfl ? 1 : 0, t, k);
    let dry = 1;
    for (const u of [1, 2]) if (v[`fx${u}`] && FX_INSERT(g[`fx${u}_type`])) dry *= 1 - g[`fx${u}_mix`];
    this.dry.gain.setTargetAtTime(dry, t, k);
  }

  // ---- slip: a ghost playhead runs on underneath, and the deck returns to it
  slipStart() { if (!this.slipping) { this.post({ slipStart: true }); this.slipping = true; } }
  slipEnd() { if (this.slipping) { this.post({ slipEnd: true }); this.slipping = false; } }

  // Beat grid edits, saved with the track.
  setGrid(bpm, offset, wrap = false) {
    if (bpm) this.v.file_bpm = Math.max(40, Math.min(250, bpm));
    // the grid's offset is a downbeat (bar 1), so it wraps by the bar, not the beat
    if (offset != null) { const b = 240 / this.v.file_bpm; this.offset = wrap || offset < 0 ? ((offset % b) + b) % b : offset; }
    this.sendTempo();
    if (this.structure) this.structure = window.NeonStructure.regrid(this.structure, this.v.file_bpm, this.offset);
    if (this.path) saveTrackData(this.path, { bpm: this.v.file_bpm, offset: this.offset, grid_v: 2 });
  }

  // Load a track. Each load gets a ticket: if another load onto this deck
  // starts meanwhile, the older one quietly gives up (returns false), so the
  // deck always ends up with the track asked for last. Decoding happens off
  // the page, and the analysis runs in a worker, so controls never freeze.
  async load(path, meta) {
    if (this.v.play) throw new Error(`deck ${this.n} is playing`);
    const ticket = ++this.loadTicket;
    const before = this.track;
    this.loading = true;
    this.track = { artist: meta?.artist || "", title: meta?.title || path.split("/").pop().replace(/\.[^.]+$/, ""), loading: true };
    const stale = () => ticket !== this.loadTicket;
    try {
      const bytes = await fetch(`/api/audio?path=${encodeURIComponent(path)}`).then((r) => { if (!r.ok) throw new Error("couldn't read the file"); return r.arrayBuffer(); });
      if (stale()) return false;
      const buf = await this.eng.ctx.decodeAudioData(bytes);
      if (stale()) return false;
      const cached = await fetch(`/api/trackdata?path=${encodeURIComponent(path)}`).then((r) => r.json()).catch(() => ({}));
      const sr = buf.sampleRate, frames = buf.length, duration = buf.duration;
      const r = await window.neonAnalyseTrack(new Float32Array(buf.getChannelData(0)),
        buf.numberOfChannels > 1 ? new Float32Array(buf.getChannelData(1)) : null, sr, cached);
      if (stale()) return false;
      // the DJ started the old track while this one was loading: keep playing it
      if (this.v.play) { this.track = before; throw new Error(`deck ${this.n} was started while loading, so it kept its track`); }
      const an = r.an, L = r.L, R = r.R || r.L;
      this.sr = sr; this.frames = frames; this.pos = 0; this.loop = null;
      this.peaks = an.peaks; this.offset = an.offset; this.path = path; this.keyName = an.key || "";
      this.post(R === L ? { load: { L } } : { load: { L, R } }, R === L ? [L.buffer] : [L.buffer, R.buffer]);
      this.stemState = "none"; this.v.stems_ready = 0; this.stemMsg = ""; this.stemPeaks = null; this.pendingJump = null;
      this.structure = null; this.editQueue = []; this.pendingLoop = null;
      for (const k of STEM_KEYS) this.v[k] = 1;
      this.sendStemGain();
      Object.assign(this.v, { loaded: 1, duration, samples: frames, file_bpm: an.bpm, play: 0, loop_on: 0, position: 0, sync: 0, key_shift: 0, key_match: 0, sync_locked: 0 });
      this.syncBend = 0; this.sendPitch();
      this.cuePoint = 0;
      for (let i = 1; i <= 8; i++) { this.v[`hotcue_${i}_status`] = 0; this.v[`hotcue_${i}_pos`] = -1; this.v[`hotcue_${i}_color`] = CUE_COLORS[i - 1]; }
      this.cueNames = {}; this.structureSummary = null;
      for (const [i, c] of Object.entries(cached.cues || {})) {
        this.v[`hotcue_${i}_status`] = 1; this.v[`hotcue_${i}_pos`] = c.pos * this.sr; this.v[`hotcue_${i}_color`] = c.color ?? CUE_COLORS[i - 1];
        if (c.name) this.cueNames[i] = c.name;
      }
      if (cached.cue != null) this.cuePoint = cached.cue * this.sr;
      this.track = { artist: meta?.artist || this.track.artist, title: meta?.title || this.track.title, path };
      if (!cached.bpm || !cached.key) saveTrackData(path, { bpm: an.bpm, offset: an.offset, key: an.key, length_s: Math.round(duration) });
      this.eng.onLoaded && this.eng.onLoaded(this.n, path);
      this.analyseStructure(buf, cached, ticket);
      this.checkStems(false);
      this.sendTempo();
      return true;
    } catch (e) {
      if (!stale() && !this.v.play) { this.track = null; this.v.loaded = 0; }
      throw e;
    } finally { if (!stale()) this.loading = false; }
  }

  saveCues() {
    if (!this.path) return;
    const cues = {};
    for (let i = 1; i <= 8; i++) if (this.v[`hotcue_${i}_status`]) cues[i] = Object.assign({ pos: this.v[`hotcue_${i}_pos`] / this.sr, color: this.v[`hotcue_${i}_color`] }, this.cueNames[i] ? { name: this.cueNames[i] } : {});
    saveTrackData(this.path, { cues });
  }

  // ---- song structure -------------------------------------------------
  // Runs in the analysis worker after the track is loaded (the deck can
  // already play). The first time a track is analysed, the downbeat it finds
  // becomes the grid's offset (bar 1 lands on the "1"); after that, or once
  // the DJ edits the grid, the grid is kept as it is.
  async analyseStructure(buf, cached, ticket) {
    const NS = window.NeonStructure;
    if (!NS || !window.neonAnalyseStructure || !this.v.file_bpm) return;
    const path = this.path, bpm = this.v.file_bpm, keep = cached.grid_v === 2;
    try {
      const L = new Float32Array(buf.getChannelData(0)), R = buf.numberOfChannels > 1 ? new Float32Array(buf.getChannelData(1)) : null;
      const st = await window.neonAnalyseStructure(L, R, buf.sampleRate, bpm, this.offset, keep);
      if (ticket !== this.loadTicket || path !== this.path) return;
      if (bpm !== this.v.file_bpm) return; // the DJ changed the grid meanwhile
      if (!keep) { this.offset = st.downbeat; saveTrackData(path, { offset: this.offset, grid_v: 2 }); }
      this.setStructure(st);
      // what the library shows (loudness, energy, sections, mini waveform), if it isn't there yet
      if (window.neonLibraryRecord && (!cached.an_v || cached.an_err || cached.lufs == null)) {
        const rec = window.neonLibraryRecord({ bpm, key: this.keyName, peaks: this.peaks }, st, buf.duration);
        for (const k of ["bpm", "key", "offset", "grid_v", "length_s"]) delete rec[k]; // the deck saves its own grid
        saveTrackData(path, Object.assign(rec, { an_err: 0 }));
      }
      this.placeAutoCues(cached);
      this.eng.onStructure && this.eng.onStructure(this.n, path);
      this.fetchAIStructure(path, ticket);
    } catch (e) { console.warn("structure analysis failed", e); }
  }
  setStructure(st) {
    this.structure = st;
    this.structureSummary = window.NeonStructure.summary(st);
    this.energy = window.NeonAnalysis ? window.NeonAnalysis.energyRating(st, this.v.file_bpm) : null;
  }
  // An AI analyser's sections (structure_ai.py), when they're ready, fold in.
  // Asks for it the first time (if one is installed), then checks back now
  // and then while this track stays loaded.
  async fetchAIStructure(path, ticket, tries = 0) {
    try {
      const r = await fetch(`/api/structure?path=${encodeURIComponent(path)}&request=1`).then((x) => x.json());
      if (ticket !== this.loadTicket || !this.structure || !r) return;
      if (r.state === "done" && r.result) {
        this.setStructure(window.NeonStructure.merge(this.structure, r.result));
        this.eng.onStructure && this.eng.onStructure(this.n, path);
      } else if ((r.state === "queued" || r.state === "running") && tries < 40) {
        setTimeout(() => this.fetchAIStructure(path, ticket, tries + 1), 30000);
      }
    } catch (e) { /* the AI analyser is optional */ }
  }
  // Fill empty hot cues from the structure, once per track (the DJ can move
  // or delete them; they're never put back).
  placeAutoCues(cached) {
    if (cached.auto_cues || Object.keys(cached.cues || {}).length || this.eng.autoCues === false) return;
    for (let i = 1; i <= 8; i++) if (this.v[`hotcue_${i}_status`]) return;
    const cues = window.NeonStructure.autoCues(this.structure);
    if (!cues.length) return;
    cues.forEach((c, k) => {
      const i = k + 1;
      this.v[`hotcue_${i}_status`] = 1; this.v[`hotcue_${i}_pos`] = c.pos * this.sr; this.v[`hotcue_${i}_color`] = c.color;
      this.cueNames[i] = c.name;
    });
    this.saveCues();
    saveTrackData(this.path, { auto_cues: 1 });
  }
  where() { return this.structure && window.NeonStructure.where(this.structure, this.pos / this.sr); }
  // Jump to a section on the next phrase (PHRASE on) or bar, on the beat. A
  // jump asked for while one is waiting is queued: each queued section plays
  // when the one before it ends, so tapping sections in order re-edits the
  // track live. loop: loop the section once there.
  jumpSection(i, loop = false) {
    const S = this.structure?.sections || [], s = S[i];
    if (!s || !this.v.loaded) return;
    const to = s.start * this.sr, end = s.end * this.sr;
    if (!this.v.play || this.scratching()) {
      this.seek(to); this.cuePoint = to;
      if (loop) this.setLoop(to, end);
      return;
    }
    if (this.pendingJump) { if (this.editQueue.length < 16) this.editQueue.push({ i, loop }); return; }
    if (this.v.loop_on) { this.loopOff(); this.loop = null; }
    const lead = 0.03 * this.tempo();
    const at = window.NeonStructure.nextBoundary(this.structure, this.pos / this.sr + lead, this.v.phrase_sync ? "phrase" : "bar");
    if (at == null || at * this.sr >= this.frames) return;
    this.scheduleJump(to, at * this.sr, i, loop ? { start: to, end } : null);
  }
  scheduleJump(to, at, section, loop) {
    this.post({ jump: { to, at, xfade: Math.round(this.sr * 0.02) } });
    this.pendingJump = { to, at, section };
    this.pendingLoop = loop;
  }
  // the next queued section: starts where the current section ends
  runEditQueue() {
    if (!this.editQueue.length || this.pendingJump || !this.v.play || !this.structure) return;
    const NS = window.NeonStructure, t = this.pos / this.sr;
    const q = this.editQueue.shift(), s = this.structure.sections[q.i];
    if (!s) return;
    const cur = this.structure.sections[NS.sectionIndex(this.structure, t)];
    let at = cur ? cur.end : NS.nextBoundary(this.structure, t, "phrase");
    if (at == null || at - t < 0.05) at = NS.nextBoundary(this.structure, t + 0.05, "bar");
    if (at == null || at * this.sr >= this.frames) { this.editQueue = []; return; }
    if (this.v.loop_on) { this.loopOff(); this.loop = null; }
    this.scheduleJump(s.start * this.sr, at * this.sr, q.i, q.loop ? { start: s.start * this.sr, end: s.end * this.sr } : null);
  }
  loopSection() {
    const st = this.structure; if (!st) return;
    const s = st.sections[window.NeonStructure.sectionIndex(st, this.pos / this.sr)];
    if (s) this.setLoop(s.start * this.sr, s.end * this.sr);
  }
  // a loop that follows the music: the phrase the playhead is in
  loopPhrase() {
    const w = this.where(); if (!w) return;
    this.setLoop(w.phraseStart * this.sr, w.nextPhrase * this.sr);
  }
  // PHRASE + another deck playing + this one cued on a phrase start: wait
  // and start exactly on the other deck's next phrase.
  armPhraseStart() {
    const NS = window.NeonStructure, o = this.eng.leaderFor(this);
    if (!NS || !this.v.phrase_sync || !this.v.quantize || !this.structure || !o || !o.v.play || !o.structure) return false;
    const w = this.where(); if (!w) return false;
    const t = this.pos / this.sr, beat = this.structure.barSec / 4;
    const near = Math.abs(t - w.phraseStart) <= Math.abs(w.nextPhrase - t) ? w.phraseStart : w.nextPhrase;
    if (Math.abs(near - t) > beat * 0.25) return false;
    const now = this.eng.audioNow();
    const oT = this.eng.posNow(o, now) / o.sr;
    const oNext = NS.nextBoundary(o.structure, oT + 0.05, "phrase");
    const rate = o.rateNow || o.tempo();
    if (oNext == null || !rate) return false;
    const delay = (oNext - oT) / rate;
    if (delay > 40) return false;
    this.seek(Math.max(0, near * this.sr));
    this.v.armed = 1;
    this.post({ playAt: this.eng.ctx.currentTime + delay });
    return true;
  }

  // Start playing in delaySec, on the audio clock (beat-exact transitions).
  playAt(delaySec) {
    if (!this.v.loaded || this.v.play) return;
    this.v.play = 1;
    if (this.v.quantize && this.v.sync) this.eng.alignPhase(this, delaySec);
    this.post({ playAt: this.eng.ctx.currentTime + delaySec });
  }

  seek(frame) { this.pos = Math.max(0, Math.min(this.frames - 1, frame)); this.posAt = performance.now(); this.pendingJump = null; this.post({ seek: this.pos }); }

  setLoop(start, end) {
    this.loop = { start, end };
    if (this.v.slip && this.v.play) this.slipStart();
    this.v.loop_on = 1;
    this.post({ loop: this.loop });
    if (this.pos > end || this.pos < start - 1) this.seek(start);
  }
  loopOff() { this.v.loop_on = 0; this.post({ loop: null }); if (this.v.slip) this.slipEnd(); }

  set(name, value) {
    const v = this.v;
    if (!v.loaded && ["play", "position"].includes(name)) return;
    switch (name) {
      case "play":
        if (value && v.play) break;
        v.play = value ? 1 : 0; v.armed = 0;
        if (v.play && this.armPhraseStart()) break;
        if (v.play && v.quantize && v.sync) this.eng.alignPhase(this);
        if (!v.play && this.pendingJump) { this.post({ jump: null }); this.pendingJump = null; this.pendingLoop = null; this.editQueue = []; }
        this.post({ play: !!v.play });
        break;
      case "position": this.seek(value * this.frames); break;
      case "rate": v.rate = value; if (v.sync) v.sync = 0; this.sendTempo(); break;
      case "rate_range": v.rate_range = value; this.sendTempo(); break;
      case "sync":
        v.sync = value ? 1 : 0;
        if (v.sync) this.eng.syncDeck(this);
        else { this.syncBend = 0; v.sync_locked = 0; this.sendTempo(); }
        break;
      case "keylock": v.keylock = value ? 1 : 0; if (!v.keylock) { v.key_match = 0; v.key_shift = 0; } this.sendPitch(); break;
      case "key_match":
        v.key_match = value ? 1 : 0;
        if (v.key_match) { v.keylock = 1; this.eng.matchKey(this); } else v.key_shift = 0;
        this.sendPitch(); break;
      case "key_shift": v.key_shift = Math.max(-6, Math.min(6, Math.round(value))); if (v.key_shift) v.keylock = 1; this.sendPitch(); break;
      case "slip": v.slip = value ? 1 : 0; if (!v.slip && this.slipping) { this.post({ slipCancel: true }); this.slipping = false; } break;
      case "roll_size": v.roll_size = Math.max(1 / 32, Math.min(4, value)); break;
      case "loop_size": v.loop_size = value; break;
      case "jump_size": v.jump_size = value; break;
      case "stem_vocals": case "stem_drums": case "stem_bass": case "stem_melody":
        v[name] = Math.max(0, Math.min(1, value)); this.sendStemGain(); break;
      default:
        if (name in v) { v[name] = value; this.applyAll(); }
    }
  }

  press(name, down) {
    const v = this.v, bf = this.beatFrames;
    if (name === "bend_up" || name === "bend_down") { this.bend = down ? (name === "bend_up" ? 0.04 : -0.04) : 0; this.sendTempo(); return; }
    if (name === "load") { if (down) this.eng.loadSelected(this.n); return; }
    if (name === "eject") { if (down && !v.play) { this.post({ unload: true }); v.loaded = 0; this.track = null; this.peaks = null; this.keyName = ""; this.path = null; v.stems_ready = 0; this.stemState = "none"; this.stemPeaks = null; } return; }
    if (!v.loaded) return;
    if (name === "cue") {
      if (down) {
        if (v.play) { v.play = 0; this.post({ play: false }); this.seek(this.cuePoint); }
        else if (Math.abs(this.pos - this.cuePoint) < 2) { this.cueHeld = true; v.play = 1; this.post({ play: true }); }
        else { this.cuePoint = this.snapBeat(this.pos); this.seek(this.cuePoint); saveTrackData(this.path, { cue: this.cuePoint / this.sr }); }
      } else if (this.cueHeld) { this.cueHeld = false; v.play = 0; this.post({ play: false }); this.seek(this.cuePoint); }
      return;
    }
    // held pads: let go and the deck carries on from where it would have been
    if (!down) {
      if (/^hotcue_\d$/.test(name) && this.slipBy === "cue") { this.slipBy = null; this.slipEnd(); }
      if (name === "roll" && v.roll_on) {
        v.roll_on = 0;
        const prev = this.rollPrev; this.rollPrev = null;
        this.loop = prev?.loop || null; v.loop_on = prev?.on ? 1 : 0;
        this.post({ loop: v.loop_on ? this.loop : null });
        this.slipEnd();
      }
      if (name === "censor" && v.censor) { v.censor = 0; this.post({ reverse: false }); this.slipEnd(); }
      return;
    }
    const m = name.match(/^hotcue_(\d)(_clear)?$/);
    if (m) {
      const i = m[1];
      if (m[2]) { v[`hotcue_${i}_status`] = 0; v[`hotcue_${i}_pos`] = -1; delete this.cueNames[i]; this.saveCues(); return; }
      if (v[`hotcue_${i}_status`]) {
        if (v.slip && v.play) { this.slipStart(); this.slipBy = "cue"; }
        this.seek(v[`hotcue_${i}_pos`]); if (!v.play) { this.cuePoint = v[`hotcue_${i}_pos`]; }
      }
      else { v[`hotcue_${i}_status`] = 1; v[`hotcue_${i}_pos`] = this.snapBeat(this.pos); delete this.cueNames[i]; this.saveCues(); }
      return;
    }
    const sec = name.match(/^section_(loop_)?(\d{1,2})$/);
    if (sec) { this.jumpSection(Number(sec[2]) - 1, !!sec[1]); return; }
    switch (name) {
      case "roll": { // a loop roll: hold to stutter, let go and it's as if it never happened
        if (!bf || !v.play || v.roll_on) return;
        const size = v.roll_size * bf, off = this.offset * this.sr;
        const start = v.quantize ? off + Math.floor((this.pos - off) / size) * size : this.pos;
        this.rollPrev = { loop: this.loop, on: v.loop_on };
        this.slipStart();
        this.loop = { start, end: start + size }; v.roll_on = v.roll_size;
        this.post({ loop: this.loop });
        break;
      }
      case "censor": // play backwards while held, then carry on
        if (!v.play || v.censor) return;
        v.censor = 1; this.slipStart(); this.post({ reverse: true });
        break;
      case "brake": case "spinback":
        if (!v.play) return;
        this.post({ stop: name === "brake" ? { type: "brake", secs: Math.max(0.5, Math.min(2.5, 2 * 60 / (v.bpm || 120))) } : { type: "spin", secs: 1.4 } });
        break;
      case "echo_out": this.eng.echoOutDeck(this); break;
      case "section_next": case "section_prev": {
        const st = this.structure; if (!st) return;
        const t = this.pendingJump && this.pendingJump.section != null ? st.sections[this.pendingJump.section].start : this.pos / this.sr;
        let i = window.NeonStructure.sectionIndex(st, t);
        if (name === "section_next") i++;
        else if (!this.pendingJump && t - (st.sections[i]?.start ?? 0) < st.barSec * 2) i--; // near the start: the one before
        this.jumpSection(Math.max(0, Math.min(st.sections.length - 1, i)));
        break;
      }
      case "loop_section": this.loopSection(); break;
      case "loop_phrase": this.loopPhrase(); break;
      case "edit_clear":
        this.editQueue = [];
        if (this.pendingJump) { this.post({ jump: null }); this.pendingJump = null; this.pendingLoop = null; }
        break;
      case "grid_tap": {
        const now = performance.now() / 1000, T = this.taps;
        if (T.length && now - T[T.length - 1] > 2) T.length = 0;
        T.push(now); if (T.length > 9) T.shift();
        if (T.length >= 4) { const heard = 60 * (T.length - 1) / (T[T.length - 1] - T[0]); this.setGrid(heard / this.tempo(), null); }
        break;
      }
      case "grid_double": this.setGrid(v.file_bpm * 2, this.offset); break;
      case "grid_half": this.setGrid(v.file_bpm / 2, this.offset); break;
      case "grid_here": this.setGrid(0, this.displayPos() / this.sr, true); break;
      case "grid_earlier": this.setGrid(0, this.offset - 0.005); break;
      case "grid_later": this.setGrid(0, this.offset + 0.005); break;
      case "bpm_down": this.setGrid(Math.round((v.file_bpm - 0.05) * 100) / 100, this.offset); break;
      case "bpm_up": this.setGrid(Math.round((v.file_bpm + 0.05) * 100) / 100, this.offset); break;
      case "loop_auto": {
        if (!bf) return;
        const start = v.quantize ? this.snapBeat(this.pos - bf / 2) : this.pos;
        this.setLoop(start, start + v.loop_size * bf);
        break;
      }
      case "reloop":
        if (v.loop_on) this.loopOff();
        else if (this.loop) this.setLoop(this.loop.start, this.loop.end);
        break;
      case "loop_in": this.loop = { start: this.snapBeat(this.pos), end: this.loop?.end || 0 }; break;
      case "loop_out": if (this.loop && this.pos > this.loop.start) this.setLoop(this.loop.start, this.snapBeat(this.pos)); break;
      case "loop_halve": case "loop_double": {
        v.loop_size = Math.min(128, Math.max(1 / 32, v.loop_size * (name === "loop_halve" ? 0.5 : 2)));
        if (v.loop_on && bf) this.setLoop(this.loop.start, this.loop.start + v.loop_size * bf);
        break;
      }
      case "jump_back": case "jump_fwd":
        if (bf) {
          const d = v.jump_size * bf * (name === "jump_fwd" ? 1 : -1);
          if (v.loop_on) this.setLoop(this.loop.start + d, this.loop.end + d);
          this.seek(this.pos + d);
        }
        break;
    }
  }

  touch(down) {
    if (down && this.v.slip && this.v.play) { this.slipStart(); this.slipBy = "scratch"; }
    this.post({ scratch: down }); this.scratchT = performance.now();
    if (!down && this.slipBy === "scratch") { this.slipBy = null; this.slipEnd(); }
  }
  jog(ticks) {
    const now = performance.now();
    if (this.scratching()) {
      const dt = Math.max(4, now - (this.scratchT || now)) / 1000;
      this.scratchT = now;
      // 128 ticks per turn, a turn is 1.8 s of audio at 33 1/3 rpm
      const secs = ticks / 128 * 1.8;
      this.post({ scratchVel: Math.max(-8, Math.min(8, secs / dt)) });
    } else {
      this.nudge = Math.max(-0.1, Math.min(0.1, ticks * 0.006));
      this.sendTempo();
      clearTimeout(this.nudgeT);
      this.nudgeT = setTimeout(() => { this.nudge = 0; this.sendTempo(); }, 120);
    }
  }
  scratching() { return this.eng.held[this.n]; }

  tick() {
    const v = this.v;
    if (!v.loaded) { v.position = 0; v.vu = 0; v.bpm = 0; v.play_lit = 0; v.cue_lit = 0; return; }
    v.position = this.frames ? this.pos / this.frames : 0;
    v.bpm = v.file_bpm ? v.file_bpm * this.tempo() : 0;
    const bf = this.beatFrames;
    const phase = bf ? (((this.pos - this.offset * this.sr) / bf) % 1 + 1) % 1 : 0;
    v.beat_active = v.play && phase < 0.15 ? 1 : 0;
    v.play_lit = v.play;
    v.cue_lit = !v.play && Math.abs(this.pos - this.cuePoint) < 2 ? 1 : 0;
    this.meter.getFloatTimeDomainData(this.meterBuf);
    let s = 0; for (let i = 0; i < this.meterBuf.length; i++) s += this.meterBuf[i] * this.meterBuf[i];
    const level = Math.min(1, Math.sqrt(s / this.meterBuf.length) * 2.6);
    v.vu = Math.max(level, v.vu * 0.86);
    if (v.sync) this.eng.keepSync(this, this.eng.dt || 0.016);
    else if (this.syncBend) { this.syncBend = 0; this.sendTempo(); }
    if (v.key_match) this.eng.matchKey(this);
    v.leader = 0;
    v.slipping = this.slipping ? 1 : 0;
    if (v.armed && (!v.play || (this.rateNow || 0) > 0.1)) v.armed = 0;
    this.runEditQueue();
    const w = this.where();
    v.phrase_bar = w ? w.inPhrase + 1 : 0; v.phrase_beat = w ? w.beat + 1 : 0;
    v.bars_to_next = w && w.barsToNext != null ? w.barsToNext : -1;
    v.section_index = w ? w.index + 1 : 0;
  }
}

class Engine {
  constructor() {
    this.ctx = null;
    this.decks = { 1: new Deck(this, 1), 2: new Deck(this, 2) };
    this.g = { crossfader: 0, master_gain: 0, head_mix: 0, head_gain: 0, vu_left: 0, vu_right: 0, fx1_mix: 0.5, fx1_meta: 0.5, fx2_mix: 0.5, fx2_meta: 0.5, fx1_type: 0, fx2_type: 1, recording: 0, rec_secs: 0, limit_db: 0, xf_curve: 0 };
    this.held = { 1: false, 2: false };
    this.fades = new Map();
    this.selected = null; // {path, artist, title}
    this.ready = null;
  }

  start() {
    // Browsers keep audio suspended until a tap. Every tap comes back here, so
    // resume on each one; the first call (at page load) may come before any tap.
    if (this.ready) { if (this.ctx && this.ctx.state !== "running") this.ctx.resume().catch(() => {}); return this.ready; }
    this.ready = (async () => {
      const c = this.ctx = new AudioContext({ latencyHint: "interactive" });
      // the time-stretcher's WASM first (best effort: without it, key lock is unavailable)
      try { await c.audioWorklet.addModule("/static/vendor/stretch-wasm.js"); } catch (e) { console.warn("time-stretch unavailable", e); }
      await c.audioWorklet.addModule("/static/deck-worklet.js");
      await c.audioWorklet.addModule("/static/fx-worklet.js");
      this.master = c.createGain();
      // a look-ahead brickwall limiter (fx-worklet.js); the browser's
      // compressor is only the fallback, as it lets fast peaks through
      try {
        this.limiter = new AudioWorkletNode(c, "neon-limiter", { outputChannelCount: [2] });
        this.limiter.port.onmessage = (e) => { this.g.limit_db = e.data; };
      } catch (e) {
        this.limiter = c.createDynamicsCompressor();
        this.limiter.threshold.value = -1; this.limiter.knee.value = 0; this.limiter.ratio.value = 20; this.limiter.attack.value = 0.002; this.limiter.release.value = 0.1;
      }
      this.mMeter = c.createAnalyser(); this.mMeter.fftSize = 1024; this.mBuf = new Float32Array(1024);
      this.master.connect(this.limiter);
      // headphones: the CUE'd decks, blended with the master by CUE MIX
      this.cueBus = c.createGain(); this.cueMix = c.createGain(); this.mainToPhones = c.createGain(); this.phones = c.createGain();
      this.cueBus.connect(this.cueMix).connect(this.phones);
      // two FX units: the beat-locked worklet (echo, flanger, phaser, gate,
      // crush) and a reverb beside it, picked by type
      const unit = () => {
        const inp = c.createGain();
        const node = new AudioWorkletNode(c, "neon-fx", { outputChannelCount: [2] });
        const wet = c.createGain(); wet.gain.value = 0;
        const vIn = c.createGain(); vIn.gain.value = 0;
        const verb = c.createConvolver(); verb.buffer = impulse(c, 2.8);
        const vOut = c.createGain(); vOut.gain.value = 0;
        inp.connect(node).connect(wet).connect(this.master);
        inp.connect(vIn).connect(verb).connect(vOut).connect(this.master);
        return { inp, node, wet, vIn, vOut };
      };
      this.fx = [unit(), unit()];
      // the ECHO OUT pad's own echo, so it works whatever the FX units are doing
      this.echoOut = unit();
      this.echoOut.node.port.postMessage({ type: 0, amt: 0.6 });
      this.echoOut.wet.gain.value = 0.9;
      // mix recorder, after the limiter: what the crowd hears
      this.recNode = new AudioWorkletNode(c, "neon-rec", { numberOfOutputs: 0 });
      this.recNode.port.onmessage = (e) => this.recChunk(e.data);
      this.route(this.outMode); // also taps the recorder and the meter
      for (const d of Object.values(this.decks)) d.build(c);
      this.applyGlobal();
      this.live = true;
      // not awaited: before a tap it stays pending, and loading tracks must not wait on it
      if (c.state !== "running") c.resume().catch(() => {});
    })();
    return this.ready;
  }

  applyGlobal() {
    if (!this.master) return;
    const t = this.ctx.currentTime, k = 0.012, x = (this.g.crossfader + 1) / 2;
    // xf_curve 0: smooth equal-power fade. 1: dipless, both decks at full in
    // the middle (auto mix uses it for stem transitions, where the stem levels
    // do the fading). Both curves agree at the ends, so switching there is silent.
    const [g1, g2] = this.g.xf_curve ? [Math.min(1, 2 - 2 * x), Math.min(1, 2 * x)] : [Math.cos(x * Math.PI / 2), Math.sin(x * Math.PI / 2)];
    this.decks[1].xf.gain.setTargetAtTime(g1, t, k);
    this.decks[2].xf.gain.setTargetAtTime(g2, t, k);
    this.master.gain.setTargetAtTime(dB(this.g.master_gain * 12), t, k);
    this.fx.forEach((f, i) => {
      const u = i + 1, type = this.g[`fx${u}_type`] | 0, mix = this.g[`fx${u}_mix`], amt = this.g[`fx${u}_meta`];
      f.node.port.postMessage({ type, amt });
      f.wet.gain.setTargetAtTime(type === 1 ? 0 : mix, t, k);
      f.vIn.gain.setTargetAtTime(type === 1 ? 1 : 0, t, k);
      f.vOut.gain.setTargetAtTime(mix * (0.4 + amt * 1.2), t, k);
    });
    for (const d of Object.values(this.decks)) if (d.dry) d.applyFx();
    this.syncFxClock();
    const m = (this.g.head_mix + 1) / 2;
    this.cueMix.gain.setTargetAtTime(Math.cos(m * Math.PI / 2), t, k);
    this.mainToPhones.gain.setTargetAtTime(Math.sin(m * Math.PI / 2), t, k);
    this.phones.gain.setTargetAtTime(dB(this.g.head_gain * 12), t, k);
  }

  // Keep the FX units on the beat of the deck they're on (or the playing deck).
  syncFxClock() {
    const decks = [1, 2].map((n) => this.decks[n]);
    [...this.fx, this.echoOut].forEach((f, i) => {
      const d = decks.find((x) => x.v.play && x.v.loaded && x.beatFrames && (i > 1 || x.v[`fx${i + 1}`])) ||
        decks.find((x) => x.v.play && x.v.loaded && x.beatFrames);
      if (!d || d.posT == null) return;
      const bf = d.beatFrames, off = d.offset * d.sr, rate = d.rateNow || d.tempo();
      const frac = ((((d.pos - off) / bf) % 1) + 1) % 1;
      f.node.port.postMessage({ bpm: d.v.bpm || 120, beatAt: d.posT - frac * bf / (d.sr * Math.max(0.05, Math.abs(rate))) });
    });
  }

  // ECHO OUT: feed the deck into an echo for half a beat, stop it on the
  // beat, and let the repeats carry the mix out.
  echoOutDeck(d) {
    if (!d.v.play) return;
    const t = this.ctx.currentTime, beat = 60 / (d.v.bpm || 120);
    this.syncFxClock();
    d.eoSend.gain.cancelScheduledValues(t);
    d.eoSend.gain.setValueAtTime(1, t);
    d.eoSend.gain.setValueAtTime(0, t + beat);
    setTimeout(() => { if (d.v.play) d.set("play", 0); }, beat * 1000);
  }

  // ---- mix recording: 16-bit WAV, streamed to the server as it goes
  async toggleRecording() {
    if (!this.ctx) return;
    if (this.g.recording) {
      const flushed = new Promise((res) => { this.recDone = res; setTimeout(res, 1000); });
      this.recNode.port.postMessage({ rec: false });
      this.g.recording = 0;
      await flushed;
      await this.recQueue;
      const r = await fetch(`/api/record?op=stop&id=${this.recId}`, { method: "POST" }).then((x) => x.json()).catch(() => ({}));
      this.lastRecording = r.path || "";
      return this.lastRecording;
    }
    const r = await fetch(`/api/record?op=start&rate=${this.ctx.sampleRate}`, { method: "POST" }).then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "couldn't start recording");
    this.recId = r.id; this.recFrames = 0; this.recQueue = Promise.resolve(); this.lastRecording = "";
    this.g.recording = 1;
    this.recNode.port.postMessage({ rec: true });
  }
  recChunk(m) {
    if (m.done) { this.recDone && this.recDone(); return; }
    if (!m.pcm || !this.recId) return;
    this.recFrames += m.pcm.length / 2;
    this.g.rec_secs = this.recFrames / this.ctx.sampleRate;
    const id = this.recId, body = m.pcm.buffer;
    this.recQueue = this.recQueue.then(() => fetch(`/api/record?op=chunk&id=${id}`, { method: "POST", body }).catch(() => {}));
  }

  // ------------------------------------------------------------ outputs
  // Where the master and the headphones go:
  //   "stereo": master only, on the chosen device (laptop, interface)
  //   "4ch":    master on outputs 1/2, headphones on 3/4. Controllers with a
  //             built-in sound card (DDJ-400, Mixon 8 Pro...) and 4-out interfaces
  //   "split":  master in mono on the left, headphones in mono on the right,
  //             for a Y-cable on a stereo laptop output
  // Returns the mode it could actually use (4ch needs a 4-output device).
  route(mode) {
    const c = this.ctx;
    this.outMode = mode = mode || "stereo";
    if (!c || !this.limiter) return mode;
    const dest = c.destination;
    if (mode === "4ch" && dest.maxChannelCount < 4) mode = "stereo";
    for (const n of [this.limiter, this.phones, this.outMerger, this.monoL, this.monoR]) { try { n && n.disconnect(); } catch (e) { /* not connected */ } }
    this.limiter.connect(this.mMeter);
    if (this.recNode) this.limiter.connect(this.recNode); // the mix recorder
    this.limiter.connect(this.mainToPhones).connect(this.phones);
    this.outMerger = this.monoL = this.monoR = null;
    dest.channelInterpretation = mode === "stereo" ? "speakers" : "discrete";
    dest.channelCountMode = "explicit";
    dest.channelCount = mode === "4ch" ? 4 : 2;
    if (mode === "stereo") {
      this.limiter.connect(dest);
    } else if (mode === "4ch") {
      const sMain = c.createChannelSplitter(2), sPh = c.createChannelSplitter(2), mg = c.createChannelMerger(4);
      this.limiter.connect(sMain); this.phones.connect(sPh);
      sMain.connect(mg, 0, 0); sMain.connect(mg, 1, 1); sPh.connect(mg, 0, 2); sPh.connect(mg, 1, 3);
      mg.connect(dest); this.outMerger = mg;
    } else {
      const mono = () => { const g = c.createGain(); g.channelCount = 1; g.channelCountMode = "explicit"; g.channelInterpretation = "speakers"; return g; };
      const mg = c.createChannelMerger(2);
      this.monoL = mono(); this.monoR = mono();
      this.limiter.connect(this.monoL).connect(mg, 0, 0);
      this.phones.connect(this.monoR).connect(mg, 0, 1);
      mg.connect(dest); this.outMerger = mg;
    }
    this.outActual = mode;
    return mode;
  }
  outputChannels() { return this.ctx ? this.ctx.destination.maxChannelCount : 0; }
  async setOutputDevice(id) {
    await this.start();
    if (!this.ctx.setSinkId) throw new Error("this browser can't pick an output device; change it in your sound settings");
    await this.ctx.setSinkId(id || "");
    return this.route(this.outMode);
  }

  // ------------------------------------------------------------ controls
  set(deck, name, value) {
    this.cancelFade(deck, name);
    if (this.automix) this.automix.tl.manual(deck, name); // the DJ's hands win over a running transition
    this.setRaw(deck, name, value);
  }
  setRaw(deck, name, value) {
    if (deck == null) {
      if (name in this.g) { this.g[name] = value; this.applyGlobal(); }
      return;
    }
    this.decks[deck]?.set(name, value);
  }
  press(deck, name, down) { if (deck == null) return; this.decks[deck]?.press(name, down); }
  playAt(deck, delaySec) { this.cancelFade(deck, "play"); this.decks[deck]?.playAt(delaySec); }
  touch(deck, down) { this.held[deck] = down; this.decks[deck]?.touch(down); }
  jog(deck, ticks) { this.decks[deck]?.jog(ticks); }

  // shape "ep": equal-power (sine) curve, for levels crossfading between two
  // tracks, so the sum stays even instead of dipping or bunching up at the end.
  fade(deck, name, target, ms, delay, shape) {
    this.cancelFade(deck, name);
    const key = `${deck}:${name}`;
    const startAt = performance.now() + (delay || 0);
    const job = { deck, name, target, ms, startAt, from: null, shape: shape || null };
    this.fades.set(key, job);
  }
  prepareStems(deck) { this.decks[deck]?.checkStems(true); }
  cancelFade(deck, name) { this.fades.delete(`${deck}:${name}`); }
  panic() { this.fades.clear(); if (this.automix) { this.automix.tl.clear(); this.automix.on = false; } if (this.g.xf_curve) this.setRaw(null, "xf_curve", 0); }
  runFades() {
    const now = performance.now();
    for (const [key, f] of this.fades) {
      if (now < f.startAt) continue;
      if (f.from == null) f.from = this.read(f.deck, f.name);
      let p = f.ms > 0 ? Math.min(1, (now - f.startAt) / f.ms) : 1;
      if (f.shape === "ep") p = f.target >= f.from ? Math.sin(p * Math.PI / 2) : 1 - Math.cos(p * Math.PI / 2);
      const isSwitch = ["play", "sync", "kill_low", "kill_mid", "kill_high", "fx1", "fx2", "pfl"].includes(f.name);
      this.setRaw(f.deck, f.name, isSwitch ? (p >= 1 ? f.target : f.from) : f.from + (f.target - f.from) * p);
      if (p >= 1) this.fades.delete(key);
    }
  }
  read(deck, name) { return deck == null ? this.g[name] ?? 0 : this.decks[deck].v[name] ?? 0; }

  // --------------------------------------------------------------- sync
  // The leader is the other deck. SYNC on a stopped deck sets its tempo at
  // once and lines up the beat when it starts. SYNC on a playing deck eases
  // in like a DJ riding the pitch: the tempo glides over about a second, then
  // the beats are pulled together with a small, temporary speed nudge (a
  // quick crossfaded hop first if they're far apart). After that it stays
  // locked, tempo and beat.
  leaderFor(d) { const o = this.decks[d.n === 1 ? 2 : 1]; return o.v.loaded && o.v.file_bpm ? o : null; }
  syncDeck(d) {
    const o = this.leaderFor(d);
    if (!o || !d.v.file_bpm) { d.v.sync = 0; return; }
    d.syncFresh = true; d.syncSince = performance.now();
    if (!d.v.play) { this.matchTempo(d, o); return; }
    // playing: keepSync() glides it in, frame by frame
  }
  syncTarget(d, o) {
    let target = o.v.bpm;
    // half/double time if that's closer
    for (const m of [0.5, 2]) if (Math.abs(target * m - d.v.file_bpm) < Math.abs(target - d.v.file_bpm)) target *= m;
    const want = target / d.v.file_bpm / ((1 + d.bend + d.nudge) || 1) - 1;
    if (Math.abs(want) > d.v.rate_range) d.v.rate_range = Math.abs(want) > 0.16 ? 0.5 : 0.16;
    return Math.max(-1, Math.min(1, want / d.v.rate_range));
  }
  matchTempo(d, o) { d.v.rate = this.syncTarget(d, o); d.syncBend = 0; d.sendTempo(); }
  // both decks' playheads at the same audio-clock instant
  posNow(x, t) { return t != null && x.posT != null ? x.pos + (t - x.posT) * x.sr * (x.rateNow || 0) : x.pos; }
  phaseError(d, o) {
    if (!d.beatFrames || !o.beatFrames) return null;
    // only lock beats when they line up 1:1 (not half/double time)
    const m = (o.beatFrames / o.tempo()) / (d.beatFrames / d.tempo());
    if (Math.abs(m - 1) > 0.1) return null;
    const t = this.audioNow();
    const ph = (x) => (((this.posNow(x, t) - x.offset * x.sr) / x.beatFrames) % 1 + 1) % 1;
    let e = ph(o) - ph(d);
    if (e > 0.5) e -= 1; if (e < -0.5) e += 1;
    return e; // in beats; positive = this deck is behind
  }
  alignPhase(d, delaySec = 0) {
    const o = this.leaderFor(d);
    if (!o || !o.v.play || !d.beatFrames || !o.beatFrames) return;
    const t = this.audioNow();
    let oPos = t != null ? this.posNow(o, t) : o.pos + Math.max(0, performance.now() - (o.posAt || 0)) / 1000 * o.sr * (o.rateNow || o.tempo());
    oPos += delaySec * o.sr * (o.rateNow || o.tempo()); // where the leader will be when this deck starts
    const ph = (x, pos) => (((pos - x.offset * x.sr) / x.beatFrames) % 1 + 1) % 1;
    let diff = ph(o, oPos) - ph(d, d.pos);
    if (diff > 0.5) diff -= 1; if (diff < -0.5) diff += 1;
    // PHRASE: line up the place in the phrase too (up to 16 beats either way),
    // so both tracks reach their next phrase, and their next section, together
    if (d.v.phrase_sync && d.structure && o.structure) {
      const span = (x) => x.structure.phraseBars * 4;
      const inPhrase = (x, pos) => {
        const st = x.structure, beat = st.barSec / 4, origin = st.downbeat + st.phraseBar * st.barSec;
        return ((((pos / x.sr - origin) / beat) % span(x)) + span(x)) % span(x);
      };
      let dd = inPhrase(o, oPos) - inPhrase(d, d.pos);
      const P = span(d);
      if (dd > P / 2) dd -= P; if (dd <= -P / 2) dd += P;
      // can't go back before the track starts: going forward a whole phrase
      // instead would skip the intro and drop the full track in, so then
      // just line up the beat (unless it's only a couple of bars)
      if (d.pos + dd * d.beatFrames < 0) dd = dd + P <= 8 ? dd + P : null;
      if (dd != null) diff = dd;
    }
    // a stopped deck spins up over ~250 frames (the worklet's start ramp); start that far ahead
    const spinUp = d.v.play && Math.abs(d.rateNow || 0) < 0.5 ? 250 * d.tempo() : 0;
    d.seek(d.pos + diff * d.beatFrames + spinUp);
  }
  keepSync(d, dt) {
    const o = this.leaderFor(d);
    if (!o) { d.v.sync_locked = 0; return; }
    // both synced: whoever pressed SYNC first leads
    if (o.v.sync && (o.syncSince || 0) > (d.syncSince || 0)) { d.v.sync_locked = 1; if (d.syncBend) { d.syncBend = 0; d.sendTempo(); } return; }
    const target = this.syncTarget(d, o);
    if (!d.v.play) { if (Math.abs(target - d.v.rate) > 1e-4) this.matchTempo(d, o); d.v.sync_locked = 0; return; }
    // 1) tempo: glide toward the leader (~0.35 s time constant)
    const gap = target - d.v.rate;
    d.v.rate = Math.abs(gap) < 2e-4 ? target : d.v.rate + gap * Math.min(1, dt / 0.35);
    const tempoOk = Math.abs(gap) < 0.01;
    // 2) beats: once the tempo is close and both are playing
    let bend = 0, e = null;
    if (tempoOk && o.v.play && Math.abs(d.rateNow || 0) > 0.5 && Math.abs(o.rateNow || 0) > 0.5 && !this.held[d.n]) {
      e = this.phaseError(d, o);
      if (e != null) {
        if (d.syncFresh && Math.abs(e) > 0.2 && !d.pendingJump) {
          // far out: hop by the error with a short crossfade, then fine-tune
          d.post({ jump: { to: this.posNow(d, this.audioNow()) + e * d.beatFrames, at: -1, xfade: Math.round(d.sr * 0.06) } });
          d.syncFresh = false;
        } else if (Math.abs(e) > 0.004) {
          const beatSec = 60 / (d.v.file_bpm * d.tempo());
          bend = Math.max(-0.03, Math.min(0.03, e * beatSec / 0.6));
        }
        if (Math.abs(e) < 0.2) d.syncFresh = false;
      }
    }
    d.syncBend += (bend - d.syncBend) * Math.min(1, dt / 0.08);
    if (Math.abs(d.syncBend) < 1e-5) d.syncBend = 0;
    d.v.sync_locked = tempoOk && e != null && Math.abs(e) < 0.02 ? 1 : 0;
    d.sendTempo();
  }
  // Key match: move this deck by the fewest semitones (up to 2) so its key
  // sits with the leader's: same key, one step round the Camelot wheel, or
  // its relative major/minor.
  matchKey(d) {
    const o = this.leaderFor(d);
    if (!o || !d.trackKey() || !o.trackKey()) { d.v.key_shift = 0; return; }
    const theirs = o.heardKey();
    let best = 0;
    // at most 2 semitones: further than that and the shift itself is audible
    for (const s of [0, 1, -1, 2, -2]) {
      if (keyCompatible(camelotShift(d.trackKey(), s), theirs)) { best = s; break; }
    }
    if (best !== d.v.key_shift) { d.v.key_shift = best; d.sendPitch(); }
  }

  // ------------------------------------------------------------ library
  async loadPath(deck, path, meta) {
    await this.start();
    return this.decks[deck].load(path, meta);
  }
  loadSelected(deck) {
    if (!this.selected) return;
    const s = this.selected;
    this.loadPath(deck, s.path, s).catch((e) => this.onError && this.onError(`Couldn't load ${s.title}: ${e.message}`));
  }

  tick() {
    if (!this.live) return;
    const now = performance.now();
    this.dt = Math.min(0.1, (now - (this._lastTick || now)) / 1000); this._lastTick = now;
    if (this.automix) this.automix.tick();
    this.runFades();
    this.decks[1].tick(); this.decks[2].tick();
    if ((this._fxClk = (this._fxClk || 0) + 1) % 6 === 0) this.syncFxClock();
    for (const n of [1, 2]) { const d = this.decks[n], o = this.decks[3 - n]; d.v.leader = o.v.sync && o.v.loaded && d.v.loaded && (!d.v.sync || (d.syncSince || 0) < (o.syncSince || 0)) ? 1 : 0; }
    this.mMeter.getFloatTimeDomainData(this.mBuf);
    let s = 0, pk = 0; for (const x of this.mBuf) { s += x * x; pk = Math.max(pk, Math.abs(x)); }
    const lvl = Math.min(1, Math.sqrt(s / this.mBuf.length) * 2.6);
    this.g.vu_left = Math.max(lvl, this.g.vu_left * 0.86);
    this.g.vu_right = Math.max(Math.min(1, lvl * 0.98), this.g.vu_right * 0.86);
  }

  // The audio clock now, as heard at the speakers (null before audio starts).
  audioNow() {
    const c = this.ctx;
    if (!c || c.state !== "running") return null;
    const now = performance.now();
    if (this._atFrame === now) return this._at;
    let t = c.currentTime;
    if (c.getOutputTimestamp) {
      const ts = c.getOutputTimestamp();
      if (ts.contextTime > 0 && ts.performanceTime > 0) t = ts.contextTime + (now - ts.performanceTime) / 1000;
    }
    this._atFrame = now; this._at = t;
    return t;
  }

  snapshot() {
    const decks = {};
    for (const n of [1, 2]) {
      const d = this.decks[n];
      const w = d.v.loaded ? d.where() : null;
      decks[n] = Object.assign({}, d.v, { track: d.track, key_name: d.keyName, track_key: d.trackKey(), heard_key: d.heardKey(), offset: d.offset, stem_state: d.stemState, ghost: d.ghost >= 0 && d.frames ? d.ghost / d.frames : -1,
        section: w?.section?.name || "", next_section: w?.next?.name || "", structure: d.structureSummary, lufs: d.structure?.loudness?.lufs ?? null, energy: d.structure ? d.energy : null,
        pending_section: d.pendingJump?.section ?? -1, edit_queue: d.editQueue.map((q) => q.i), cue_names: Object.assign({}, d.cueNames) });
    }
    return { decks, global: Object.assign({}, this.g) };
  }
}

// Camelot wheel neighbours: same number, +/-1 number, or the relative major/minor.
function keyCompatible(a, b) {
  const pa = /^(\d{1,2})([AB])$/.exec(a || ""), pb = /^(\d{1,2})([AB])$/.exec(b || "");
  if (!pa || !pb) return false;
  const na = +pa[1], nb = +pb[1], d = Math.min((na - nb + 12) % 12, (nb - na + 12) % 12);
  return pa[2] === pb[2] ? d <= 1 : d === 0;
}

// Move a Camelot key by some semitones. Major nB: pitch class 11 + 7(n-1);
// minor nA is the relative minor, 3 semitones below. 7 is its own inverse
// mod 12, so the way back is the same multiply.
function camelotShift(key, semis) {
  const m = /^(\d{1,2})([AB])$/.exec(key || "");
  if (!m) return key || "";
  if (!semis) return key;
  const n = +m[1], minor = m[2] === "A";
  const majPc = (11 + 7 * (n - 1)) % 12;
  const pc = ((minor ? majPc - 3 : majPc) + semis + 1200) % 12;
  const maj2 = minor ? (pc + 3) % 12 : pc;
  return String((((maj2 - 11) * 7) % 12 + 12) % 12 + 1) + m[2];
}

function impulse(ctx, secs) {
  const len = Math.floor(ctx.sampleRate * secs), buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3.2);
  }
  return buf;
}

function saveTrackData(path, data) {
  if (!path) return;
  fetch("/api/trackdata", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, data }) }).catch(() => {});
}

window.NeonEngine = Engine;
window.neonKeyCompatible = keyCompatible;
window.neonCamelotShift = camelotShift;
