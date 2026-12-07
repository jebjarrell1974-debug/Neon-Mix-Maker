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
  **ANALYSE** in the browser does a whole folder in one go, and **AUTO** (on by
  default) works through your libraries in the background, but only while no deck
  is playing. Either way each track gets its BPM, key, beat grid, song structure,
  loudness (LUFS), an energy rating from 1 to 10 (NEON's own estimate from
  loudness, how busy the track is and its tempo) and a waveform preview.
- **The music browser** shows your LIBRARIES (directories you added), this
  session's HISTORY, and a directory tree to BROWSE: `~`, `~/Music`, `/`
  and mounted drives (`/run/media`, `/media` and `/mnt` on Linux, `/Volumes`
  on macOS). Pick a directory to
  list its tracks, search to look in every folder below it, and tap
  **+ ADD AS LIBRARY** to keep it. Tap a row to select it; tap **A** or **B** on
  the row, double-tap the row, or (mouse) drag it onto a deck to load it. BPMs
  within 4% of the playing deck and Camelot-compatible keys light up green, and
  tracks you've played turn blue with a ✓. Analysed tracks show a waveform
  preview, energy (NRG) and loudness (LUFS) columns, and a ± on the key when the
  key changes inside the track; every column sorts. **SHOW** filters the list:
  keys that mix with the playing deck, tempos within 4%, low, mid or high energy,
  or tracks not analysed yet. **★** bookmarks where you are (the directory or
  library, the search and the track you're on) under BOOKMARKS, and reopening any
  directory takes you back to the track you were on.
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
- **Song structure** (`structure.js`, our own analysis, run in the analysis worker
  right after a track loads) finds the downbeat (bar 1, past any pickup), the
  8-bar phrase grid, the sections (INTRO, VERSE, CHORUS, BUILDUP, DROP, BREAKDOWN,
  BRIDGE, OUTRO, numbered), key changes inside the track, and loudness per
  ITU-R BS.1770-4 / EBU R128 (integrated LUFS, loudness range, true peak). You see
  it as coloured section bands on the overview and the waveform, phrase lines,
  and a **phrase meter** under the title: eight cells for the bars of this
  phrase, the section now, the next one and how many bars away it is. The key
  readout follows key changes; hover it for the loudness.
  - **SECT** pads: one per section. Tap to jump there on the next phrase
    (straight there when stopped); tap more to queue a live re-edit, each jump
    firing at the end of the section before. DEL then tap loops that section.
    More than 8 sections page with **MORE ▶**.
  - **PHRASE** (on by default): PLAY on a phrase start while the other deck plays
    waits for the other deck's next phrase, SYNC lines up the phrases, not just
    the beats, and jumps wait for the phrase.
  - **Auto cues**: a newly analysed track with no hot cues gets them on its
    sections (named, coloured). Your own cues are never touched.
  - **Auto mix** mixes out at the OUTRO section, on a phrase, and measures the
    incoming intro from its INTRO section.
  - **The AI** sees each deck's sections, where it is and what's next, key
    changes and loudness, and can `jump_to_section` ("loop the drop", "go back
    to the chorus") and `loop_structure` (phrase or section).
  - **AI analyser** (built in with the `ai` extra, see below): NEON runs
    [All-In-One](https://github.com/mir-aidj/all-in-one) (MIT code and weights) in
    the background on every track you load or analyse, and merges its section
    labels onto the bar grid, keeping NEON's own buildups and drops. It's slow (it
    separates stems first), so results are cached in
    `~/.cache/neonmixmaker/structure/`; the library shows how many are still to
    go. `NEON_STRUCTURE_CMD` swaps in any other command that writes a JSON file of
    `{start, end, label}` segments (`{out}` and `{track}` are filled in). If it
    isn't installed, NEON's own analysis is used.

## Run it on Arch / Omarchy

```sh
cd spike
python -m venv .venv
.venv/bin/pip install -e '.[test,ai]' --extra-index-url https://download.pytorch.org/whl/cpu
export ANTHROPIC_API_KEY=...          # only the AI needs it; every manual control works without
.venv/bin/neonmix-gui                 # add --kiosk for full screen on the touchscreen
```

The `ai` extra is the AI structure analyser (All-In-One and PyTorch, about
1 GB with the CPU build above; leave out `,ai` to skip it). With an NVIDIA card,
drop the `--extra-index-url` to get the CUDA build.

It opens a Chromium (or Chrome/Brave) app window on http://127.0.0.1:8800/. If
the browser blocks sound until you touch the screen, the top bar shows
**TAP TO START AUDIO**. `--lan` serves it to other devices on your network (no
password, so only on a network you trust). `--auto` starts with AI AUTO on.

## Run it on macOS

Same code, same steps. You need Python 3.11 or newer (`brew install python`, or
the python.org installer) and Google Chrome, Chromium, Brave or Edge.

```sh
cd spike
python3 -m venv .venv
.venv/bin/pip install -e '.[test,ai]' demucs   # leave out ,ai and demucs for the player alone
.venv/bin/neonmix-gui
macos/make-app.sh                              # optional: NEON MIX MAKER.app in ~/Applications
```

On macOS PyTorch's normal build already uses the Apple Silicon GPU (Metal), so
there's no extra index URL. Stem separation runs Demucs on that GPU; if a
PyTorch version is missing an op it needs, NEON redoes the track on the CPU and
stays on the CPU for the session (`NEON_STEMS_DEVICE=cpu` forces it). Intel Macs
use the CPU. Separation runs in the background QoS class (`taskpolicy -b`), the
macOS version of Linux's idle priority, so it never takes time from the audio.

Differences from Linux:

- **Sound cards.** Core Audio shows every output a controller has, so there is
  no "make 4-output" step: pick the controller as the output device in
  CONTROLLER, then the controller mode. If it still plays stereo only, set its
  output format to 4 channels in Audio MIDI Setup.
- **Controllers.** USB MIDI controllers need no driver. HID-only ones work
  through WebHID with no udev rule; Chrome asks you to allow the device once.
- **The app.** `macos/make-app.sh` builds a launcher you can keep in the Dock. It
  starts NEON in the background and opens the DJ screen; opening it again opens
  another window. Apps started from Finder don't see your shell's exports, so put
  `ANTHROPIC_API_KEY=...` in `~/.config/neonmixmaker/env`. Logs go to
  `~/Library/Logs/NEON MIX MAKER.log`. To stop NEON's server, run
  `pkill -f neonmix-gui`.
- **Not on macOS:** `neonmix-xr` (it drives the Linux XR desktop). Drag the DJ
  window onto the glasses' screen instead.
- **Signing.** The launcher isn't code-signed or notarized yet (that needs an
  Apple Developer account). Built on your own Mac it opens normally; a copy
  downloaded from elsewhere needs right-click, Open the first time.

## Touch and mouse

| Control | How |
| --- | --- |
| Knobs | drag up/right to raise; double-tap resets; mouse wheel; Shift for fine |
| Faders | drag the cap, or tap the track to jump; double-tap resets |
| Platter | top: scratch; outer ring: nudge the tempo; wheel: nudge |
| Waveform | drag to scratch or scrub; wheel to zoom (2 to 32 s) |
| Overview | tap to jump (hold while the deck is playing) |
| Pads | HOT CUE (tap empty to set, DEL then tap to delete), LOOP sizes, JUMP, SECT (jump to a section on the next phrase; DEL then tap loops it) |
| Keys | Z/X cue/play A, M/, cue/play B, 1-4 and 7-0 hot cues, / to type to the AI, Esc panic |
| CONTROLLER | DJ controllers (plug in, set up, learn, import) and audio outputs (controller sound card, headphone cue). See [CONTROLLERS.md](CONTROLLERS.md) |

## Tests

```sh
.venv/bin/pytest -q
node --test tests/js/*.test.js   # controller mapping core, auto mix planning, song structure, library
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

Analysis: the song-structure, key and loudness analysis is this project's own
code. The AI structure analyser, All-In-One, is MIT-licensed code with
MIT-licensed weights ([model card](https://huggingface.co/taejunkim/allinone)),
installed with the `ai` extra; it uses Demucs (MIT), PyTorch (BSD) and madmom's
signal-processing code (BSD). madmom also ships model files under a
non-commercial licence that NEON never loads: a build that is sold leaves out
its `madmom/models` folder. NEON runs All-In-One through its own runner
(`allin1_runner.py`), which stands in for the NATTEN attention library in plain
PyTorch and reuses stems NEON already separated. We avoid Essentia (AGPL).
