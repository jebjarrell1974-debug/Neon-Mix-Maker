// node --test spike/tests/js
const test = require("node:test");
const assert = require("node:assert/strict");
const A = require("../../neonmix/gui/static/automix.js");

// a seeded random source, so picks are repeatable
function rng(seed = 7) { let s = seed; return () => ((s = (s * 16807) % 2147483647) / 2147483647); }

// Synthetic analysis at 120 BPM (2 s bars), 150 bins/s. Sections in bars:
// 0-1 silence, 2-17 intro without bass, 18-113 full, 114-129 outro without bass.
function track({ bars = 130, silent = 2, intro = 16, outro = 16, bpm = 120 } = {}) {
  const pps = 150, barSec = 240 / bpm, n = Math.ceil(bars * barSec * pps);
  const amp = new Float32Array(n), low = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const bar = Math.floor(i / pps / barSec);
    if (bar < silent) continue;
    amp[i] = 0.8;
    low[i] = bar < silent + intro || bar >= bars - outro ? 0.05 : 0.7;
  }
  return { bpm, offset: 0, duration: bars * barSec, pps, amp, low };
}

test("every style plans valid moves that end on the incoming side", () => {
  for (const id of A.STYLE_IDS) {
    for (const bars of [4, 8, 16, 32]) {
      const p = A.plan(id, bars * 4);
      assert.ok(p.beats > 0 && p.inStart >= 0 && p.inStart <= p.beats, id);
      for (const s of p.steps) {
        assert.ok(s.at >= 0 && s.at <= p.beats, `${id} step at ${s.at}`);
        if (!s.press) assert.ok(s.at + s.over <= p.beats + 1e-9, `${id} ${s.name} runs past the end`);
      }
      const xs = p.steps.filter((s) => s.who === "x");
      assert.equal(xs[xs.length - 1].to, 1, `${id} ends on the incoming side`);
      // stems the incoming deck mutes come back up by the end
      const last = {};
      for (const s of p.steps) if (s.who === "in" && s.name?.startsWith("stem_")) last[s.name] = s.to;
      for (const [k, v] of Object.entries(last)) assert.equal(v, 1, `${id} leaves incoming ${k} at ${v}`);
    }
  }
});

test("stem styles fall back without stems; others stay", () => {
  assert.equal(A.resolveStyle("vocal_swap", false), "bass_swap");
  assert.equal(A.resolveStyle("acapella_out", false), "filter");
  assert.equal(A.resolveStyle("vocal_swap", true), "vocal_swap");
  assert.equal(A.resolveStyle("echo_out", false), "echo_out");
  assert.throws(() => A.resolveStyle("wobble", true));
});

test("tracks from services that forbid stems never get stem transitions", () => {
  assert.equal(A.stemsAllowed({ source: "spotify" }), false);
  assert.equal(A.stemsAllowed({ stems_allowed: false }), false);
  assert.equal(A.stemsAllowed({ path: "/m/a.flac" }), true);
  assert.equal(A.stemsAllowed(null), false);
});

test("mix points: skip silence, find the intro and outro, mix out on a phrase", () => {
  const p = A.mixPoints(track());
  assert.equal(p.inAt, 4);            // bar 2, after 2 bars of silence
  assert.equal(p.introBars, 16);
  assert.equal(p.outroBars, 16);
  assert.equal(p.bars, 16);
  assert.equal(p.outAt, 114 * 2);     // bar 114: 112 bars after the first sound, a phrase line, the outro start
});

test("mix points: a short outro still leaves room for the transition", () => {
  const p = A.mixPoints(track({ outro: 2 }));
  assert.ok(p.outAt + p.bars * 2 <= 130 * 2, "transition fits before the end");
  assert.equal((p.outAt / 2 - 2) % 1, 0, "on a bar line");
});

test("mix points: a fixed length is honoured", () => {
  const p = A.mixPoints(track(), 32);
  assert.equal(p.bars, 32);
  assert.ok(p.outAt + 64 <= 260);
});

test("mix points without analysis fall back to the end of the track", () => {
  const p = A.mixPoints({ bpm: 0, duration: 200 });
  assert.ok(p.outAt > 150 && p.outAt < 200);
});

