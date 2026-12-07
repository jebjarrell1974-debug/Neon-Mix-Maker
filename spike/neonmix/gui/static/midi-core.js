// NEON MIX MAKER: controller mapping core.
//
// Pure logic with no browser APIs, so it runs (and is tested) under Node too.
// A controller profile is plain JSON (schema "neon-controller/1", see
// spike/CONTROLLERS.md). The Mapper turns raw MIDI bytes or HID reports into
// NEON actions, and turns deck state back into LED messages. The Learner
// listens to a control being moved and guesses what kind of control it is.
//
// Written for NEON from scratch. Ideas only (soft takeover, 14-bit pairs,
// relative encoders) come from how DJ apps generally behave; no code is
// copied from any other DJ app.

(function (root) {
  "use strict";

  // ---------------------------------------------------------------- actions
  // What every mappable NEON control is. kind: how a controller drives it.
  //   button: momentary press/release   toggle: flips on each press
  //   hold:   on while held              abs: absolute fader/knob
  //   jog:    relative wheel             touch: jog-wheel touch sensor
  //   rel:    relative encoder            range: "bi" = -1..1, "uni" = 0..1
  const ACTIONS = {};
  const def = (names, spec) => names.forEach((n) => { ACTIONS[n] = Object.assign({ deck: true }, spec); });
  def(["play", "sync", "pfl", "keylock", "quantize", "slip", "fx1", "fx2", "kill_high", "kill_mid", "kill_low", "key_match", "phrase_sync"], { kind: "toggle" });
  def(["cue", "loop_auto", "reloop", "loop_in", "loop_out", "loop_halve", "loop_double", "jump_back", "jump_fwd",
       "bend_up", "bend_down", "load", "eject", "start", "beatloop", "beatjump",
       "roll", "censor", "brake", "spinback", "echo_out", "grid_tap", "grid_half", "grid_double", "grid_here",
       "grid_earlier", "grid_later", "bpm_up", "bpm_down"], { kind: "button" });
  def(["section_next", "section_prev", "loop_section", "loop_phrase", "edit_clear"], { kind: "button" });
  for (let i = 1; i <= 8; i++) def([`section_${i}`, `section_loop_${i}`], { kind: "button" });
  for (let i = 1; i <= 8; i++) { def([`hotcue_${i}`, `hotcue_${i}_clear`], { kind: "button" }); }
  def(["volume", "stem_vocals", "stem_drums", "stem_bass", "stem_melody"], { kind: "abs", range: "uni" });
  def(["gain", "eq_high", "eq_mid", "eq_low", "filter", "rate"], { kind: "abs", range: "bi" });
  def(["jog"], { kind: "jog" });
  def(["touch"], { kind: "touch" });
  def(["key_shift"], { kind: "rel" });
  const glob = (names, spec) => names.forEach((n) => { ACTIONS[n] = Object.assign({ deck: false }, spec); });
  glob(["crossfader", "master_gain", "head_mix", "head_gain"], { kind: "abs", range: "bi" });
  glob(["fx1_mix", "fx1_meta", "fx2_mix", "fx2_meta"], { kind: "abs", range: "uni" });
  glob(["fx1_type", "fx2_type"], { kind: "button" }); // a button sets "value" (0-5)
  glob(["browse"], { kind: "rel" });
  glob(["shift", "ai", "ai_yes", "ai_no", "panic", "ai_talk"], { kind: "button" });

  // The order the setup wizard walks through. Skippable, so it's fine that
  // not every controller has every control.
  const WIZARD = [];
  for (const d of [1, 2]) {
    const side = d === 1 ? "LEFT" : "RIGHT";
    for (const [name, say] of [
      ["play", "Press PLAY"], ["cue", "Press CUE"], ["sync", "Press SYNC"],
      ["touch", "Touch the top of the JOG WHEEL, then let go"], ["jog", "Spin the JOG WHEEL a little"],
      ["rate", "Move the TEMPO / PITCH fader from end to end"],
      ["volume", "Move the CHANNEL FADER from bottom to top"], ["gain", "Turn the TRIM / GAIN knob"],
      ["eq_high", "Turn the HIGH EQ knob"], ["eq_mid", "Turn the MID EQ knob"], ["eq_low", "Turn the LOW EQ knob"],
      ["filter", "Turn the FILTER / COLOR knob"], ["pfl", "Press the headphone CUE button"],
      ["hotcue_1", "Press PAD 1 (hot cue mode)"], ["hotcue_2", "Press PAD 2"], ["hotcue_3", "Press PAD 3"], ["hotcue_4", "Press PAD 4"],
      ["hotcue_5", "Press PAD 5"], ["hotcue_6", "Press PAD 6"], ["hotcue_7", "Press PAD 7"], ["hotcue_8", "Press PAD 8"],
      ["loop_auto", "Press the AUTO LOOP / 4 BEAT button"], ["reloop", "Press RELOOP / EXIT"],
      ["loop_halve", "Press LOOP 1/2"], ["loop_double", "Press LOOP x2"], ["load", "Press LOAD for this deck"],
    ]) WIZARD.push({ deck: d, name, say: `${side} DECK: ${say}` });
  }
  for (const [name, say] of [
    ["crossfader", "Move the CROSSFADER from side to side"], ["browse", "Turn the BROWSE knob"],
    ["master_gain", "Turn the MASTER level knob"], ["head_mix", "Turn the headphone CUE MIX knob"],
    ["head_gain", "Turn the HEADPHONE level knob"], ["shift", "Press SHIFT"],
  ]) WIZARD.push({ deck: null, name, say });

  // ---------------------------------------------------------------- helpers
  const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, "0");
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  // "90 0B" (status with channel, then note/CC number) is how a profile names
  // a MIDI control. Note-off counts as note-on with value 0.
  function midiKey(st, d1) {
    if ((st & 0xF0) === 0x80) st = 0x90 | (st & 0x0F);
    return `${hex2(st)} ${hex2(d1)}`;
  }
  function parseKey(s) {
    const [a, b] = String(s).trim().split(/\s+/).map((x) => parseInt(x, 16));
    return [a, b];
  }

  // Relative encoders send "how far, which way" in one of three ways.
  function decodeRel(v, enc) {
    switch (enc || "twos") {
      case "offset64": return v - 64;              // 64 = still, 65 = +1, 63 = -1
      case "signbit": return v & 64 ? -(v & 63) : v; // bit 6 = minus
      default: return v < 64 ? v : v - 128;          // two's complement: 1 = +1, 127 = -1
    }
  }

  const deckFor = (d) => (d == null ? null : ((Number(d) - 1) % 2) + 1); // 4-deck controllers: 3 -> 1, 4 -> 2 until NEON has 4 decks
  const toRange = (x, range) => (range === "bi" ? x * 2 - 1 : x);
  const fromRange = (v, range) => (range === "bi" ? (v + 1) / 2 : v);

  // ---------------------------------------------------------------- profiles
  function validate(p) {
    const errs = [];
    if (!p || typeof p !== "object") return ["not an object"];
    if (!p.name) errs.push("missing name");
    for (const [i, c] of (p.controls || []).entries()) {
      if (!c.midi && !c.hid) errs.push(`control ${i}: needs midi or hid`);
      if (!ACTIONS[c.do]) errs.push(`control ${i}: unknown action "${c.do}"`);
      else if (ACTIONS[c.do].deck && c.deck == null) errs.push(`control ${i}: "${c.do}" needs a deck`);
    }
    return errs;
  }

  // Does this profile belong to a device called `portName`?
  function matches(p, portName) {
    const n = String(portName || "").toLowerCase();
    return (p.match || []).some((m) => n.includes(String(m).toLowerCase()));
  }

  // ---------------------------------------------------------------- mapper
  class Mapper {
    // read(deck, name) -> the control's current value in NEON's units (for
    // soft takeover and toggles). Pass null for no takeover.
    constructor(profile, read) {
      this.p = profile; this.read = read || (() => 0);
      this.shift = false;
      this.byKey = new Map();   // "B0 13" -> [control]
      this.lsbOf = new Map();   // "B0 33" -> control whose LSB this is
      this.st = new Map();      // per-control state
      this.ledLast = new Map();
      for (const c of profile.controls || []) {
        if (!c.midi) continue;
        const k = midiKey(...parseKey(c.midi));
        if (!this.byKey.has(k)) this.byKey.set(k, []);
        this.byKey.get(k).push(c);
        if (c.lsb) this.lsbOf.set(midiKey(...parseKey(c.lsb)), c);
      }
    }

    state(c) { let s = this.st.get(c); if (!s) { s = { msb: 0, lsb: 0, sawLsb: false, picked: false, hw: null, sent: null }; this.st.set(c, s); } return s; }

    pick(list) {
      if (!list || !list.length) return null;
      return list.find((c) => c.shift === this.shift) || list.find((c) => c.shift == null) || null;
    }

    // Raw MIDI in, NEON actions out.
    midi(bytes) {
      const [st, d1, d2 = 0] = bytes;
      if (st >= 0xF0 || d1 == null) return [];  // clock, sysex, active sensing
      const type = st & 0xF0;
      if (type !== 0x80 && type !== 0x90 && type !== 0xB0) return [];
      const value = type === 0x80 ? 0 : d2;
      const k = midiKey(st, d1);
      const lsbFor = this.lsbOf.get(k);
      if (lsbFor) {
        const s = this.state(lsbFor);
        s.lsb = value; s.sawLsb = true;
        return this.absolute(lsbFor, ((s.msb << 7) | s.lsb) / 16383);
      }
      const c = this.pick(this.byKey.get(k));
      if (!c) return [];
      return this.apply(c, value, type === 0xB0);
    }

    apply(c, value, isCC) {
      const a = ACTIONS[c.do], deck = deckFor(c.deck);
      const kind = c.kind || a.kind;
      const down = value > 0;
      switch (kind) {
        case "abs": {
          if (c.lsb) {
            const s = this.state(c);
            s.msb = value;
            if (s.sawLsb) return []; // wait for the LSB, it follows straight after
            return this.absolute(c, value / 127);
          }
          return this.absolute(c, value / 127);
        }
        case "jog": {
          const t = decodeRel(value, c.enc || "offset64");
          const res = c.res || 128;
          return t ? [{ t: "jog", deck, ticks: t * 128 / res }] : [];
        }
        case "rel": {
          const t = decodeRel(value, c.enc || "twos");
          if (!t) return [];
          if (c.do === "browse") return [{ t: "browse", n: t }];
          return [{ t: "nudge", deck, name: c.do, by: t * (c.step || 1) }];
        }
        case "touch": return [{ t: "touch", deck, down }];
        case "toggle":
          if (!down) return [];
          return [{ t: "set", deck, name: c.do, value: this.read(deck, c.do) ? 0 : 1 }];
        case "hold": return [{ t: "set", deck, name: c.do, value: down ? 1 : 0 }];
        default: // button
          if (c.do === "shift") { this.shift = down; return [{ t: "shift", down }]; }
          if (c.do === "ai") return down ? [{ t: "ai", say: c.say || "" }] : [];
          if (c.do === "ai_talk") return [{ t: "ai_talk", down }];
          if (c.do === "ai_yes" || c.do === "ai_no") return down ? [{ t: "confirm", ok: c.do === "ai_yes" }] : [];
          if (c.do === "panic") return down ? [{ t: "panic" }] : [];
          if (c.do === "start") return down ? [{ t: "set", deck, name: "position", value: 0 }] : [];
          if (c.do === "beatloop") return down ? [{ t: "set", deck, name: "loop_size", value: c.size || 4 }, { t: "press", deck, name: "loop_auto", down: true }, { t: "press", deck, name: "loop_auto", down: false }] : [];
          if (c.do === "roll" && c.size) return down ? [{ t: "set", deck, name: "roll_size", value: c.size }, { t: "press", deck, name: "roll", down: true }] : [{ t: "press", deck, name: "roll", down: false }];
          if (c.do === "fx1_type" || c.do === "fx2_type") return down ? [{ t: "set", deck: null, name: c.do, value: c.value ?? 0 }] : [];
          if (c.do === "beatjump") {
            if (!down) return [];
            const sz = Number(c.size) || 4;
            return [{ t: "set", deck, name: "jump_size", value: Math.abs(sz) }, { t: "press", deck, name: sz < 0 ? "jump_back" : "jump_fwd", down: true }, { t: "press", deck, name: sz < 0 ? "jump_back" : "jump_fwd", down: false }];
          }
          if (a.kind === "toggle") return down ? [{ t: "set", deck, name: c.do, value: this.read(deck, c.do) ? 0 : 1 }] : [];
          if (a.kind === "abs") return down ? [{ t: "set", deck, name: c.do, value: c.value ?? 0 }] : [];
          return [{ t: "press", deck, name: c.do, down }];
      }
    }

    // A fader or knob at x (0..1). Soft takeover: if NEON's value moved
    // without the hardware (the AI, the screen), ignore the hardware until it
    // reaches the value, so nothing jumps.
    absolute(c, x) {
      const a = ACTIONS[c.do], deck = deckFor(c.deck), s = this.state(c);
      if (c.invert) x = 1 - x;
      const prev = s.hw; s.hw = x;
      const soft = c.soft !== false && a.range;
      if (soft) {
        const cur = fromRange(this.read(deck, c.do), a.range);
        if (s.sent != null && Math.abs(cur - s.sent) > 0.02) s.picked = false; // moved elsewhere
        if (!s.picked) {
          const crossed = prev != null && (prev - cur) * (x - cur) <= 0;
          if (Math.abs(x - cur) < 0.04 || crossed) s.picked = true;
          else return [];
        }
      }
      s.sent = x;
      return [{ t: "set", deck, name: c.do, value: toRange(clamp(x, 0, 1), a.range) }];
    }

    // Deck state -> LED messages that changed since last time.
    leds(force) {
      const out = [];
      for (const l of this.p.leds || []) {
        const [st, d1] = parseKey(l.midi);
        const raw = Number(this.read(deckFor(l.deck), l.from)) || 0;
        let v;
        if (l.kind === "level") v = Math.round(clamp(raw, 0, 1) * (l.max ?? 127));
        else v = raw > 0 ? (l.on ?? 127) : (l.off ?? 0);
        const key = `${l.midi}|${l.deck}`;
        if (!force && this.ledLast.get(key) === v) continue;
        this.ledLast.set(key, v);
        out.push([st, d1, v]);
      }
      return out;
    }

    // HID: compare each report with the last one from the same report id.
    hid(reportId, data) {
      const out = [];
      const prevAll = this.hidPrev || (this.hidPrev = new Map());
      const prev = prevAll.get(reportId);
      prevAll.set(reportId, Uint8Array.from(data));
      for (const c of this.p.controls || []) {
        const h = c.hid;
        if (!h || (h.report ?? 0) !== reportId) continue;
        const now = readHid(data, h), was = prev ? readHid(prev, h) : null;
        if (was === now) continue;
        const a = ACTIONS[c.do], kind = c.kind || a.kind;
        if (kind === "jog" || kind === "rel") {
          if (was == null) continue;
          const span = h.bits ? 2 ** h.bits : 256 ** (h.bytes || 1);
          let d = now - was;
          if (d > span / 2) d -= span; else if (d < -span / 2) d += span; // counter wrapped
          if (kind === "jog") out.push({ t: "jog", deck: deckFor(c.deck), ticks: d * 128 / (c.res || 128) });
          else if (c.do === "browse") out.push({ t: "browse", n: Math.sign(d) * Math.min(4, Math.abs(d)) });
          else out.push({ t: "nudge", deck: deckFor(c.deck), name: c.do, by: d * (c.step || 1) });
        } else if (kind === "abs") {
          const max = h.max ?? (h.bits ? 2 ** h.bits - 1 : 256 ** (h.bytes || 1) - 1);
          out.push(...this.absolute(c, now / max));
        } else {
          out.push(...this.apply(c, now ? 127 : 0, false));
        }
      }
      return out;
    }
  }

  function readHid(data, h) {
    const i = h.byte;
    if (h.bit != null) return (data[i] >> h.bit) & 1;
    const n = h.bytes || 1;
    let v = 0;
    for (let k = 0; k < n; k++) v |= data[i + (h.le === false ? n - 1 - k : k)] << (8 * k);
    if (h.mask) v &= h.mask;
    if (h.bits && h.bits < n * 8 && !h.mask) v &= 2 ** h.bits - 1;
    return v;
  }

  // ---------------------------------------------------------------- learner
  // Feed it every MIDI message while a wizard step is open. done() returns
  // a guess once the control has gone quiet (or a button was released).
  class Learner {
    constructor(target) { this.target = target; this.ev = []; this.last = 0; this.noteDown = null; }
    feed(bytes, t) {
      const [st, d1, d2 = 0] = bytes;
      if (st >= 0xF0 || d1 == null) return;
      const type = st & 0xF0;
      if (type !== 0x80 && type !== 0x90 && type !== 0xB0) return;
      this.ev.push({ k: midiKey(st, d1), type: type === 0xB0 ? "cc" : "note", st: type === 0x80 ? 0x90 | (st & 15) : st, d1, v: type === 0x80 ? 0 : d2, t });
      this.last = t;
      if (type !== 0xB0 && d2 > 0 && this.noteDown == null) this.noteDown = midiKey(st, d1);
    }
    // quietMs: how long with no messages before deciding a fader/knob is done.
    guess(now, quietMs = 600) {
      if (!this.ev.length) return null;
      const a = ACTIONS[this.target] || {};
      const notes = this.ev.filter((e) => e.type === "note");
      const ccs = this.ev.filter((e) => e.type === "cc");
      const wantsCC = a.kind === "jog" || a.kind === "rel" || a.kind === "abs";
      if (notes.length && !(wantsCC && ccs.length)) {
        const k = this.noteDown || notes[0].k;
        const released = notes.some((e) => e.k === k && e.v === 0);
        if (!released && now - this.last < 1500) return null;
        return { midi: k, kind: a.kind === "touch" ? "touch" : undefined };
      }
      if (!ccs.length) return null;
      if (now - this.last < quietMs) return null;
      const count = new Map();
      for (const e of ccs) count.set(e.k, (count.get(e.k) || 0) + 1);
      // 14-bit pair: CC n and CC n+32 on the same status both moving
      let best = [...count.entries()].sort((x, y) => y[1] - x[1])[0][0];
      const [bst, bcc] = parseKey(best);
      let lsb = null;
      if (bcc >= 32 && bcc < 64 && count.has(midiKey(bst, bcc - 32))) { lsb = best; best = midiKey(bst, bcc - 32); }
      else if (bcc < 32 && count.has(midiKey(bst, bcc + 32))) lsb = midiKey(bst, bcc + 32);
      const vals = ccs.filter((e) => e.k === best).map((e) => e.v);
      const g = { midi: best };
      if (lsb) g.lsb = lsb;
      const spread = Math.max(...vals) - Math.min(...vals);
      const distinct = new Set(vals).size;
      const relTwos = vals.every((v) => (v >= 1 && v <= 24) || (v >= 104 && v <= 127));
      const relOff = vals.every((v) => v >= 40 && v <= 88) && vals.some((v) => v === 63 || v === 65 || v === 62 || v === 66);
      if (a.kind === "jog" || a.kind === "rel") {
        g.enc = relOff ? "offset64" : relTwos ? "twos" : "offset64";
      } else if (!lsb && (distinct < 6 || spread < 30) && (relTwos || relOff)) {
        g.kind = "rel"; g.enc = relOff ? "offset64" : "twos";
      }
      return g;
    }
  }

  const api = { ACTIONS, WIZARD, Mapper, Learner, decodeRel, midiKey, parseKey, validate, matches, deckFor, readHid };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.NeonMidi = api;
})(typeof window !== "undefined" ? window : globalThis);
