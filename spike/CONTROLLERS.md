# DJ controllers in NEON MIX MAKER

NEON works with DJ controllers through one layer that every controller goes
through: a **profile** (plain JSON) says which MIDI message or HID bit drives
which NEON control, and which LEDs light from which deck state. The page reads
the hardware with **Web MIDI** and **WebHID** in Chromium (NEON's launcher
already opens Chromium), so there is nothing extra to install for MIDI.

Open it with **CONTROLLER** in the top bar.

## How NEON covers "every controller"

| Way in | What it covers | Effort for the DJ |
|---|---|---|
| Bundled profile | Controllers NEON ships a profile for (now: Pioneer DDJ-400) | None: plug in, it lights up |
| Setup wizard | Any MIDI or HID controller, including brand-new ones (ANIMA) | About 3 minutes: it asks you to press or move each control |
| Learn one control | Fixing or adding a single control | Seconds |
| Import a Mixxx mapping | The few hundred controllers Mixxx has XML mappings for | Pick the `.midi.xml` you already have |

Nearly every controller sold since about 2012 is USB class-compliant MIDI, so
Linux and macOS see it with no driver. HID-only ones (Traktor S2/S4 MK3, some
older units in HID mode) work through WebHID: on Linux once the udev rule in
`linux/60-neonmixmaker-controllers.rules` is installed, on macOS straight away
(Chrome asks you to allow the device the first time).

The Mixxx import reads the DJ's own file at run time and keeps only the plain
"this message drives that control" parts; NEON bundles nothing from Mixxx.
Parts Mixxx does in JavaScript are guessed from the script's name where it's
obvious (jog wheels, touch, tempo, shift) and listed as skipped otherwise, so
the wizard can fill the gaps.

## What a mapped controller does

- Decks: play, cue, sync, key lock, quantize, slip, headphone cue, load, eject.
- Mixer: channel faders, trim, 3-band EQ (and kills), filter, crossfader,
  master, headphone level and cue mix, FX sends and FX levels.
- Jog wheels: touch to scratch, spin the side to nudge; resolution per profile.
- Pads: 8 hot cues (and clear), beat loops by size, beat jumps by size.
- Library: BROWSE knob scrolls the track list, LOAD loads the selected track.
- The AI: any button can send a quick action to the AI co-pilot, say yes or no
  to what the AI wants to do, or hit PANIC. On the DDJ-400 these are on the
  SAMPLER pads (NEON has no sampler yet), which matters in a loud club.
- Soft takeover on every fader and knob: when the AI or the screen moves a
  control, the hardware is ignored until it reaches the new value, so nothing
  jumps.
- 14-bit faders (MSB + LSB pairs) for smooth tempo and volume.
- LEDs: play, cue, sync, headphone cue, loop, hot cue pads, level meters.
- 4-deck controllers: decks 3/4 drive decks 1/2 until NEON has four decks.

## Audio: controller sound card or a separate interface

CONTROLLER > AUDIO picks the output device and how master and headphones are
sent, saved per machine:

- **Stereo**: master only (laptop speakers, a stereo interface).
- **Controller / 4-out interface**: master on outputs 1/2, headphones on 3/4.
  This is how the DDJ-400 and Mixon 8 Pro's built-in sound cards work.
- **Split (Y-cable)**: master in mono on the left, headphones in mono on the right.

PipeWire often starts a controller on a stereo profile, which hides outputs
3/4. The panel lists the sound cards and offers **MAKE 4-OUTPUT**, which
switches the card to its 4.0 (or Pro Audio) profile with `pactl`.

The headphone cue is taken before the channel fader, like a club mixer, and
CUE MIX blends cue and master with an equal-power curve.

## Profiles shipped

| Controller | State |
|---|---|
| Pioneer DDJ-400 | Full mapping with LEDs and level meters, written from the unit's MIDI numbers. Not yet tried on real hardware; jog resolution (720 ticks/turn) may need a tweak. |
| Reloop Mixon 8 Pro | Starter: recognised by name, audio layout set, controls filled in by the wizard on the hardware (Reloop doesn't publish a full MIDI chart). |
| Behringer ANIMA | Not shipped yet: it isn't released and has no published spec. The wizard maps it the day it arrives; it's open hardware, so a full profile can follow from its spec. |

Bundled profiles are in `neonmix/gui/controllers/`. Profiles the DJ makes or
imports go to `~/.config/neonmixmaker/controllers/` and win over a bundled one
with the same name.

## Profile format (`neon-controller/1`)

```json
{
  "schema": "neon-controller/1",
  "name": "Pioneer DDJ-400",
  "match": ["DDJ-400"],                      // pieces of the MIDI port name
  "hid": {"vendorId": 6092, "productId": 4100},  // HID controllers instead
  "decks": 2,
  "audio": {"outputs": 4, "main": [1, 2], "phones": [3, 4]},
  "init": [[240, 0, 32, 127, 247]],          // optional messages sent on connect
  "controls": [
    {"midi": "90 0B", "deck": 1, "do": "play"},
    {"midi": "B0 13", "lsb": "B0 33", "deck": 1, "do": "volume"},
    {"midi": "B0 00", "lsb": "B0 20", "deck": 1, "do": "rate", "invert": true},
    {"midi": "B0 22", "deck": 1, "do": "jog", "enc": "offset64", "res": 720},
    {"midi": "B6 40", "do": "browse", "enc": "twos"},
    {"midi": "97 64", "deck": 1, "do": "beatloop", "size": 4},
    {"midi": "97 30", "do": "ai", "say": "mix into the other deck over 16 bars"},
    {"midi": "90 02", "deck": 1, "do": "start", "shift": true},
    {"hid": {"report": 1, "byte": 5, "bit": 3}, "deck": 1, "do": "cue"}
  ],
  "leds": [
    {"midi": "90 0B", "deck": 1, "from": "play_lit"},
    {"midi": "B0 02", "deck": 1, "from": "vu", "kind": "level", "max": 127}
  ]
}
```

`midi` is the status byte (with channel) and note/CC number in hex; note-off
counts as note-on with value 0. `enc` is how a relative encoder counts:
`twos` (1 = +1, 127 = -1), `offset64` (65 = +1, 63 = -1) or `signbit`.
`shift: true/false` makes a control apply only with SHIFT held / not held.
`soft: false` turns off soft takeover for one control. The full list of
actions is `ACTIONS` in `neonmix/gui/static/midi-core.js`.

## Tests

`python -m pytest` covers profiles, the Mixxx import, the sound-card helper
and the HTTP routes; `node --test tests/js/*.test.js` covers the mapping core
(14-bit, soft takeover, encoders, jog, shift, LEDs, HID, the learner).

## Not done yet

- HID LED output (HID input works; LEDs on HID controllers need per-model reports).
- Four real decks, a sampler and an FX unit selector, so 4-deck controllers and
  FX sections can map one to one.
- Trying the DDJ-400 and Mixon 8 Pro on the real hardware.