test("shuffle never repeats the last two and only uses enabled styles", () => {
  const r = rng();
  const enabled = ["blend", "bass_swap", "filter", "echo_out"];
  const recent = [];
  for (let i = 0; i < 50; i++) {
    const s = A.choose("random", enabled, { stemsOk: true, recent }, r);
    assert.ok(enabled.includes(s));
    assert.ok(!recent.slice(-2).includes(s), `${s} repeated`);
    recent.push(s);
  }
  assert.equal(new Set(recent).size, 4, "uses every enabled style");
});

test("without stems, picks only non-stem styles", () => {
  const r = rng(3);
  for (let i = 0; i < 40; i++) assert.ok(!A.STYLES[A.choose("random", A.STYLE_IDS, { stemsOk: false }, r)].stems);
  // only stem styles enabled: their fallbacks run
  const s = A.choose("random", ["vocal_swap"], { stemsOk: false }, r);
  assert.equal(s, "bass_swap");
});

test("smart: far-apart tempos get a quick drop, clashing vocals get a vocal swap", () => {
  const r = rng(11), count = (ctx) => {
    const c = {};
    for (let i = 0; i < 300; i++) { const s = A.choose("smart", A.STYLE_IDS, ctx, r); c[s] = (c[s] || 0) + 1; }
    return c;
  };
  const far = count({ stemsOk: true, bpmGap: 0.15 });
  const quick = Object.entries(far).filter(([id]) => A.STYLES[id].short).reduce((a, [, n]) => a + n, 0);
  assert.ok(quick > 240, `quick drops ${quick}/300`);
  const clash = count({ stemsOk: true, vocalsOut: 1, vocalsIn: 1 });
  const top = Object.entries(clash).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([id]) => id);
  assert.ok(top.includes("vocal_swap") || top.includes("acapella_out"), JSON.stringify(clash));
});

test("next track: unplayed, tempo within reach, compatible key first", () => {
  const rows = [
    { path: "a", bpm: 124, key: "8A" },
    { path: "b", bpm: 150, key: "8A" },
    { path: "c", bpm: 125, key: "3B" },
    { path: "d", bpm: 123, key: "9A" },
  ];
  assert.equal(A.pickNext(rows, { path: "a", bpm: 124, key: "8A" }, new Set(["a"])).path, "d");
  assert.equal(A.pickNext(rows, { bpm: 62, key: "12B" }, new Set()).path, "a"); // half time counts
  assert.equal(A.pickNext(rows, {}, new Set(["a", "b", "c", "d"])), null);
});

// ---------------------------------------------------------------- engine
// A stand-in engine: records every move, lets time be driven by hand.
function fakeEngine() {
  const deck = (n, over) => Object.assign({
    n, sr: 1000, pos: 0, frames: 260000, offset: 0, loading: false, cuePoint: 0, keyName: "8A",
    path: `/m/${n}.mp3`, track: { title: `T${n}`, path: `/m/${n}.mp3` },
    peaks: (() => { const t = track(); return { amp: t.amp, low: t.low, pps: t.pps }; })(),
    stemPeaks: null,
    v: { play: 0, loaded: 1, bpm: 120, file_bpm: 120, duration: 260, volume: 1, stems_ready: 0, loop_on: 0,
      stem_vocals: 1, stem_drums: 1, stem_bass: 1, stem_melody: 1 },
    tempo() { return 1; },
    get beatFrames() { return this.sr * 60 / this.v.file_bpm; },
    seek(f) { this.pos = f; log.push(["seek", n, f]); },
    loopOff() { this.v.loop_on = 0; },
  }, over);
  const log = [];
  const E = {
    log, decks: { 1: deck(1), 2: deck(2) }, g: { crossfader: -1 },
    setRaw(d, name, v) { log.push(["set", d, name, v]); if (d == null) this.g[name] = v; else this.decks[d].v[name] = v; },
    fade(d, name, v, ms, delay) { log.push(["fade", d, name, v, Math.round(ms)]); },
    cancelFade() {},
    press(d, name, down) { if (down) log.push(["press", d, name]); },
    prepareStems() {},
    loadPath(n, path, meta) { const d = this.decks[n]; d.path = path; d.track = meta; d.v.loaded = 1; d.v.play = 0; d.pos = 0; return Promise.resolve(); },
  };
  return E;
}

