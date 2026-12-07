// NEON MIX MAKER auto mix: plays a queue (or the open library list) by itself,
// mixing each track into the next on the beat with a transition it picks.
//
// Three parts:
//  - pure planning: where to mix out of and into a track (from the waveform
//    analysis and the beat grid), which transition to use, and the timeline of
//    control moves each transition makes, in beats. Node tests cover these.
//  - Timeline: runs those moves against the engine on the clock. The manual
//    "transition" command (from the AI or a chip) uses it too.
//  - AutoMix: the loop that loads the next track, cues it, and starts each
//    transition at the outgoing track's mix-out point.
//
// Stem transitions need stems ready on both decks, and never run on tracks
// from services that forbid stems (Spotify): those fall back to an EQ or
// filter transition with the same feel.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NeonAutoMix = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ------------------------------------------------------------ catalogue
  // stems: needs stems on both decks. fallback: what runs without them.
  // short: a quick move, fine when tempos are far apart or time is short.
  const STYLES = {
    blend:          { label: "Blend", stems: false, about: "Smooth crossfade" },
    bass_swap:      { label: "Bass swap", stems: false, about: "Crossfade with the basslines traded on the beat (EQ)" },
    filter:         { label: "Filter sweep", stems: false, about: "Outgoing thins out through a high-pass; incoming opens up from a low-pass" },
    loop_out:       { label: "Loop out", stems: false, about: "Outgoing loops its last bar while the next track fades in" },
    echo_out:       { label: "Echo out", stems: false, short: true, about: "Outgoing echoes away; the next track drops on the one" },
    cut:            { label: "Cut", stems: false, short: true, about: "Straight cut on the downbeat" },
    spinback:       { label: "Spinback", stems: false, short: true, about: "Outgoing spins back; the next track drops on the one" },
    brake:          { label: "Brake", stems: false, short: true, about: "Outgoing powers down like a turntable; the next track drops" },
    vocal_swap:     { label: "Vocal swap", stems: true, fallback: "bass_swap", about: "Instrumental of the next track under the current one, then the vocals trade places" },
    drum_swap:      { label: "Drum swap", stems: true, fallback: "bass_swap", about: "Next track's drums take over first, then its bass, melody and vocals follow" },
    acapella_out:   { label: "Acapella out", stems: true, fallback: "filter", about: "Current vocals ride alone over the next track's instrumental" },
    stem_stack:     { label: "Stem build", stems: true, fallback: "blend", about: "Next track builds in one stem at a time as the current one strips back" },
    stem_fade:      { label: "Stem fade", stems: true, fallback: "blend", about: "Every stem crossfades on its own schedule: drums first, vocals last" },
    bass_stem_swap: { label: "Clean bass swap", stems: true, fallback: "bass_swap", about: "Bass swap with the bass stems instead of EQ, so nothing else loses its low end" },
  };
  const STYLE_IDS = Object.keys(STYLES);
  const BAR_CHOICES = [4, 8, 16, 32];

  function catalog() {
    const out = {};
    for (const [id, s] of Object.entries(STYLES)) out[id] = { label: s.label, stems: !!s.stems, fallback: s.fallback || null, short: !!s.short };
    return out;
  }

  // Tracks from services that don't allow stems never get stem transitions.
  function stemsAllowed(track) {
    if (!track) return false;
    if (track.no_stems || track.stems_allowed === false) return false;
    return !/^(spotify|apple)/i.test(String(track.source || ""));
  }

  // ------------------------------------------------------- transition plans
  // A plan is { beats, inStart, steps, dipless }. Steps are timed in beats from
  // the transition start: { at, who: "out"|"in"|"x", name, to, over, shape } or
  // { at, who, press }. "x" is the crossfader as a fraction from the outgoing
  // side (0) to the incoming side (1); 0.5 is the centre. shape "ep" fades on
  // an equal-power curve.
  //
  // Stem plans run "dipless": the crossfader jumps to the centre with both
  // decks at full, and the stem levels do all the fading. The rules they keep,
  // so a stem mix sounds like a DJ did it rather than a mute button:
  //  - the incoming stems start silent and fade in (never at full on beat 0)
  //  - only one kick at a time: the incoming deck's low end stays cut while
  //    the outgoing drums play, and the kicks trade on a bar line
  //  - the basslines trade on a downbeat, quickly, never overlapping
  //  - two vocals never sing over each other: one leaves, then the other comes
  //  - every other fade is at least a bar long, on an equal-power curve
  //  - moves land on the transition's quarter and half points, which are bar
  //    and phrase lines because the transition itself starts on a phrase
  const STEMS = ["stem_vocals", "stem_drums", "stem_bass", "stem_melody"];
  const STEM_MIN_BEATS = 32; // stem transitions are at least 8 bars
  function plan(style, beats) {
    const st = STYLES[style];
    if (!st) throw new Error(`unknown transition ${style}`);
    const L = Math.max(st.stems ? STEM_MIN_BEATS : 4, beats);
    const h = L / 2, q = L / 4, e = L / 8;
    const s = [];
    const add = (at, who, name, to, over = 0, shape) => s.push(shape ? { at, who, name, to, over, shape } : { at, who, name, to, over });
    const ep = (at, who, name, to, over) => add(at, who, name, to, over, "ep");
    const press = (at, who, p) => s.push({ at, who, press: p });
    const inStems = (lvls) => STEMS.forEach((k, i) => add(0, "in", k, lvls[i]));
    // stem moves
    const xIn = (at, k, over) => ep(at, "in", k, 1, over);
    const xOut = (at, k, over) => ep(at, "out", k, 0, over);
    const xBoth = (at, k, over) => { xOut(at, k, over); xIn(at, k, over); };
    const kicksTrade = (at) => { xOut(at, "stem_drums", 1); add(at, "in", "eq_low", 0, 1); };
    const bassTrade = (at) => xBoth(at, "stem_bass", 1);
    // one voice leaves, then the other arrives: no two singers at once
    const vocalsTrade = (at, span) => { xOut(at, "stem_vocals", span / 2); xIn(at + span / 2, "stem_vocals", span / 2); };
    let inStart = 0, total = L, dipless = false;
    const stemMix = () => {
      dipless = true;
      inStems([0, 0, 0, 0]);
      add(0, "in", "eq_low", -1);
      add(0, "x", "crossfader", 0.5);
      add(L, "x", "crossfader", 1);
    };
    switch (style) {
      case "blend":
        add(0, "x", "crossfader", 1, L);
        break;
      case "bass_swap":
        add(0, "in", "eq_low", -1);
        add(0, "x", "crossfader", 0.5, h);
        add(h, "out", "eq_low", -1, 1);
        add(h, "in", "eq_low", 0, 1);
        add(h, "x", "crossfader", 1, h);
        break;
      case "filter":
        add(0, "in", "filter", -0.7);
        add(0, "out", "filter", 0.75, L);
        add(0, "in", "filter", 0, L * 0.75);
        add(0, "x", "crossfader", 1, L);
        break;
      case "loop_out":
        add(0, "out", "loop_size", 4);
        press(0, "out", "loop_auto");
        add(0, "x", "crossfader", 1, L);
        add(h, "out", "filter", 0.5, h);
        break;
      case "echo_out":
        press(0, "out", "echo_out");
        inStart = 4; total = 4;
        add(4, "x", "crossfader", 1, 0);
        break;
      case "cut":
        add(0, "x", "crossfader", 1, 0);
        total = 1;
        break;
      case "spinback":
      case "brake":
        press(0, "out", style);
        inStart = 4; total = 4;
        add(4, "x", "crossfader", 1, 0);
        break;
      case "vocal_swap":
        // the next track's instrumental rides in under the current one,
        // everything low trades at the halfway phrase, then the vocals trade
        stemMix();
        xIn(0, "stem_drums", q); xIn(0, "stem_melody", h);
        kicksTrade(h); bassTrade(h);
        vocalsTrade(h, e);
        xOut(h, "stem_melody", h);
        break;
      case "drum_swap":
        // the drums trade after one bar, then the bass, melody and vocals follow
        stemMix();
        xIn(0, "stem_drums", 4); kicksTrade(4);
        bassTrade(q);
        xBoth(h, "stem_melody", q);
        vocalsTrade(h + q, q);
        break;
      case "acapella_out":
        // the current vocals end up alone over the next track's instrumental
        stemMix();
        xIn(0, "stem_drums", q); xIn(0, "stem_melody", h); xOut(0, "stem_melody", h);
        kicksTrade(q); bassTrade(h);
        xOut(L - q, "stem_vocals", q / 2); xIn(L - q / 2, "stem_vocals", q / 2);
        break;
      case "stem_stack":
        // one stem at a time: hats and snare, then the kick, bass, melody, vocals
        stemMix();
        xIn(0, "stem_drums", q); kicksTrade(q);
        bassTrade(h);
        xBoth(h, "stem_melody", q);
        vocalsTrade(h + q, q);
        break;
      case "stem_fade":
        // every stem on its own overlapping schedule: drums first, vocals last.
        // The outgoing kick holds until the incoming one takes over, so the
        // groove never thins out halfway
        stemMix();
        xIn(0, "stem_drums", h); kicksTrade(h);
        bassTrade(h);
        xBoth(q, "stem_melody", h);
        vocalsTrade(h, h);
        break;
      case "bass_stem_swap":
        // a crossfade where the bass and the kick trade as stems on the half,
        // so the rest of both tracks keeps its low end
        inStems([1, 0, 0, 1]);
        add(0, "in", "eq_low", -1);
        xIn(0, "stem_drums", h);
        add(0, "x", "crossfader", 0.5, h);
        kicksTrade(h); bassTrade(h);
        add(h, "x", "crossfader", 1, h);
        break;
      default:
        throw new Error(`unknown transition ${style}`);
    }
    return { style, beats: total, inStart, dipless, steps: s.sort((a, b) => a.at - b.at) };
  }

  // The style that will actually run, given whether stems are usable.
  function resolveStyle(style, stemsOk) {
    const s = STYLES[style];
    if (!s) throw new Error(`unknown transition ${style}`);
    return s.stems && !stemsOk ? s.fallback : style;
  }

  // ----------------------------------------------------------- mix points
  // From the analysis (bars of bass and overall level on the beat grid):
  //  inAt   where the next track should start (first bar with sound)
  //  outAt  where to start mixing out (a phrase boundary at the outro)
  //  introBars / outroBars  how long the beat-light intro and outro are
  //  bars   a transition length that fits both (8, 16 or 32)
  // a = { bpm, offset, duration, pps, amp, low, structure? } (amp/low: Float32Arrays per bin)
  // With the song structure (structure.js), bars count from its downbeat,
  // phrases follow its phrase grid, and the intro and outro are its own
  // INTRO and OUTRO sections, so transitions start and land on real phrases.
  function barEnergy(arr, pps, offset, barSec, nBars) {
    const out = new Float32Array(Math.max(0, nBars));
    for (let k = 0; k < nBars; k++) {
      const i0 = Math.floor((offset + k * barSec) * pps), i1 = Math.min(arr.length, Math.floor((offset + (k + 1) * barSec) * pps));
      let s = 0, n = 0;
      for (let i = Math.max(0, i0); i < i1; i++) { s += arr[i]; n++; }
      out[k] = n ? s / n : 0;
    }
    return out;
  }
  function median(xs) {
    const v = Array.from(xs).filter((x) => x > 0.02).sort((a, b) => a - b);
    return v.length ? v[Math.floor(v.length / 2)] : 0;
  }
  function fitBars(n) {
    // the longest standard length that fits, at least 8
    for (const b of [32, 16, 8]) if (n >= b) return b;
    return 8;
  }
  function mixPoints(a, wantBars) {
    const dur = a.duration || 0;
    if (!a.bpm || !a.amp || !a.low || !a.pps || dur < 20) {
      const bars = wantBars || 8;
      const secs = (bars * 4 * 60) / (a.bpm || 120);
      return { inAt: 0, outAt: Math.max(0, dur - secs - 1), introBars: 0, outroBars: 0, bars, barSec: 240 / (a.bpm || 120) };
    }
    const st = a.structure && a.structure.sections && a.structure.sections.length && Math.abs(a.structure.barSec - 240 / a.bpm) < 1e-3 ? a.structure : null;
    const barSec = 240 / a.bpm, off = st ? st.downbeat : a.offset || 0;
    const nBars = Math.floor((dur - off) / barSec);
    const amp = barEnergy(a.amp, a.pps, off, barSec, nBars), low = barEnergy(a.low, a.pps, off, barSec, nBars);
    const mAmp = median(amp), mLow = median(low);
    // first bar with sound (skip silence)
    let inK = 0;
    while (inK < nBars - 1 && amp[inK] < 0.15 * mAmp) inK++;
    // with a phrase grid, start the incoming track on a phrase line when one
    // is close, so its phrases land on the outgoing track's (the mix out
    // starts on one too): back to the phrase start if the sound begins up to
    // 2 bars into it (a quiet pickup), or on 1-2 bars to the next one. Never
    // further: skipping the intro would drop the full track straight in.
    if (st) {
      const p0 = ((st.phraseBar % 8) + 8) % 8;
      const k = p0 + Math.floor((inK - p0) / 8) * 8;
      if (k >= 0 && inK - k <= 2) inK = k;
      else if (k + 8 - inK <= 2 && k + 8 < nBars - 16) inK = k + 8;
    }
    // intro: from there until the bass comes in
    let bassIn = inK;
    while (bassIn < nBars && low[bassIn] < 0.6 * mLow) bassIn++;
    let introBars = Math.min(64, bassIn - inK);
    if (st && st.sections[0].type === "intro") introBars = Math.min(64, Math.max(0, st.sections[0].bars - inK));
    // outro: after the last bar with full bass; last bar with sound
    let lastBass = nBars - 1;
    while (lastBass > inK && low[lastBass] < 0.6 * mLow) lastBass--;
    let endK = nBars;
    while (endK > lastBass + 1 && amp[endK - 1] < 0.15 * mAmp) endK--;
    let outroStart = lastBass + 1;
    if (st) {
      const last = st.sections[st.sections.length - 1];
      if (last.type === "outro" && last.bar > inK + 8) outroStart = Math.min(endK, last.bar);
    }
    const outroBars = Math.max(0, endK - outroStart);
    // transition length: what the outro and the next intro allow
    let bars = wantBars || fitBars(Math.max(outroBars, 8));
    // mix out on a phrase (8 bars, counted from the first bar with sound)
    // at or just before the outro, leaving room for the transition
    const ph = st ? ((st.phraseBar % 8) + 8) % 8 : inK;
    let outK = ph + Math.floor((outroStart - ph) / 8) * 8;
    if (outroStart - outK > 4) outK += 8; // outro starts late in a phrase: wait for the next one
    if (outK > outroStart) outK -= 8;
    if (outK + bars > endK) outK = endK - bars;
    if (outK < inK + 8) { outK = Math.max(inK, endK - bars); }
    if (!wantBars) bars = Math.min(bars, Math.max(4, endK - outK));
    return { inAt: off + inK * barSec, outAt: off + outK * barSec, introBars, outroBars, bars, barSec };
  }

  // How much a stem is present in a window, relative to the whole track
  // (0 = absent, ~1 = normal). null without stem waveforms.
  function presence(arr, pps, t0, t1) {
    if (!arr || !arr.length) return null;
    let all = 0; for (const x of arr) all += x;
    all /= arr.length;
    if (all <= 0) return 0;
    const i0 = Math.max(0, Math.floor(t0 * pps)), i1 = Math.min(arr.length, Math.floor(t1 * pps));
    if (i1 <= i0) return 0;
    let s = 0; for (let i = i0; i < i1; i++) s += arr[i];
    return s / (i1 - i0) / all;
  }

  // --------------------------------------------------------------- choice
  // A seeded-able random source keeps tests deterministic.
  function weighted(pairs, rnd) {
    const ok = pairs.filter(([, w]) => w > 0);
    if (!ok.length) return null;
    let t = ok.reduce((a, [, w]) => a + w, 0) * rnd();
    for (const [id, w] of ok) { if ((t -= w) <= 0) return id; }
    return ok[ok.length - 1][0];
  }

  // ctx: { stemsOk, bpmGap (fraction), vocalsOut, vocalsIn, drumsIn, introBars,
  //        keyClash (keys known and not compatible), recent: [style ids, newest last] }
  // Smart: weights each enabled style by what suits this pair of tracks, and
  // never repeats the last two. Shuffle: a fair draw without the last two.
  function choose(mode, enabled, ctx, rnd = Math.random) {
    let pool = (enabled && enabled.length ? enabled : STYLE_IDS).filter((id) => STYLES[id]);
    if (!ctx.stemsOk) {
      const plain = pool.filter((id) => !STYLES[id].stems);
      pool = plain.length ? plain : pool.map((id) => resolveStyle(id, false));
    }
    pool = [...new Set(pool)];
    const recent = (ctx.recent || []).slice(-2);
    const fresh = pool.filter((id) => !recent.includes(id));
    if (fresh.length) pool = fresh;
    if (mode === "random") return pool[Math.floor(rnd() * pool.length) % pool.length];

    const far = (ctx.bpmGap || 0) > 0.08;
    const clash = (ctx.vocalsOut ?? 0) > 0.5 && (ctx.vocalsIn ?? 0) > 0.5;
    const longIntro = (ctx.introBars || 0) >= 16;
    const w = (id) => {
      const s = STYLES[id];
      if (far) return s.short ? 3 : 0.1; // can't ride two tempos for long
      let x = s.short ? 0.4 : 1;
      if (s.stems) x *= 1.6; // they're the point when stems are there
      if (clash && (id === "vocal_swap" || id === "acapella_out")) x *= 3;
      if (clash && (id === "blend" || id === "stem_fade")) x *= 0.3;
      if (longIntro && (id === "drum_swap" || id === "stem_stack" || id === "bass_swap")) x *= 1.8;
      if (!longIntro && (id === "filter" || id === "echo_out")) x *= 1.5;
      // keys that clash: avoid long melodic overlaps, favour styles that hand
      // over the melody quickly or get out cleanly
      if (ctx.keyClash) {
        if (id === "blend" || id === "stem_fade" || id === "vocal_swap" || id === "acapella_out") x *= 0.2;
        if (id === "drum_swap" || id === "stem_stack" || id === "echo_out" || id === "filter") x *= 1.8;
      }
      return x;
    };
    return weighted(pool.map((id) => [id, w(id)]), rnd) || pool[0];
  }

  // The next track from a list when the queue is empty: unplayed, tempo
  // within reach (half/double counts), compatible key preferred, and the
  // list's own order as the tie-break.
  function camelotOk(a, b) {
    const pa = /^(\d{1,2})([AB])$/i.exec(a || ""), pb = /^(\d{1,2})([AB])$/i.exec(b || "");
    if (!pa || !pb) return false;
    const na = +pa[1], nb = +pb[1], la = pa[2].toUpperCase(), lb = pb[2].toUpperCase();
    if (la === lb) { const d = Math.abs(na - nb); return d === 0 || d === 1 || d === 11; }
    return na === nb;
  }
  function pickNext(rows, ref, skip) {
    let best = null, bestScore = -Infinity;
    const at = ref.path ? rows.findIndex((r) => r.path === ref.path) : -1;
    rows.forEach((r, i) => {
      if (!r || !r.path || skip.has(r.path)) return;
      let score = 0;
      if (ref.bpm && r.bpm) {
        const gap = Math.min(...[0.5, 1, 2].map((m) => Math.abs(r.bpm * m - ref.bpm) / ref.bpm));
        score += gap < 0.04 ? 3 : gap < 0.08 ? 1 : -2;
      }
      if (ref.key && r.key && camelotOk(ref.key, r.key)) score += 2;
      // list order: the rows just after the current track first
      const dist = at >= 0 ? (i - at + rows.length) % rows.length : i;
      score -= dist * 0.01;
      if (score > bestScore) { bestScore = score; best = r; }
    });
    return best;
  }

  // ------------------------------------------------------------- timeline
  // Runs plans against the engine. Times are performance.now() ms. The DJ
  // touching a control drops the moves still waiting on it.
  const NEUTRAL = { eq_low: 0, eq_mid: 0, eq_high: 0, filter: 0, stem_vocals: 1, stem_drums: 1, stem_bass: 1, stem_melody: 1 };
  const PLAY_AHEAD_MS = 40;

  // Gain-knob setting (dB/12, the GAIN knob's scale) that makes the incoming
  // track as loud as the outgoing one, from their integrated loudness (LUFS).
  // null when either loudness is unknown.
  function matchGain(outLufs, outGain, inLufs) {
    if (!Number.isFinite(outLufs) || !Number.isFinite(inLufs) || outLufs <= -60 || inLufs <= -60) return null;
    const db = (outGain || 0) * 12 + (outLufs - inLufs);
    return Math.max(-1, Math.min(1, Math.round((db / 12) * 1000) / 1000));
  }
  const lufsOf = (d) => d && d.structure && d.structure.loudness ? d.structure.loudness.lufs : null;

  class Timeline {
    constructor(eng) { this.eng = eng; this.steps = []; this.active = null; this.autoGain = {}; }
    get busy() { return !!this.active; }
    clear() { this.steps = []; this.active = null; }
    // the DJ moved a control by hand
    manual(deck, name) {
      if (!this.active) return;
      this.steps = this.steps.filter((s) => !(s.name === name && (name === "crossfader" || s.deck === deck)));
    }
    // Start a transition. delayMs: when beat 0 lands. Returns the plan.
    start(outN, inN, style, bars, delayMs = 0, opts = {}) {
      const E = this.eng, out = E.decks[outN], inc = E.decks[inN];
      const stemsOk = !!(out.v.stems_ready && inc.v.stems_ready && stemsAllowed(out.track) && stemsAllowed(inc.track));
      const real = resolveStyle(style, stemsOk);
      const p = plan(real, bars * 4);
      const beatMs = 60000 / (out.v.bpm || 120);
      const t0 = performance.now() + Math.max(0, delayMs);
      const side = (n) => (n === 1 ? -1 : 1);
      const xFrom = side(outN), xTo = side(inN);
      // get the incoming deck ready now
      E.setRaw(inN, "quantize", 1);
      if (opts.cue != null && !inc.v.play) inc.seek(opts.cue);
      for (const [k, v] of Object.entries(NEUTRAL)) E.setRaw(inN, k, v);
      if (inc.v.volume < 0.05) E.setRaw(inN, "volume", out.v.volume || 1);
      // level-match the incoming track to the outgoing one, unless the DJ has
      // set its gain by hand (anything other than flat or what we set last)
      const g = matchGain(lufsOf(out), out.v.gain, lufsOf(inc));
      const mine = this.autoGain[inN];
      if (g != null && (Math.abs(inc.v.gain) < 1e-3 || (mine != null && Math.abs(inc.v.gain - mine) < 1e-3))) {
        E.setRaw(inN, "gain", g); this.autoGain[inN] = g;
      }
      E.setRaw(inN, "sync", 1);
      // stem mixes: both decks at full in the middle of the crossfader, so the
      // outgoing track doesn't dip when the mix starts (crossfader still at its side here)
      if (p.dipless) E.setRaw(null, "xf_curve", 1);
      const steps = [];
      for (const st of p.steps) {
        const deck = st.who === "out" ? outN : st.who === "in" ? inN : null;
        const at = t0 + st.at * beatMs;
        if (st.press) { steps.push({ t: at, deck, press: st.press }); continue; }
        const to = st.who === "x" ? xFrom + (xTo - xFrom) * st.to : st.to;
        if (st.at === 0 && !st.over && st.who === "in") { E.setRaw(deck, st.name, to); continue; }
        steps.push({ t: at, deck, name: st.name, value: to, ms: st.over * beatMs, shape: st.shape });
      }
      steps.push({ t: t0 + p.inStart * beatMs, deck: inN, name: "play", value: 1, ms: 0 });
      // tidy up once the outgoing deck is out of the mix
      const end = t0 + (p.beats + 1) * beatMs;
      steps.push({ t: end, fn: () => {
        if (out.v.loop_on) out.loopOff();
        E.setRaw(outN, "play", 0);
        for (const [k, v] of Object.entries(NEUTRAL)) E.setRaw(outN, k, v);
        for (const k of STEMS) if (inc.v[k] < 1) E.fade(inN, k, 1, beatMs * 4, 0, "ep");
        if (inc.v.eq_low < 0) E.fade(inN, "eq_low", 0, beatMs, 0);
        if (E.g.xf_curve) E.setRaw(null, "xf_curve", 0); // crossfader is on the incoming side by now
        E.setRaw(inN, "sync", 0); // keep the tempo; don't follow the next track loaded on the other deck
        // auto mix: ease the new track back to its own tempo over 16 bars,
        // now it plays alone, so the set doesn't stay stuck at the first track's tempo
        if (opts.glide && Math.abs(inc.v.rate * inc.v.rate_range) > 0.002) E.fade(inN, "rate", 0, beatMs * 64, 0);
        this.active = null;
        opts.done && opts.done(real);
      } });
      this.steps = steps.sort((a, b) => a.t - b.t);
      this.active = { out: outN, in: inN, style: real, asked: style, bars: STYLES[real].stems ? Math.max(bars, STEM_MIN_BEATS / 4) : bars, startsAt: t0, endsAt: end, fellBack: real !== style };
      return this.active;
    }
    tick(now = performance.now()) {
      const E = this.eng;
      // a deck starting is handed to the audio thread a little ahead, so it
      // starts on the exact beat rather than on the next control tick
      if (E.playAt) for (const s of this.steps) {
        if (s.t > now + PLAY_AHEAD_MS) break;
        if (s.name === "play" && s.value === 1 && !s.ms && !s.sent) { E.playAt(s.deck, Math.max(0, s.t - now) / 1000); s.sent = true; }
      }
      while (this.steps.length && this.steps[0].t <= now) {
        const s = this.steps.shift();
        if (s.sent) continue;
        if (s.fn) s.fn();
        else if (s.press) { E.press(s.deck, s.press, true); E.press(s.deck, s.press, false); }
        else if (s.ms > 0) E.fade(s.deck, s.name, s.value, s.ms, 0, s.shape);
        else { E.cancelFade(s.deck, s.name); E.setRaw(s.deck, s.name, s.value); }
      }
    }
  }

  // --------------------------------------------------------------- automix
  class AutoMix {
    // hooks: { listRows() -> library rows, say(text), played: Set of paths }
    constructor(eng, hooks = {}) {
      this.eng = eng; this.hooks = hooks;
      this.tl = new Timeline(eng);
      this.on = false;
      this.mode = "smart";        // smart | random | fixed
      this.fixed = "bass_swap";
      this.enabled = STYLE_IDS.slice();
      this.bars = 0;              // 0 = auto
      this.queue = [];            // [{path, artist, title, bpm, key}]
      this.next = null;           // one-off override for the next transition: {style, bars}
      this.recent = [];
      this.points = new Map();    // path -> mixPoints
      this.used = new Set();      // paths automix has already played
      this.loadingFor = 0;
      this.armed = null;          // {out, in, style, bars, at} once a transition is chosen
      this.lastNote = "";
    }

    status() {
      const E = this.eng, a = this.tl.active;
      const out = this.outDeck(), d = out ? E.decks[out] : null;
      let secsToMix = null;
      if (this.on && d && !a) {
        const pts = this.pointsFor(d);
        if (pts) secsToMix = Math.max(0, (pts.outAt - d.pos / d.sr) / (d.tempo() || 1));
      }
      return {
        on: this.on, mode: this.mode, fixed: this.mode === "fixed" ? this.fixed : null,
        styles: this.enabled.slice(), bars: this.bars,
        next: this.next ? { style: this.next.style, bars: this.next.bars || 0 } : null,
        queue: this.queue.slice(0, 12).map((t) => `${t.artist ? t.artist + " - " : ""}${t.title}`),
        queue_len: this.queue.length,
        mixing: a ? { style: a.style, asked: a.asked, fell_back: a.fellBack, bars: a.bars } : null,
        seconds_to_mix: secsToMix == null ? null : Math.round(secsToMix),
        recent: this.recent.slice(-5),
        note: this.lastNote,
      };
    }

    // ---- settings and commands (from the screen or the AI)
    command(c) {
      switch (c.op) {
        case "on": return this.setOn(!!c.value);
        case "settings":
          if (c.mode) { if (c.mode.startsWith("fixed:")) { this.mode = "fixed"; this.fixed = c.mode.slice(6); } else this.mode = c.mode; }
          if (c.fixed && STYLES[c.fixed]) this.fixed = c.fixed;
          if (Array.isArray(c.styles)) { const s = c.styles.filter((x) => STYLES[x]); this.enabled = s.length ? s : STYLE_IDS.slice(); }
          if (c.bars != null) this.bars = BAR_CHOICES.includes(+c.bars) ? +c.bars : 0;
          return;
        case "next": this.next = c.style && c.style !== "any" ? { style: c.style, bars: c.bars || 0 } : (c.bars ? { style: null, bars: c.bars } : null); return;
        case "queue": {
          const t = Object.assign({ path: c.path }, c.meta || {});
          this.queue = this.queue.filter((x) => x.path !== t.path);
          if (c.at === "next") this.queue.unshift(t); else this.queue.push(t);
          return;
        }
        case "clear_queue": this.queue = []; return;
        case "mix_now": return this.mixNow();
        case "skip": return this.mixNow();
      }
    }

    setOn(on) {
      this.on = on;
      this.armed = null;
      if (!on) { this.note("Auto mix off. The decks are yours."); return; }
      const E = this.eng;
      if (!this.outDeck()) {
        // nothing playing: play what's loaded, or load the first track
        const n = [1, 2].find((k) => E.decks[k].v.loaded && !E.decks[k].v.play);
        if (n) { this.startDeck(n); } else this.loadNext(1, true);
      }
      this.note("Auto mix on.");
    }

    note(text) { this.lastNote = text; this.hooks.say && this.hooks.say(text); }

    outDeck() {
      const E = this.eng, a = E.decks[1].v, b = E.decks[2].v;
      if (this.tl.active) return this.tl.active.in;
      if (a.play && !b.play) return 1;
      if (b.play && !a.play) return 2;
      if (a.play && b.play) return null; // the DJ is mixing; stay out of it
      return null;
    }

    pointsFor(d) {
      if (!d.path || !d.v.loaded) return null;
      const st = d.structure && d.structure.sections && d.structure.sections.length ? d.structure : null;
      const key = `${d.path}|${d.v.file_bpm}|${d.offset}|${this.bars}|${st ? st.source + st.sections.length + st.downbeat : "-"}`;
      if (!this.points.has(key)) {
        if (this.points.size > 200) this.points.clear(); // grid edits make new keys; don't grow all night
        const pk = d.peaks || {};
        this.points.set(key, mixPoints({ bpm: d.v.file_bpm, offset: d.offset, duration: d.v.duration, pps: pk.pps, amp: pk.amp, low: pk.low, structure: st }, this.bars || 0));
      }
      return this.points.get(key);
    }

    startDeck(n) {
      const E = this.eng, d = E.decks[n], pts = this.pointsFor(d);
      if (pts && d.pos < pts.inAt * d.sr) d.seek(pts.inAt * d.sr);
      this.used.add(d.path);
      E.setRaw(null, "crossfader", n === 1 ? -1 : 1);
      E.setRaw(n, "play", 1);
    }

    nextTrack(refDeck) {
      while (this.queue.length) {
        const t = this.queue.shift();
        if (t && t.path && !this.loadedPath(t.path)) return t;
      }
      const rows = (this.hooks.listRows && this.hooks.listRows()) || [];
      const d = refDeck ? this.eng.decks[refDeck] : null;
      const skip = new Set([...this.used, ...((this.hooks.played && this.hooks.played()) || [])]);
      for (const n of [1, 2]) if (this.eng.decks[n].path) skip.add(this.eng.decks[n].path);
      return pickNext(rows, d ? { path: d.path, bpm: d.v.bpm, key: d.keyName } : {}, skip);
    }
    loadedPath(p) { return [1, 2].some((n) => this.eng.decks[n].path === p); }

    loadNext(n, thenPlay = false) {
      const t = this.nextTrack(3 - n);
      if (!t) { this.on = false; this.armed = null; this.note("Auto mix has nothing left to play, so it stopped. Queue more tracks or open a folder."); return; }
      const my = ++this.loadingFor;
      this.eng.loadPath(n, t.path, t).then((ok) => {
        if (ok === false || my !== this.loadingFor || !this.on) return; // another load took the deck
        const d = this.eng.decks[n], pts = this.pointsFor(d);
        if (pts) d.seek(pts.inAt * d.sr);
        if (stemsAllowed(d.track)) this.eng.prepareStems(n);
        if (thenPlay) this.startDeck(n);
      }).catch((e) => { this.note(`Couldn't load ${t.title || t.path}: ${e.message}. Skipping it.`); this.used.add(t.path); });
    }

    // where the incoming track should start: its saved cue, else its first bar with sound
    cueFor(d) {
      if (d.cuePoint > 0) return d.cuePoint;
      const pts = this.pointsFor(d);
      return pts ? pts.inAt * d.sr : 0;
    }

    // pick the transition for out -> in
    pick(outN, inN) {
      const E = this.eng, o = E.decks[outN], i = E.decks[inN];
      const over = this.next; this.next = null;
      const stemsOk = !!(o.v.stems_ready && i.v.stems_ready && stemsAllowed(o.track) && stemsAllowed(i.track));
      const po = this.pointsFor(o), pi = this.pointsFor(i);
      let bars = over?.bars || this.bars || (po ? po.bars : 16);
      if (pi && !this.bars && !over?.bars) {
        // fit the next track's intro; one that starts straight in with the
        // full track can't sit under the current one for long
        if (pi.introBars >= 8) bars = Math.min(bars, fitBars(pi.introBars)) || bars;
        else bars = Math.min(bars, stemsOk ? 16 : 8);
      }
      // not enough track left for that: shorten it, or make it a quick one
      const leftBeats = ((o.v.duration - o.pos / o.sr) * (o.v.file_bpm || 120)) / 60 + 1; // mix points already end on the last bar with sound
      let style = over?.style;
      if (bars * 4 > leftBeats) {
        const fit = [16, 8, 4].find((b) => b * 4 <= leftBeats);
        bars = fit || 4;
        if (!fit && !style) style = "echo_out";
      }
      // stem transitions need 8 bars to sound like a mix, not a mute button
      const stemRoom = stemsOk && bars >= 8;
      if (!style) {
        if (this.mode === "fixed") style = this.fixed;
        else {
          const rate = (x) => x.v.file_bpm || 0;
          const gapRaw = rate(o) && rate(i) ? Math.min(...[0.5, 1, 2].map((m) => Math.abs(rate(i) * m - o.v.bpm) / o.v.bpm)) : 0;
          const winSec = (bars * 4 * 60) / (o.v.file_bpm || 120);
          const sp = (d, k) => d.stemPeaks ? d.stemPeaks[k] : null;
          const pps = (d) => d.peaks ? d.peaks.pps : 150;
          const ko = o.heardKey ? o.heardKey() : o.keyName, ki = i.heardKey ? i.heardKey() : i.keyName;
          style = choose(this.mode, this.enabled, {
            stemsOk: stemRoom,
            keyClash: !!(ko && ki && /^\d{1,2}[AB]$/i.test(ko) && /^\d{1,2}[AB]$/i.test(ki) && !camelotOk(ko, ki)),
            bpmGap: gapRaw,
            vocalsOut: po ? presence(sp(o, 0), pps(o), po.outAt, po.outAt + winSec) : null,
            vocalsIn: pi ? presence(sp(i, 0), pps(i), pi.inAt, pi.inAt + winSec) : null,
            introBars: pi ? pi.introBars : 0,
            recent: this.recent,
          });
        }
      }
      // a fixed or asked-for stem style with too little room: its fallback
      if (!stemRoom && STYLES[style] && STYLES[style].stems && stemsOk) style = STYLES[style].fallback;
      return { style, bars: BAR_CHOICES.includes(bars) ? bars : 16 };
    }

    // A one-off transition (the AI's transition tool, a chip), auto mix on or
    // off: starts on the outgoing deck's next bar line, incoming from where it's cued.
    transition(outN, inN, style, bars) {
      if (this.tl.active) return "a transition is already running";
      const a = this.tl.start(outN, inN, style, bars, this.msToNextBar(this.eng.decks[outN]), {
        done: (real) => { this.recent.push(real); this.recent = this.recent.slice(-8); },
      });
      return a.fellBack ? `${STYLES[style].label} needs stems on both decks; using ${STYLES[a.style].label}.` : "ok";
    }

    // Start the next transition now, on the outgoing deck's next bar line.
    mixNow() {
      const outN = this.outDeck();
      if (!outN || this.tl.active) return "nothing to mix from right now";
      const inN = 3 - outN, i = this.eng.decks[inN];
      if (!i.v.loaded || i.loading) { if (this.on && !i.loading) this.loadNext(inN); return "the next track is still loading"; }
      this.begin(outN, inN, this.msToNextBar(this.eng.decks[outN]));
      return "ok";
    }

    msToNextBar(d) {
      const bf = d.beatFrames;
      if (!bf) return 0;
      const off = d.offset * d.sr, bar = bf * 4;
      const lead = d.sr * 0.05 * d.tempo();
      const next = off + Math.ceil((d.pos + lead - off) / bar) * bar;
      return ((next - d.pos) / d.sr / (d.tempo() || 1)) * 1000;
    }

    begin(outN, inN, delayMs) {
      const { style, bars } = this.pick(outN, inN);
      const i = this.eng.decks[inN];
      const cue = this.cueFor(i);
      this.used.add(i.path);
      const a = this.tl.start(outN, inN, style, bars, delayMs, {
        cue, glide: true,
        done: (real) => { this.recent.push(real); this.recent = this.recent.slice(-8); },
      });
      const lbl = STYLES[a.style].label;
      this.note(a.fellBack ? `${STYLES[style].label} needs stems on both tracks; mixing with ${lbl} instead (${bars} bars).` : `Mixing into ${i.track?.title || "the next track"}: ${lbl}, ${bars} bars.`);
    }

    tick() {
      this.tl.tick();
      if (!this.on || this.tl.active) return;
      const E = this.eng, outN = this.outDeck();
      if (!outN) return;
      const inN = 3 - outN, o = E.decks[outN], i = E.decks[inN];
      this.used.add(o.path);
      // keep the other deck loaded with the next track
      if (!i.loading && (!i.v.loaded || this.used.has(i.path)) && !i.v.play) { this.loadNext(inN); return; }
      if (i.loading || !i.v.loaded) return;
      const pts = this.pointsFor(o);
      if (!pts) return;
      const posSec = o.pos / o.sr, tempo = o.tempo() || 1;
      const lead = 0.3; // seconds of real time before the mix-out point
      const untilOut = (pts.outAt - posSec) / tempo;
      if (untilOut <= lead && untilOut > -pts.barSec) {
        this.begin(outN, inN, Math.max(0, untilOut * 1000));
      } else if (untilOut <= -pts.barSec) {
        // past the point (the DJ jumped ahead, or the track was started late): go on the next bar
        const left = (o.v.duration - posSec) / tempo;
        if (left > 2) this.begin(outN, inN, this.msToNextBar(o));
      }
    }
  }

  return { STYLES, STYLE_IDS, BAR_CHOICES, catalog, stemsAllowed, plan, resolveStyle, mixPoints, presence, choose, pickNext, camelotOk, matchGain, Timeline, AutoMix };
});
