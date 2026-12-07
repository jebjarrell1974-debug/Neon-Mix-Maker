// node --test spike/tests/js
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const M = require("../../neonmix/gui/static/midi-core.js");

const DDJ = JSON.parse(fs.readFileSync(path.join(__dirname, "../../neonmix/gui/controllers/pioneer-ddj-400.json")));

function fakeNeon() {
  const st = { 1: { play: 0, volume: 1, rate: 0, pfl: 0, play_lit: 0, vu: 0 }, 2: { play: 0, volume: 1, rate: 0 }, g: { crossfader: 0 } };
  const read = (d, n) => (d == null ? st.g[n] : st[d][n]) ?? 0;
  const apply = (acts) => { for (const a of acts) if (a.t === "set") { if (a.deck == null) st.g[a.name] = a.value; else st[a.deck][a.name] = a.value; } return acts; };
  return { st, read, apply };
}

test("bundled profiles validate", () => {
  assert.deepEqual(M.validate(DDJ), []);
  const mixon = JSON.parse(fs.readFileSync(path.join(__dirname, "../../neonmix/gui/controllers/reloop-mixon-8-pro.json")));
  assert.deepEqual(M.validate(mixon), []);
  assert.ok(M.matches(DDJ, "DDJ-400 MIDI 1"));
  assert.ok(!M.matches(DDJ, "DDJ-FLX4"));
});

test("play toggles, note-off and velocity 0 are releases", () => {
  const n = fakeNeon(), m = new M.Mapper(DDJ, n.read);
  assert.deepEqual(n.apply(m.midi([0x90, 0x0B, 0x7F])), [{ t: "set", deck: 1, name: "play", value: 1 }]);
  assert.deepEqual(m.midi([0x90, 0x0B, 0x00]), []);
  assert.deepEqual(n.apply(m.midi([0x90, 0x0B, 0x7F])), [{ t: "set", deck: 1, name: "play", value: 0 }]);
  assert.deepEqual(m.midi([0x91, 0x0C, 0x7F]), [{ t: "press", deck: 2, name: "cue", down: true }]);
  assert.deepEqual(m.midi([0x81, 0x0C, 0x40]), [{ t: "press", deck: 2, name: "cue", down: false }]);
});

test("14-bit faders combine MSB and LSB, with soft takeover", () => {
  const n = fakeNeon(), m = new M.Mapper(DDJ, n.read);
  // channel fader 1 is at full in NEON; hardware at the bottom does nothing...
  assert.deepEqual(m.midi([0xB0, 0x13, 0x00]), []);
  assert.deepEqual(m.midi([0xB0, 0x33, 0x00]), []);
  // ...until it reaches the top
  n.apply(m.midi([0xB0, 0x13, 0x7F]));
  const acts = n.apply(m.midi([0xB0, 0x33, 0x7F]));
  assert.equal(acts.length, 1);
  assert.equal(acts[0].value, 1);
  // now it follows, at 14-bit resolution
  m.midi([0xB0, 0x13, 0x40]);
  const half = m.midi([0xB0, 0x33, 0x00]);
  assert.ok(Math.abs(half[0].value - 8192 / 16383) < 1e-6);
});

test("soft takeover lets go when the AI moves the control", () => {
  const n = fakeNeon(), m = new M.Mapper(DDJ, n.read);
  n.st.g.crossfader = -1; // all the way left
  m.midi([0xB6, 0x1F, 0]); n.apply(m.midi([0xB6, 0x3F, 0]));
  assert.equal(n.st.g.crossfader, -1);
  n.st.g.crossfader = 0.5; // the AI moved it
  assert.deepEqual((m.midi([0xB6, 0x1F, 1]), m.midi([0xB6, 0x3F, 0])), []);
  // crossing the AI's position picks it up again
  m.midi([0xB6, 0x1F, 0x7F]);
  assert.equal(n.apply(m.midi([0xB6, 0x3F, 0x7F])).length, 1);
});

test("tempo slider is inverted (towards you = faster)", () => {
  const n = fakeNeon(), m = new M.Mapper(DDJ, n.read);
  m.midi([0xB0, 0x00, 0x40]); n.apply(m.midi([0xB0, 0x20, 0x00])); // middle: picks up at rate 0
  m.midi([0xB0, 0x00, 0x00]);
  const a = m.midi([0xB0, 0x20, 0x00]);
  assert.equal(a[0].name, "rate");
  assert.equal(a[0].value, 1);
});

test("jog wheels, touch and browse", () => {
  const n = fakeNeon(), m = new M.Mapper(DDJ, n.read);
  assert.deepEqual(m.midi([0x90, 0x36, 0x7F]), [{ t: "touch", deck: 1, down: true }]);
  const j = m.midi([0xB0, 0x22, 0x43]);
  assert.equal(j[0].t, "jog");
  assert.ok(Math.abs(j[0].ticks - 3 * 128 / 720) < 1e-9);
  assert.deepEqual(m.midi([0xB6, 0x40, 0x7F]), [{ t: "browse", n: -1 }]);
  assert.deepEqual(m.midi([0xB6, 0x40, 0x01]), [{ t: "browse", n: 1 }]);
});