test("timeline: a vocal swap runs its moves on the beat and tidies up", () => {
  const E = fakeEngine();
  E.decks[1].v.play = 1;
  E.decks[1].v.stems_ready = 1; E.decks[2].v.stems_ready = 1;
  const tl = new A.Timeline(E);
  const realNow = performance.now;
  let now = 1000; performance.now = () => now;
  try {
    let done = null;
    const a = tl.start(1, 2, "vocal_swap", 8, 0, { done: (s) => { done = s; } });
    assert.equal(a.style, "vocal_swap");
    // set up straight away: incoming synced, quantized, instrumental without bass
    assert.ok(E.log.some((x) => x[0] === "set" && x[1] === 2 && x[2] === "sync" && x[3] === 1));
    assert.equal(E.decks[2].v.stem_vocals, 0);
    assert.equal(E.decks[2].v.stem_bass, 0);
    tl.tick(now);
    assert.ok(E.log.some((x) => x[0] === "set" && x[1] === 2 && x[2] === "play" && x[3] === 1), "incoming starts on beat 0");
    // dipless: both decks at full in the middle, the stems do the fading
    assert.equal(E.g.xf_curve, 1);
    assert.ok(E.log.some((x) => x[0] === "set" && x[1] == null && x[2] === "crossfader" && x[3] === 0), "crossfader to centre");
    assert.equal(E.decks[2].v.stem_drums, 0, "incoming stems start silent");
    now += 16 * 500; tl.tick(now); // halfway: 16 beats at 120 BPM
    assert.ok(E.log.some((x) => x[0] === "fade" && x[1] === 1 && x[2] === "stem_vocals" && x[3] === 0));
    assert.ok(!E.log.some((x) => x[0] === "fade" && x[1] === 2 && x[2] === "stem_vocals"), "incoming vocals wait for the outgoing ones to leave");
    now += 2 * 500; tl.tick(now);
    assert.ok(E.log.some((x) => x[0] === "fade" && x[1] === 2 && x[2] === "stem_vocals" && x[3] === 1));
    now += 15 * 500; tl.tick(now); // past the end
    assert.equal(E.g.xf_curve, 0, "crossfader curve restored");
    assert.equal(done, "vocal_swap");
    assert.equal(E.decks[1].v.play, 0);
    assert.equal(E.decks[1].v.stem_vocals, 1, "outgoing deck reset for its next track");
    assert.equal(E.decks[2].v.sync, 0, "incoming keeps its tempo, unlinked");
    assert.ok(!tl.busy);
  } finally { performance.now = realNow; }
});

test("timeline: without stems a vocal swap becomes a bass swap", () => {
  const E = fakeEngine();
  E.decks[1].v.play = 1;
  const a = new A.Timeline(E).start(1, 2, "vocal_swap", 16, 0);
  assert.equal(a.style, "bass_swap");
  assert.equal(a.fellBack, true);
  assert.equal(E.decks[2].v.eq_low, -1);
});

test("timeline: the DJ moving the crossfader drops the queued crossfader moves", () => {
  const E = fakeEngine();
  E.decks[1].v.play = 1;
  const tl = new A.Timeline(E);
  tl.start(1, 2, "bass_swap", 16, 0);
  const before = tl.steps.filter((s) => s.name === "crossfader").length;
  assert.ok(before >= 2);
  tl.manual(null, "crossfader");
  assert.equal(tl.steps.filter((s) => s.name === "crossfader").length, 0);
  assert.ok(tl.steps.some((s) => s.name === "eq_low"), "other moves carry on");
});

test("auto mix: loads the next track, waits for the mix-out point, then mixes", async () => {
  const E = fakeEngine();
  const rows = [{ path: "/m/next.mp3", title: "Next", bpm: 121, key: "8A" }];
  E.decks[1].v.play = 1; E.decks[2].v.loaded = 0; E.decks[2].path = null;
  const am = new A.AutoMix(E, { listRows: () => rows });
  E.automix = am;
  am.command({ op: "settings", mode: "fixed:echo_out" });
  am.on = true;
  am.tick();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(E.decks[2].path, "/m/next.mp3");
  assert.ok(E.log.some((x) => x[0] === "seek" && x[1] === 2 && x[2] === 4000), "cued to its first bar with sound");
  am.tick();
  assert.ok(!am.tl.busy, "too early to mix");
  E.decks[1].pos = 227.9 * 1000; // just before bar 114 (228 s)
  am.tick();
  assert.ok(am.tl.busy);
  assert.equal(am.tl.active.style, "echo_out");
  assert.equal(am.status().mixing.style, "echo_out");
});

