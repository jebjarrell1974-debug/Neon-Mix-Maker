# NEON MIX MAKER

An AI-first DJ app: you tell it what you want (by voice, typing, or a controller
button) and it loads, beatmatches, mixes and builds sets, while you can always
take over on the controller.

- Platforms: Linux (Arch with Omarchy is the main target) and macOS, from the same code. Windows later. macOS steps are in [`spike/README.md`](spike/README.md#run-it-on-macos).

## Layout

| Path | What it is |
| --- | --- |
| `spike/` | The app so far: its own two-deck player and music browser in a touch-first DJ screen, with Claude as a co-pilot you talk to. See `spike/README.md`. |

## Getting started

See [`spike/README.md`](spike/README.md) for the full guide. The short version:

```sh
cd spike
python -m venv .venv
.venv/bin/pip install -e '.[test]'
export ANTHROPIC_API_KEY=...   # optional: only the AI co-pilot needs it
.venv/bin/neonmix-gui
```

### Bring your own API key

This repository ships **no API keys and no personal data**. The AI co-pilot reads
an Anthropic key from `ANTHROPIC_API_KEY` in your own environment, and nothing is
sent anywhere else. Without a key the app still runs — you drive the decks
yourself instead of asking the AI to.

## Licence

MIT — see [`LICENSE`](LICENSE). Bundled third-party components (Signalsmith
Stretch, and the Departure Mono and Space Grotesk fonts) are MIT and SIL OFL
respectively; see [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md). No
copyleft code is included, so you are free to use this commercially, modify it
and redistribute it.

Contributions are welcome. By opening a pull request you agree to license your
contribution under the MIT License as well.
