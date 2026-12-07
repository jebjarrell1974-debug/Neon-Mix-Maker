# Third-party notices

NEON MIX MAKER is released under the MIT License (see `LICENSE`). It bundles and
depends on the following third-party components, each under its own permissive
licence. There is **no copyleft (GPL/LGPL/AGPL) code in this project**, so the MIT
grant above applies to the project as a whole.

## Bundled in this repository

### Signalsmith Stretch 1.3.2 — MIT
- Files: `spike/neonmix/gui/static/vendor/stretch-wasm.js`
- Copyright (c) Geraint Luff / Signalsmith Audio Ltd.
- Home: https://signalsmith-audio.co.uk/code/stretch/
- Used for time-stretching / pitch-shifting in the deck AudioWorklet. Only the
  WASM build's loader is vendored here.

### Departure Mono — SIL Open Font License 1.1
- Files: `spike/neonmix/gui/static/fonts/DepartureMono-Regular.woff2`
- Full licence text: `spike/neonmix/gui/static/fonts/DepartureMono-LICENSE.txt`
- Copyright 2022–2024 Helena Zhang (helenazhang.com)

### Space Grotesk — SIL Open Font License 1.1
- Files: `spike/neonmix/gui/static/fonts/SpaceGrotesk-Variable.ttf`
- Full licence text: `spike/neonmix/gui/static/fonts/SpaceGrotesk-OFL.txt`
- Copyright 2020 The Space Grotesk Project Authors
  (https://github.com/floriankarsten/space-grotesk)

The SIL OFL permits redistribution of the font files with the software. Their
licence files are kept alongside the fonts, as the OFL requires.

## Runtime dependency (installed by pip, not bundled)

### anthropic (Python SDK) — MIT
- Declared in `spike/pyproject.toml` as `anthropic>=2.14`
- Only needed for the AI co-pilot. **Every manual control works without it.**

## Optional AI structure analyser (the `ai` extra, installed by pip, not bundled)

Installed only with `pip install -e '.[ai]'`. NEON's own song-structure, key and
loudness analysis (`structure.js`) is this project's code and needs none of these.

### All-In-One (`allin1`) — MIT
- Code: https://github.com/mir-aidj/all-in-one — Copyright (c) Taejun Kim
- Trained weights: https://huggingface.co/taejunkim/allinone — MIT
- Run through `spike/neonmix/gui/allin1_runner.py`, which provides NATTEN's
  neighbourhood-attention functions in plain PyTorch, so NATTEN is not needed.

### Demucs — MIT
- https://github.com/facebookresearch/demucs (used by All-In-One to split stems)

### PyTorch, torchaudio — BSD-3-Clause

### madmom — BSD (code); model files CC BY-NC-SA (non-commercial)
- All-In-One uses madmom's signal-processing code only. NEON never loads
  madmom's bundled model files, which are under a non-commercial licence; a
  build distributed commercially should leave out the `madmom/models` folder.

## Not used

Essentia (AGPL) is not used. Mixxx was a source of *ideas and published hardware MIDI numbers only*. No Mixxx
code or controller-mapping code was copied, and Mixxx (GPL) is not linked,
bundled or required. Tag reading is this project's own small ID3/Vorbis reader
rather than a GPL tag library.

## Bring your own credentials

This repository contains **no API keys, tokens or personal data**. The AI
co-pilot reads a key you supply yourself from the environment:

```sh
export ANTHROPIC_API_KEY=...
```

Nothing is sent anywhere else, and the app runs fully offline without a key —
you just drive the decks yourself instead of asking the AI to.