test("auto mix: a one-off next transition wins once, then the mode picks again", () => {
  const E = fakeEngine();
  E.decks[1].v.play = 1;
  const am = new A.AutoMix(E, {});
  am.command({ op: "settings", mode: "fixed:blend" });
  am.command({ op: "next", style: "cut", bars: 8 });
  assert.deepEqual(am.pick(1, 2), { style: "cut", bars: 8 });
  assert.equal(am.pick(1, 2).style, "blend");
});

test("auto mix: queue order, next jumps the line, clear", () => {
  const am = new A.AutoMix(fakeEngine(), {});
  am.command({ op: "queue", path: "/a", meta: { title: "A" } });
  am.command({ op: "queue", path: "/b", meta: { title: "B" } });
  am.command({ op: "queue", path: "/c", meta: { title: "C" }, at: "next" });
  assert.deepEqual(am.queue.map((t) => t.path), ["/c", "/a", "/b"]);
  assert.equal(am.nextTrack(1).path, "/c");
  am.command({ op: "clear_queue" });
  assert.equal(am.queue.length, 0);
});

// Levels over a plan, beat by beat (linear between steps is enough to see
// what overlaps). Returns fn(who, name, beat) -> value.
function levels(p, start) {
  return (who, name, t) => {
    let v = start[`${who}:${name}`] ?? (name.startsWith("stem_") ? 1 : 0);
    for (const s of p.steps) {
      if (s.press || s.who !== who || s.name !== name || s.at > t) continue;
      const from = v;
      v = s.over && t < s.at + s.over ? from + (s.to - from) * ((t - s.at) / s.over) : s.to;
    }
    return v;
  };
}

test("stem plans sound like a DJ did them: no slams, one kick, one singer", () => {
  for (const id of A.STYLE_IDS.filter((x) => A.STYLES[x].stems)) {
    for (const bars of [8, 16, 32]) {
      const p = A.plan(id, bars * 4), L = p.beats;
      const lv = levels(p, {});
      const t0 = p.steps.filter((s) => s.at === 0 && s.who === "in" && !s.over && s.name.startsWith("stem_"));
      if (p.dipless) {
        assert.ok(t0.every((s) => s.to === 0), `${id}: incoming stems start silent`);
        assert.ok(p.steps.filter((s) => s.who === "x").every((s) => !s.over), `${id}: dipless crossfader moves are instant`);
      }
      for (let t = 0; t <= L; t += 0.25) {
        const xin = p.dipless ? (t < L ? 1 : 1) : Math.min(1, 2 * lv("x", "crossfader", t));
        const xout = p.dipless ? (t < L ? 1 : 0) : Math.min(1, 2 - 2 * lv("x", "crossfader", t));
        const vOut = lv("out", "stem_vocals", t) * xout, vIn = lv("in", "stem_vocals", t) * xin;
        if (A.STYLES[id].label !== "Clean bass swap") assert.ok(!(vOut > 0.05 && vIn > 0.05), `${id} ${bars}: two vocals at beat ${t}`);
        // a kick on both decks: outgoing drums up and incoming drums up with their low end
        const kOut = lv("out", "stem_drums", t) * xout, kIn = lv("in", "stem_drums", t) * xin * (lv("in", "eq_low", t) > -0.5 ? 1 : 0);
        assert.ok(!(kOut > 0.05 && kIn > 0.05) || p.steps.some((s) => s.name === "eq_low" && s.who === "in" && s.over === 1 && t >= s.at && t <= s.at + 1),
          `${id} ${bars}: two kicks at beat ${t}`);
        const bOut = lv("out", "stem_bass", t), bIn = lv("in", "stem_bass", t);
        assert.ok(!(bOut > 0.05 && bIn > 0.05) || p.steps.some((s) => s.name === "stem_bass" && s.over === 1 && t >= s.at && t <= s.at + 1), `${id} ${bars}: two basslines at beat ${t}`);
      }
      // nothing but the kick and bass trades is faster than a bar
      for (const s of p.steps) if (s.over && s.name.startsWith("stem_") && s.name !== "stem_bass" && !(s.name === "stem_drums" && s.who === "out" && s.over === 1)) {
        assert.ok(s.over >= 2, `${id} ${bars}: ${s.who} ${s.name} fades in ${s.over} beats`);
      }
      assert.ok(p.steps.filter((s) => s.name?.startsWith("stem_") && s.over).every((s) => s.shape === "ep"), `${id}: stem fades are equal-power`);
      assert.ok(L >= 32, `${id}: at least 8 bars`);
    }
  }
});

