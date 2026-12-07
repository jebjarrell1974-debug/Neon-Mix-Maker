// NEON MIX MAKER: DJ controllers and audio outputs.
//
// Plug in any MIDI controller (class-compliant USB MIDI, which is nearly all
// of them) and NEON finds it with Web MIDI. If a profile matches its name it
// works straight away, LEDs included; if not, the setup wizard maps it in a
// few minutes, or the DJ can import a Mixxx .midi.xml they already have.
// HID-only controllers connect with WebHID and are mapped with the same
// wizard. The audio section sends the headphone cue to a controller's
// built-in sound card (outputs 3/4) or splits master/cue on a Y-cable.
//
// Needs NeonMidi (midi-core.js) and NeonApp (set up by app.js).

(function () {
  "use strict";
  const M = window.NeonMidi;
  const $ = (s, r = document) => r.querySelector(s);
  const store = {
    get(k, d) { try { const v = localStorage.getItem("neon." + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem("neon." + k, JSON.stringify(v)); } catch (e) { /* private window */ } },
  };
  const app = () => window.NeonApp;
  const ENG = () => app().ENG;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const hex = (b) => [...b].map((x) => x.toString(16).toUpperCase().padStart(2, "0")).join(" ");

  let profiles = [];
  const devices = new Map(); // id -> {id, name, kind: "midi"|"hid", input, output, hid, profile, mapper, seen}
  let midi = null;
  let learner = null;        // {dev, step, learner, onGuess}
  const monitor = [];

  // ------------------------------------------------------------- reading NEON
  function read(deck, name) {
    const e = ENG();
    if (!e) return 0;
    if (deck == null) return e.g[name] ?? 0;
    return e.decks[deck]?.v[name] ?? 0;
  }

  // ------------------------------------------------------------- doing things
  function run(actions) {
    const e = ENG();
    if (!e || !e.live) return; // audio not started yet
    for (const a of actions) {
      switch (a.t) {
        case "set": e.set(a.deck, a.name, a.value); break;
        case "press": e.press(a.deck, a.name, a.down); break;
        case "touch": e.touch(a.deck, a.down); break;
        case "jog": e.jog(a.deck, a.ticks); break;
        case "nudge": e.set(a.deck, a.name, read(a.deck, a.name) + a.by); break;
        case "browse": app().browse(a.n); break;
        case "ai": if (a.say) app().ask(a.say); break;
        case "ai_talk": if (a.down) { const i = $("#ask"); i && i.focus(); } break;
        case "confirm": app().confirm(a.ok); break;
        case "panic": app().post("/api/panic"); break;
      }
    }
  }

  // ------------------------------------------------------------- devices
  function profileFor(name) {
    const chosen = store.get("ctl.assign", {})[name];
    if (chosen === "") return null;
    return profiles.find((p) => p.id === chosen) || profiles.find((p) => M.matches(p, name)) || null;
  }

  function attach(dev) {
    dev.profile = profileFor(dev.name);
    dev.mapper = dev.profile ? new M.Mapper(dev.profile, read) : null;
    if (dev.mapper && dev.output) sendAll(dev, dev.profile.init || []);
    if (dev.mapper) dev.forceLeds = true;
    render();
    if (!dev.profile && !dev.told) {
      dev.told = true;
      app().say(`New controller: ${dev.name}. Open CONTROLLER to set it up (about 3 minutes), or import a mapping.`);
    } else if (dev.profile?.needs_wizard && !dev.profile.controls.length && !dev.told) {
      dev.told = true;
      app().say(`${dev.profile.name} found. It needs a one-time setup: open CONTROLLER and press SET UP.`);
    }
    suggestAudio(dev);
  }

  function sendAll(dev, msgs) { for (const m of msgs) try { dev.output.send(m); } catch (e) { /* unplugged */ } }

  function onMidi(dev, data) {
    dev.seen = performance.now();
    monitor.unshift(`${dev.name.slice(0, 18)}  ${hex(data)}`); monitor.length = Math.min(monitor.length, 8);
    if (learner && learner.dev === dev) { learner.learner.feed(data, performance.now()); return; }
    if (dev.mapper) run(dev.mapper.midi(data));
  }

  function scanMidi() {
    if (!midi) return;
    const live = new Set();
    for (const input of midi.inputs.values()) {
      if (input.state !== "connected") continue;
      const id = "midi:" + input.id;
      live.add(id);
      if (devices.has(id)) continue;
      // the output port of the same device usually has the same name
      const output = [...midi.outputs.values()].find((o) => o.name === input.name) ||
        [...midi.outputs.values()].find((o) => o.manufacturer === input.manufacturer && o.name.split(/\s+/)[0] === input.name.split(/\s+/)[0]) || null;
      const dev = { id, name: input.name, kind: "midi", input, output };
      input.onmidimessage = (ev) => onMidi(dev, ev.data);
      devices.set(id, dev);
      attach(dev);
    }
    for (const [id, dev] of devices) if (dev.kind === "midi" && !live.has(id)) { dev.input.onmidimessage = null; devices.delete(id); render(); }
  }

  async function startMidi() {
    if (!navigator.requestMIDIAccess) { status("This browser has no Web MIDI. Use Chromium (NEON's launcher does)."); return; }
    try { midi = await navigator.requestMIDIAccess({ sysex: true }); }
    catch (e) {
      try { midi = await navigator.requestMIDIAccess(); } catch (e2) { status("MIDI access was refused. Allow it in the window's site settings, then reload."); return; }
    }
    midi.onstatechange = () => scanMidi();
    scanMidi();
  }

  // HID: devices the DJ already allowed reconnect by themselves
  async function startHid() {
    if (!navigator.hid) return;
    for (const h of await navigator.hid.getDevices()) await openHid(h);
    navigator.hid.addEventListener("connect", (e) => openHid(e.device));
    navigator.hid.addEventListener("disconnect", (e) => { devices.delete("hid:" + hidKey(e.device)); render(); });
  }
  const hidKey = (h) => `${h.vendorId.toString(16)}:${h.productId.toString(16)}:${h.productName}`;
  async function openHid(h) {
    const id = "hid:" + hidKey(h);
    if (devices.has(id)) return;
    try { if (!h.opened) await h.open(); } catch (e) { status(`Couldn't open ${h.productName}: ${e.message}`); return; }
    const dev = { id, name: h.productName || "HID controller", kind: "hid", hid: h };
    h.oninputreport = (ev) => {
      const data = new Uint8Array(ev.data.buffer);
      dev.seen = performance.now();
      if (learner && learner.dev === dev) { learner.hidFeed(ev.reportId, data); return; }
      if (dev.mapper) run(dev.mapper.hid(ev.reportId, data));
    };
    devices.set(id, dev);
    dev.profile = profiles.find((p) => p.hid && p.hid.vendorId === h.vendorId && p.hid.productId === h.productId) || profileFor(dev.name);
    dev.mapper = dev.profile ? new M.Mapper(dev.profile, read) : null;
    render();
  }

  // LEDs: send what changed, about 30 times a second
  setInterval(() => {
    for (const dev of devices.values()) {
      if (!dev.mapper || !dev.output || !ENG()?.live) continue;
      sendAll(dev, dev.mapper.leds(dev.forceLeds)); dev.forceLeds = false;
    }
  }, 33);

  // ------------------------------------------------------------- the wizard
  // Walks through NEON's controls one at a time; the DJ moves each one.
  function startWizard(dev, only) {
    const steps = only ? [only] : M.WIZARD.slice();
    const base = dev.profile ? JSON.parse(JSON.stringify(dev.profile)) : { name: dev.name, match: [dev.name], decks: 2, controls: [], leds: [] };
    if (!base.match || !base.match.length) base.match = [dev.name];
    const W = { dev, steps, i: 0, profile: base, heard: null };
    const box = $("#ctl-wiz");
    box.hidden = false;
    const next = (accept) => {
      if (accept && W.heard) addControl(W.profile, steps[W.i], W.heard);
      W.i++; W.heard = null;
      if (W.i >= steps.length) return finish();
      listen();
    };
    const back = () => { if (W.i > 0) { W.i--; W.heard = null; listen(); } };
    const finish = async () => {
      learner = null; box.hidden = true;
      if (dev.kind === "hid" && !W.profile.hid) W.profile.hid = { vendorId: dev.hid.vendorId, productId: dev.hid.productId };
      delete W.profile.needs_wizard;
      W.profile.verified = true;
      const r = await app().post("/api/controllers", { save: W.profile });
      if (!r.ok) { status(`Couldn't save: ${r.error}`); return; }
      await loadProfiles();
      const a = store.get("ctl.assign", {}); a[dev.name] = r.profile.id; store.set("ctl.assign", a);
      devices.delete(dev.id); if (dev.kind === "midi") scanMidi(); else openHid(dev.hid);
      status(`Saved "${r.profile.name}" with ${r.profile.controls.length} controls.`);
    };
    function listen() {
      const s = steps[W.i];
      learner = { dev, learner: new M.Learner(s.name), hidFeed: hidLearn(W), w: W };
      $("#wiz-step").textContent = `${W.i + 1} / ${steps.length}`;
      $("#wiz-say").textContent = s.say || `${s.deck ? "Deck " + s.deck + ": " : ""}move the control for ${s.name}`;
      $("#wiz-heard").textContent = "listening…";
    }
    $("#wiz-skip").onclick = () => next(false);
    $("#wiz-ok").onclick = () => next(true);
    $("#wiz-back").onclick = back;
    $("#wiz-done").onclick = () => { if (W.heard) addControl(W.profile, steps[W.i], W.heard); finish(); };
    $("#wiz-cancel").onclick = () => { learner = null; box.hidden = true; };
    W.tick = setInterval(() => {
      if (box.hidden) { clearInterval(W.tick); return; }
      if (!learner || learner.w !== W || W.heard) return;
      const g = dev.kind === "hid" ? W.hidGuess && W.hidGuess(performance.now()) : learner.learner.guess(performance.now());
      if (g) {
        W.heard = g;
        $("#wiz-heard").textContent = "heard " + (g.midi ? `${g.midi}${g.lsb ? " + " + g.lsb + " (14-bit)" : ""}${g.enc ? " " + g.enc : ""}` : `HID byte ${g.hid.byte}${g.hid.bit != null ? " bit " + g.hid.bit : ""}`) + " — OK?";
        if (only == null) setTimeout(() => { if (W.heard === g) next(true); }, 700);
      }
    }, 80);
    listen();
  }

  function addControl(p, step, g) {
    const c = { do: step.name };
    if (step.deck) c.deck = step.deck;
    if (g.midi) c.midi = g.midi; else c.hid = g.hid;
    for (const k of ["lsb", "enc", "kind"]) if (g[k]) c[k] = g[k];
    p.controls = (p.controls || []).filter((x) => !(x.do === c.do && x.deck === c.deck && !x.shift));
    p.controls.push(c);
    // most controllers light a button on the same note it sends
    const ledFrom = { play: "play_lit", cue: "cue_lit", sync: "sync", pfl: "pfl", reloop: "loop_on", loop_auto: "loop_on" }[c.do] ||
      (/^hotcue_\d$/.test(c.do) ? c.do + "_status" : null);
    if (ledFrom && c.midi && /^9/.test(c.midi)) {
      p.leds = (p.leds || []).filter((l) => !(l.midi === c.midi));
      p.leds.push({ midi: c.midi, deck: c.deck, from: ledFrom });
    }
  }

  // HID learning: what changed between the first and later reports
  function hidLearn(W) {
    let first = null, last = null, lastAt = 0, rid = 0;
    W.hidGuess = (now) => {
      if (!first || now - lastAt < 500) return null;
      const changed = [];
      for (let i = 0; i < first.length; i++) if (first[i] !== last[i] || W.moved?.has(i)) changed.push(i);
      if (!changed.length) return null;
      const i = changed[0];
      const kind = (M.ACTIONS[W.steps[W.i].name] || {}).kind;
      if (changed.length === 1 && (kind === "button" || kind === "toggle" || kind === "touch" || kind === "hold")) {
        const diff = first[i] ^ (W.peak?.[i] ?? last[i]);
        const bit = Math.log2(diff & -diff);
        return { hid: { report: rid, byte: i, bit } };
      }
      const two = changed.length >= 2 && changed[1] === i + 1;
      return { hid: { report: rid, byte: i, bytes: two ? 2 : 1 } };
    };
    W.moved = new Set(); W.peak = null;
    return (reportId, data) => {
      rid = reportId; lastAt = performance.now();
      if (!first) { first = Uint8Array.from(data); W.peak = Uint8Array.from(data); }
      for (let i = 0; i < data.length; i++) if (data[i] !== first[i]) { W.moved.add(i); W.peak[i] = data[i]; }
      last = Uint8Array.from(data);
    };
  }

  // ------------------------------------------------------------- audio
  function suggestAudio(dev) {
    const a = dev.profile?.audio;
    if (!a || (a.outputs || 0) < 4 || store.get("out.mode", "stereo") === "4ch") return;
    app().say(`${dev.profile.name} has its own sound card. In CONTROLLER > AUDIO, pick it and choose "Controller: master 1-2, phones 3-4" to hear the headphone cue.`);
  }

  async function fillOutputs(names) {
    const sel = $("#out-dev");
    if (!navigator.mediaDevices?.enumerateDevices) { sel.innerHTML = "<option>(not available)</option>"; return; }
    if (names) { try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach((t) => t.stop()); } catch (e) { /* no mic is fine */ } }
    const outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audiooutput");
    const cur = store.get("out.dev", "");
    sel.innerHTML = `<option value="">System default</option>` + outs.filter((d) => d.deviceId !== "default")
      .map((d, i) => `<option value="${esc(d.deviceId)}"${d.deviceId === cur ? " selected" : ""}>${esc(d.label || "Output " + (i + 1))}</option>`).join("");
  }

  async function applyAudio() {
    const e = ENG(); if (!e) return;
    const mode = store.get("out.mode", "stereo"), dev = store.get("out.dev", "");
    e.outMode = mode;
    if (!e.ctx) return;
    try { if (dev && e.ctx.sinkId !== dev) await e.setOutputDevice(dev); } catch (err) { status(err.message); }
    const got = e.route(mode);
    $("#out-info").textContent = `${e.outputChannels()} outputs on this device` + (got !== mode ? ` — needs 4 outputs for that mode, playing stereo. Try "make 4-output" on the card below.` : "");
  }

  async function fillCards() {
    const box = $("#out-cards");
    const r = await fetch("/api/audio/cards").then((x) => x.json()).catch(() => ({ error: "couldn't ask the system" }));
    if (r.error) { box.innerHTML = `<div class="dim">${esc(r.error)}</div>`; return; }
    box.innerHTML = r.cards.map((c) => `<div class="card-row"><b>${esc(c.description)}</b><span class="dim">${esc(c.active)}</span>` +
      (c.multi ? `<button class="hud sm" data-card="${esc(c.name)}">MAKE 4-OUTPUT</button>` : "") + `</div>`).join("") || `<div class="dim">${esc(r.note || "no sound cards found")}</div>`;
    box.querySelectorAll("[data-card]").forEach((b) => b.onclick = async () => {
      const x = await app().post("/api/audio/cards", { card: b.dataset.card, profile: "auto" });
      status(x.ok ? `Switched to ${x.profile}. Pick the device above, then the controller mode.` : x.error);
      setTimeout(() => { fillCards(); fillOutputs(false); }, 800);
    });
  }

  // ------------------------------------------------------------- panel
  function status(t) { const s = $("#ctl-status"); if (s) s.textContent = t; }

  async function loadProfiles() {
    const r = await fetch("/api/controllers").then((x) => x.json()).catch(() => ({ profiles: [] }));
    profiles = r.profiles || [];
  }

  function render() {
    const list = $("#ctl-devs"); if (!list) return;
    const opts = (dev) => `<option value="">— none —</option>` + profiles.map((p) => `<option value="${esc(p.id)}"${dev.profile?.id === p.id ? " selected" : ""}>${esc(p.name)}${p.origin === "user" ? " (yours)" : ""}${p.needs_wizard && !p.controls.length ? " (needs setup)" : ""}</option>`).join("");
    list.innerHTML = [...devices.values()].map((d) => `<div class="dev" data-id="${esc(d.id)}">
      <i class="dot"></i><b>${esc(d.name)}</b><span class="dim">${d.kind.toUpperCase()}${d.output ? " · LEDs" : ""}</span>
      <select data-assign>${opts(d)}</select>
      <button class="hud sm" data-wiz>SET UP</button>
      <span class="learn1"><select data-act>${Object.keys(M.ACTIONS).map((a) => `<option>${a}</option>`).join("")}</select>
      <select data-deck><option value="1">A</option><option value="2">B</option><option value="">—</option></select>
      <button class="hud sm" data-one>LEARN</button></span></div>`).join("") ||
      `<div class="dim">No controller found. Plug one in by USB (it shows up here by itself), or connect a HID-only one below.</div>`;
    list.querySelectorAll(".dev").forEach((row) => {
      const dev = devices.get(row.dataset.id);
      row.querySelector("[data-assign]").onchange = (e) => {
        const a = store.get("ctl.assign", {}); a[dev.name] = e.target.value; store.set("ctl.assign", a); attach(dev);
      };
      row.querySelector("[data-wiz]").onclick = () => startWizard(dev);
      row.querySelector("[data-one]").onclick = () => {
        const name = row.querySelector("[data-act]").value, deckV = row.querySelector("[data-deck]").value;
        const deck = M.ACTIONS[name].deck ? Number(deckV || 1) : null;
        startWizard(dev, { name, deck, say: `Move the control for ${name}${deck ? " on deck " + (deck === 1 ? "A" : "B") : ""}` });
      };
    });
  }

  function build() {
    const top = $(".top-mid");
    const btn = document.createElement("button");
    btn.className = "hud"; btn.id = "ctl-toggle"; btn.textContent = "CONTROLLER"; btn.title = "DJ controllers and audio outputs";
    top.insertBefore(btn, $("#audio"));
    const panel = document.createElement("div");
    panel.className = "ctl-panel"; panel.id = "ctl-panel"; panel.hidden = true;
    panel.innerHTML = `<div class="card">
      <div class="ctl-head"><span class="kicker">NEON // CONTROLLERS</span><button class="hud sm" id="ctl-close">CLOSE</button></div>
      <div id="ctl-devs"></div>
      <div class="ctl-row">
        <label class="hud sm file">IMPORT MIXXX MAPPING<input type="file" id="ctl-import" accept=".xml,.midi.xml" hidden></label>
        <button class="hud sm" id="ctl-hid">CONNECT HID CONTROLLER</button>
        <span class="dim" id="ctl-mon"></span>
      </div>
      <div class="kicker sep">AUDIO</div>
      <div class="ctl-row">
        <select id="out-dev"></select><button class="hud sm" id="out-names" title="Browsers hide device names until they're allowed to see sound devices">SHOW NAMES</button>
        <select id="out-mode">
          <option value="stereo">Stereo: master only</option>
          <option value="4ch">Controller / 4-out interface: master 1-2, phones 3-4</option>
          <option value="split">Split (Y-cable): master left, phones right</option>
        </select>
      </div>
      <div class="dim" id="out-info"></div>
      <div id="out-cards"></div>
      <div class="ctl-status" id="ctl-status"></div>
      <div class="wiz" id="ctl-wiz" hidden>
        <div class="kicker">SETUP <span id="wiz-step"></span></div>
        <p id="wiz-say"></p><div class="heard" id="wiz-heard"></div>
        <div class="row"><button class="hud" id="wiz-back">BACK</button><button class="hud" id="wiz-skip">SKIP</button>
          <button class="hud" id="wiz-ok">OK</button><button class="hud" id="wiz-done">FINISH + SAVE</button><button class="hud" id="wiz-cancel">CANCEL</button></div>
      </div>
    </div>`;
    document.body.appendChild(panel);
    btn.onclick = async () => { panel.hidden = !panel.hidden; btn.classList.toggle("on", !panel.hidden); if (!panel.hidden) { render(); fillOutputs(false); fillCards(); applyAudio(); } };
    $("#ctl-close").onclick = () => { panel.hidden = true; btn.classList.remove("on"); learner = null; $("#ctl-wiz").hidden = true; };
    $("#out-mode").value = store.get("out.mode", "stereo");
    $("#out-mode").onchange = (e) => { store.set("out.mode", e.target.value); applyAudio(); };
    $("#out-dev").onchange = (e) => { store.set("out.dev", e.target.value); applyAudio(); };
    $("#out-names").onclick = () => fillOutputs(true);
    $("#ctl-hid").onclick = async () => {
      if (!navigator.hid) { status("This browser has no WebHID. Use Chromium."); return; }
      const picked = await navigator.hid.requestDevice({ filters: [] }).catch(() => []);
      for (const h of picked) await openHid(h);
    };
    $("#ctl-import").onchange = async (e) => {
      const f = e.target.files[0]; if (!f) return;
      const r = await app().post("/api/controllers", { import_mixxx: await f.text() });
      e.target.value = "";
      if (!r.ok) { status(`Import failed: ${r.error}`); return; }
      await loadProfiles();
      for (const dev of devices.values()) if (!dev.profile) attach(dev);
      render();
      status(`Imported "${r.profile.name}": ${r.profile.controls.length} controls, ${r.profile.leds.length} lights. ${r.skipped.length} parts were scripts NEON can't read; SET UP > LEARN fills any gaps.`);
    };
    setInterval(() => {
      if (panel.hidden) return;
      $("#ctl-mon").textContent = monitor[0] || "";
      document.querySelectorAll("#ctl-devs .dev").forEach((row) => {
        const d = devices.get(row.dataset.id);
        row.classList.toggle("live", !!d && performance.now() - (d.seen || 0) < 150);
      });
    }, 100);
  }

  async function boot() {
    if (!window.NeonApp || !M) return;
    // the page claims the engine role before it makes the engine; a window
    // that stands by never makes one, and controllers stay off there
    while (!ENG()) await new Promise((r) => setTimeout(r, 100));
    build();
    ENG().outMode = store.get("out.mode", "stereo");
    await loadProfiles();
    startMidi();
    startHid();
    // apply the saved output once audio starts (needs a tap in most browsers)
    const wait = setInterval(() => { if (ENG().ctx && ENG().ctx.state === "running") { clearInterval(wait); applyAudio(); } }, 300);
  }
  window.NeonControllers = { devices, run, startWizard, reload: loadProfiles };
  boot();
})();
