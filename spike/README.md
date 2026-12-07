# NEON MIX MAKER

An AI-first DJ app. You tell it what you want ("mix into the next track over 16
bars with a bass swap"), and it does the DJ work on its own built-in player. Every
control is also on screen, made for a touchscreen and a mouse.

```
 DJ screen (browser window)                         local server (Python, stdlib)
 ┌───────────────────────────────┐   music, audio   ┌───────────────────────────┐
 │ engine.js + deck-worklet.js   │ ◄──────────────► │ files.py: directory tree, │
 │  two decks, EQ, filter, FX,   │                  │  libraries, tags, BPM/key │
 │  loops, cues, sync, scratch   │   deck state ──► │ link.py ◄── decks.py ◄──  │
 │ app.js: decks, mixer, music   │ ◄── AI moves     │   agent.py (Claude)       │
 │  browser, waveforms, AI chat  │   (SSE)          │ server.py: HTTP + SSE     │
 └───────────────────────────────┘                  └───────────────────────────┘
```

- **The audio engine runs in the page** (Web Audio). Each deck plays through an
  AudioWorklet playhead (any speed, backwards, scratching, sample-accurate loops),
  then gain, 3-band EQ with kills, a low/high-pass filter, the line fader and a
  constant-power crossfader into a limiter. FX1 is a tempo-synced echo, FX2 a reverb.
- **Every track is analysed when it loads**: BPM and the first beat (onset
  autocorrelation plus a comb search), musical key in Camelot notation (chromagram
  matched to Krumhansl key profiles), and a 3-band waveform. Results are cached in
  `~/.config/neonmixmaker/tracks.json` with your hot cues and cue point.
  **ANALYSE** in the browser does a whole folder in one go.
- **The music browser** shows your LIBRARIES (directories you added), this
  session's HISTORY, and a Linux directory tree to BROWSE: `~`, `~/Music`, `/`
  and mounted drives under `/run/media`, `/media` and `/mnt`. Pick a directory to
  list its tracks, search to look in every folder below it, and tap
  **+ ADD AS LIBRARY** to keep it. Tap a row to select it; tap **A** or **B** on
  the row, double-tap the row, or (mouse) drag it onto a deck to load it. BPMs
  within 4% of the playing deck and Camelot-compatible keys light up green, and
  tracks you've played turn blue with a ✓.
- **The AI** (`agent.py`, `decks.py`) gets a live snapshot of both decks with
  every request and acts only through the deck tools: load a track by name or the
  one you selected, play/stop, sync, EQ/filter/volume ramps timed in beats, loops,
  the crossfader, and full transitions in any of the auto mix styles below. It can search
  your libraries by words, BPM range and key. Anything the crowd would hear waits
  for **DO IT** on screen unless AI AUTO is on. **PANIC** (or Esc) cancels every
  AI move, and touching a control the AI is moving hands it straight back to you.
- **Auto mix** (`automix.js`) plays the queue (**+Q** on a library row), then the
  open list, and mixes each track into the next by itself. It finds where to
  mix: it skips silence, measures the beat-light intro and outro from the bass on
  the beat grid, and starts each transition on a phrase line (every 8 bars) at the
  outgoing outro, sized to fit (8, 16 or 32 bars, or a fixed length). The
  incoming track starts from its saved cue, or its first bar with sound, synced
  and on the beat. 14 transitions: Blend, Bass swap, Filter sweep, Loop out, Echo
  out, Cut, Spinback, Brake, and with stems Vocal swap, Drum swap, Acapella out,
  Stem build, Stem fade, Clean bass swap. **SMART PICK** chooses styles that suit
  each pair (quick drops when tempos are far apart, vocal swaps when both tracks
  sing over the mix), **SHUFFLE** draws at random without repeating the last two,
  and **ALWAYS …** uses one. **STYLES ▾** picks which ones are in play. Stem styles
  need stems on both decks; otherwise, or on tracks from services that forbid
  stems (Spotify), they run as their EQ or filter twin. **MIX NOW** starts the next
  transition on the next bar. The AI drives all of it: "auto mix, shuffle the stem
  transitions", "mix the next one with a vocal swap", "queue up something by …".

## Run it on Arch / Omarchy

```sh
cd spike
python -m venv .venv
.venv/bin/pip install -e '.[test]'
export ANTHROPIC_API_KEY=...          # only the AI needs it; every manual control works without
.venv/bin/neonmix-gui                 # add --kiosk for full screen on the touchscreen
```

It opens a Chromium (or Chrome/Brave) app window on http://127.0.0.1:8800/. If
the browser blocks sound until you touch the screen, the top bar shows
**TAP TO START AUDIO**. `--lan` serves it to other devices on your network (no
password, so only on a network you trust). `--auto` starts with AI AUTO on.

## Touch and mouse

| Control | How |
| --- | --- |
| Knobs | drag up/right to raise; double-tap resets; mouse wheel; Shift for fine |
| Faders | drag the cap, or tap the track to jump; double-tap resets |
| Platter | top: scratch; outer ring: nudge the tempo; wheel: nudge |
| Waveform | drag to scratch or scrub; wheel to zoom (2 to 32 s) |
| Overview | tap to jump (hold while the deck is playing) |
| Pads | HOT CUE (tap empty to set, DEL then tap to delete), LOOP sizes, JUMP |
| Keys | Z/X cue/play A, M/, cue/play B, 1-4 and 7-0 hot cues, / to type to the AI, Esc panic |
| CONTROLLER | DJ controllers (plug in, set up, learn, import) and audio outputs (controller sound card, headphone cue). See [CONTROLLERS.md](CONTROLLERS.md) |

## Tests

```sh
.venv/bin/pytest -q
node --test tests/js/*.test.js   # controller mapping core, auto mix planning
```

## Licences

NEON MIX MAKER is MIT licensed — see [`../LICENSE`](../LICENSE).

Bundled third-party components, all permissive (see
[`../THIRD-PARTY-NOTICES.md`](../THIRD-PARTY-NOTICES.md)):

- **Signalsmith Stretch 1.3.2** (`gui/static/vendor/stretch-wasm.js`) — MIT,
  Copyright (c) Geraint Luff / Signalsmith Audio Ltd.
- **Departure Mono** and **Space Grotesk** fonts — SIL OFL 1.1, with their
  licence files kept beside them.

No GPL code or libraries: tags are read by this project's own small ID3/Vorbis
reader, and Mixxx is only a source of ideas and published hardware MIDI numbers —
no Mixxx code was copied.