test("loudness match: the incoming track plays as loud as the outgoing one", () => {
  assert.equal(A.matchGain(-8, 0, -12), 0.333);      // quieter track turned up 4 dB
  assert.equal(A.matchGain(-10, 0.25, -7), 0);          // outgoing already +3: incoming -3 +3 = 0
  assert.equal(A.matchGain(-6, 0, -30), 1);             // capped at the knob's +12 dB
  assert.equal(A.matchGain(null, 0, -9), null);
  assert.equal(A.matchGain(-70, 0, -9), null);           // silence isn't a loudness
});

test("timeline: matches loudness unless the DJ set the gain, and leaves the curve alone for EQ styles", () => {
  const E = fakeEngine();
  E.decks[1].v.play = 1; E.decks[1].v.gain = 0; E.decks[2].v.gain = 0;
  E.decks[1].structure = { loudness: { lufs: -8 } }; E.decks[2].structure = { loudness: { lufs: -11 } };
  const tl = new A.Timeline(E);
  tl.start(1, 2, "bass_swap", 16, 0);
  assert.equal(E.decks[2].v.gain, 0.25);
  assert.ok(!E.g.xf_curve);
  // the DJ turns it down by hand: next time it stays
  tl.clear(); E.decks[2].v.gain = -0.1;
  tl.start(1, 2, "bass_swap", 16, 0);
  assert.equal(E.decks[2].v.gain, -0.1);
});

test("timeline: auto mix eases the new track back to its own tempo once it's alone", () => {
  const E = fakeEngine();
  E.decks[1].v.play = 1; E.decks[2].v.rate = 0.5; E.decks[2].v.rate_range = 0.08;
  const tl = new A.Timeline(E);
  const realNow = performance.now; let now = 1000; performance.now = () => now;
  try {
    tl.start(1, 2, "blend", 8, 0, { glide: true });
    now += 40 * 500; tl.tick(now);
    assert.ok(E.log.some((x) => x[0] === "fade" && x[1] === 2 && x[2] === "rate" && x[3] === 0 && x[4] === 64 * 500));
  } finally { performance.now = realNow; }
});

test("pick: no stem transition squeezed into fewer than 8 bars; clashing keys avoid long melodic blends", () => {
  const E = fakeEngine();
  E.decks[1].v.play = 1;
  E.decks[1].v.stems_ready = 1; E.decks[2].v.stems_ready = 1;
  const am = new A.AutoMix(E);
  am.mode = "fixed"; am.fixed = "stem_fade"; am.bars = 4;
  assert.equal(am.pick(1, 2).style, "blend");
  am.bars = 8;
  assert.equal(am.pick(1, 2).style, "stem_fade");
  const n = { clash: {}, ok: {} };
  for (const [k, clash] of [["clash", true], ["ok", false]]) {
    const r = rng(3);
    for (let i = 0; i < 400; i++) { const id = A.choose("smart", null, { stemsOk: true, keyClash: clash, introBars: 16 }, r); n[k][id] = (n[k][id] || 0) + 1; }
  }
  assert.ok((n.clash.stem_fade || 0) < (n.ok.stem_fade || 0) / 2);
  assert.ok((n.clash.drum_swap || 0) > (n.ok.drum_swap || 0));
});

test("mix points: with a phrase grid the next track starts on a phrase line", () => {
  // sound from bar 3, phrases on bars 2, 10, ...: back to bar 2 (a 1-bar pickup)
  const t = track({ silent: 3 });
  const st = { sections: [{ type: "intro", bar: 0, bars: 19 }, { type: "outro", bar: 114, bars: 16 }], barSec: 2, downbeat: 0, phraseBar: 2, source: "neon" };
  assert.equal(A.mixPoints(Object.assign({}, t, { structure: st })).inAt, 4);
  // sound from bar 9: one bar before the next phrase, so on to bar 10
  const t2 = track({ silent: 9 });
  assert.equal(A.mixPoints(Object.assign({}, t2, { structure: st })).inAt, 20);
  // sound from bar 6, mid-phrase: start there rather than skip into the track
  const t3 = track({ silent: 6 });
  assert.equal(A.mixPoints(Object.assign({}, t3, { structure: st })).inAt, 12);
  // the phrase grid starts a bar after the sound: don't skip the intro for it
  const t4 = track({ silent: 0 });
  assert.equal(A.mixPoints(Object.assign({}, t4, { structure: Object.assign({}, st, { phraseBar: 7 }) })).inAt, 0);
});