test("pads: hot cues, beat loops, beat jumps, AI", () => {
  const n = fakeNeon(), m = new M.Mapper(DDJ, n.read);
  assert.deepEqual(m.midi([0x99, 0x02, 0x7F]), [{ t: "press", deck: 2, name: "hotcue_3", down: true }]);
  const bl = m.midi([0x97, 0x64, 0x7F]);
  assert.deepEqual(bl[0], { t: "set", deck: 1, name: "loop_size", value: 4 });
  assert.equal(bl[1].name, "loop_auto");
  const bj = m.midi([0x97, 0x22, 0x7F]);
  assert.equal(bj[1].name, "jump_back");
  assert.equal(m.midi([0x97, 0x30, 0x7F])[0].t, "ai");
  assert.deepEqual(m.midi([0x97, 0x36, 0x7F]), [{ t: "confirm", ok: true }]);
});

test("LEDs send only what changed", () => {
  const n = fakeNeon(), m = new M.Mapper(DDJ, n.read);
  const first = m.leds(true);
  assert.ok(first.some((x) => x[0] === 0x90 && x[1] === 0x0B && x[2] === 0));
  assert.deepEqual(m.leds(false), []);
  n.st[1].play_lit = 1; n.st[1].vu = 0.5;
  const ch = m.leds(false);
  assert.deepEqual(ch.find((x) => x[0] === 0x90 && x[1] === 0x0B), [0x90, 0x0B, 127]);
  assert.deepEqual(ch.find((x) => x[0] === 0xB0 && x[1] === 0x02), [0xB0, 0x02, 64]);
});

test("relative encoder decoding", () => {
  assert.equal(M.decodeRel(1, "twos"), 1);
  assert.equal(M.decodeRel(127, "twos"), -1);
  assert.equal(M.decodeRel(65, "offset64"), 1);
  assert.equal(M.decodeRel(62, "offset64"), -2);
  assert.equal(M.decodeRel(0x42, "signbit"), -2);
});

test("decks 3 and 4 land on 1 and 2", () => {
  const p = { name: "4deck", match: ["x"], controls: [{ midi: "92 0B", deck: 3, do: "play" }] };
  const m = new M.Mapper(p, () => 0);
  assert.equal(m.midi([0x92, 0x0B, 127])[0].deck, 1);
});

test("shift layers", () => {
  const p = { name: "s", match: ["s"], controls: [
    { midi: "90 01", do: "shift" },
    { midi: "90 02", deck: 1, do: "cue" },
    { midi: "90 02", deck: 1, do: "start", shift: true },
  ] };
  const m = new M.Mapper(p, () => 0);
  assert.equal(m.midi([0x90, 0x02, 127])[0].name, "cue");
  m.midi([0x90, 0x01, 127]);
  assert.equal(m.midi([0x90, 0x02, 127])[0].name, "position");
});

test("HID: bits, 16-bit values and wrapping jog counters", () => {
  const p = { name: "h", match: [], controls: [
    { hid: { report: 1, byte: 0, bit: 2 }, deck: 1, do: "play" },
    { hid: { report: 1, byte: 1, bytes: 2 }, deck: 1, do: "volume", soft: false },
    { hid: { report: 1, byte: 3 }, deck: 1, do: "jog", res: 128 },
  ] };
  const m = new M.Mapper(p, () => 0);
  m.hid(1, Uint8Array.from([0, 0, 0, 250]));
  const a = m.hid(1, Uint8Array.from([4, 0xff, 0xff, 2]));
  assert.deepEqual(a.find((x) => x.name === "play"), { t: "set", deck: 1, name: "play", value: 1 });
  assert.equal(a.find((x) => x.name === "volume").value, 1);
  assert.equal(a.find((x) => x.t === "jog").ticks, 8); // 250 -> 2 wrapped = +8
});

test("learner: button, 14-bit fader, relative jog", () => {
  let L = new M.Learner("play");
  L.feed([0x90, 0x0B, 127], 0);
  assert.equal(L.guess(10), null); // still held
  L.feed([0x80, 0x0B, 0], 50);
  assert.deepEqual(L.guess(60), { midi: "90 0B", kind: undefined });

  L = new M.Learner("volume");
  for (let i = 0; i < 40; i++) { L.feed([0xB0, 0x13, i * 3], i * 10); L.feed([0xB0, 0x33, (i * 7) % 128], i * 10 + 1); }
  assert.equal(L.guess(450), null); // not quiet yet
  assert.deepEqual(L.guess(2000), { midi: "B0 13", lsb: "B0 33" });

  L = new M.Learner("jog");
  L.feed([0x90, 0x36, 127], 0);
  for (let i = 0; i < 20; i++) L.feed([0xB0, 0x22, 65], i * 5);
  assert.deepEqual(L.guess(2000), { midi: "B0 22", enc: "offset64" });
});
