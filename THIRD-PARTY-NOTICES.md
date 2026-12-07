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

## Not used

Mixxx was a source of *ideas and published hardware MIDI numbers only*. No Mixxx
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
