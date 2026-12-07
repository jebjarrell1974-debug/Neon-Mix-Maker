"""DJ controller profiles: the ones NEON ships, the DJ's own, and importing.

A profile is JSON (schema "neon-controller/1", see spike/CONTROLLERS.md):
which device names it matches, how each knob, fader, button and jog wheel
drives NEON, and which LEDs light from which deck state. The page does the
live MIDI/HID work (Web MIDI and WebHID in Chromium); this module only lists,
saves and converts profiles.

Bundled profiles live next to this file in controllers/. Profiles the DJ
makes with learn mode or the setup wizard, or imports, are saved in
~/.config/neonmixmaker/controllers/ and win over a bundled one of the same
name.

Importing a Mixxx mapping: Mixxx ships XML mappings for a few hundred
controllers. NEON can read a .midi.xml file the DJ already has and turn the
plain parts (which MIDI message drives which control) into a NEON profile.
Nothing from Mixxx is bundled or copied into NEON; the DJ's own file is read
at run time, and script-only parts are listed as skipped so the wizard can
fill them in.
"""

from __future__ import annotations

import json
import re
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

from . import files

BUNDLED = Path(__file__).with_name("controllers")
SCHEMA = "neon-controller/1"
MAX_PROFILE_BYTES = 512 * 1024

DECK_ACTIONS = {
    "play", "sync", "pfl", "keylock", "quantize", "slip", "fx1", "fx2", "kill_high", "kill_mid", "kill_low", "key_match",
    "cue", "loop_auto", "reloop", "loop_in", "loop_out", "loop_halve", "loop_double", "jump_back", "jump_fwd",
    "bend_up", "bend_down", "load", "eject", "start", "beatloop", "beatjump",
    "roll", "censor", "brake", "spinback", "echo_out", "grid_tap", "grid_half", "grid_double", "grid_here",
    "grid_earlier", "grid_later", "bpm_up", "bpm_down",
    "volume", "stem_vocals", "stem_drums", "stem_bass", "stem_melody", "gain", "eq_high", "eq_mid", "eq_low", "filter",
    "rate", "jog", "touch", "key_shift",
    *(f"hotcue_{i}" for i in range(1, 9)), *(f"hotcue_{i}_clear" for i in range(1, 9)),
    "phrase_sync", "section_next", "section_prev", "loop_section", "loop_phrase", "edit_clear",
    *(f"section_{i}" for i in range(1, 9)), *(f"section_loop_{i}" for i in range(1, 9)),
}
GLOBAL_ACTIONS = {"crossfader", "master_gain", "head_mix", "head_gain", "fx1_mix", "fx1_meta", "fx2_mix", "fx2_meta",
                  "fx1_type", "fx2_type",
                  "browse", "shift", "ai", "ai_yes", "ai_no", "panic", "ai_talk"}
MIDI_KEY = re.compile(r"^[89ABab][0-9A-Fa-f] [0-7][0-9A-Fa-f]$")


def user_dir() -> Path:
    return files.CONFIG_DIR / "controllers"


def _slug(name: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return (s or "controller")[:60]


def validate(p: Any) -> list[str]:
    """Problems with a profile, or [] if it's fine."""
    if not isinstance(p, dict):
        return ["a profile is a JSON object"]
    errs = []
    if not str(p.get("name", "")).strip():
        errs.append("missing name")
    if not isinstance(p.get("match", []), list):
        errs.append("match must be a list of device-name pieces")
    for i, c in enumerate(p.get("controls") or []):
        if not isinstance(c, dict):
            errs.append(f"control {i}: not an object")
            continue
        do = c.get("do")
        if do not in DECK_ACTIONS and do not in GLOBAL_ACTIONS:
            errs.append(f"control {i}: unknown action {do!r}")
        elif do in DECK_ACTIONS and c.get("deck") not in (1, 2, 3, 4):
            errs.append(f"control {i}: {do} needs a deck (1-4)")
        if "midi" in c:
            if not MIDI_KEY.match(str(c["midi"])):
                errs.append(f"control {i}: midi must look like \"B0 13\"")
            if "lsb" in c and not MIDI_KEY.match(str(c["lsb"])):
                errs.append(f"control {i}: lsb must look like \"B0 33\"")
        elif not isinstance(c.get("hid"), dict):
            errs.append(f"control {i}: needs midi or hid")
    for i, led in enumerate(p.get("leds") or []):
        if not isinstance(led, dict) or not MIDI_KEY.match(str(led.get("midi", ""))):
            errs.append(f"led {i}: midi must look like \"90 0B\"")
    return errs


def _read(path: Path, origin: str) -> dict | None:
    try:
        if path.stat().st_size > MAX_PROFILE_BYTES:
            return None
        p = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    if validate(p):
        return None
    p["id"] = path.stem
    p["origin"] = origin
    return p


def list_profiles() -> list[dict]:
    """Every usable profile, the DJ's own first. Same id: the DJ's wins."""
    out: dict[str, dict] = {}
    for origin, folder in (("bundled", BUNDLED), ("user", user_dir())):
        if folder.is_dir():
            for f in sorted(folder.glob("*.json")):
                p = _read(f, origin)
                if p:
                    out[p["id"]] = p
    return sorted(out.values(), key=lambda p: (p["origin"] != "user", p["name"].lower()))


def save_profile(p: dict) -> dict:
    errs = validate(p)
    if errs:
        raise ValueError("; ".join(errs[:5]))
    p = {k: v for k, v in p.items() if k not in ("id", "origin")}
    p["schema"] = SCHEMA
    text = json.dumps(p, indent=1)
    if len(text) > MAX_PROFILE_BYTES:
        raise ValueError("profile is too big")
    folder = user_dir()
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{_slug(p['name'])}.json"
    path.write_text(text)
    return dict(p, id=path.stem, origin="user")


def delete_profile(profile_id: str) -> bool:
    """Delete one of the DJ's own profiles (bundled ones can't be deleted)."""
    path = user_dir() / f"{_slug(profile_id)}.json"
    if path.is_file():
        path.unlink()
        return True
    return False


# ------------------------------------------------------------ Mixxx import
# Mixxx control names (public, documented API names) -> NEON actions.
_MIXXX_DECK = {
    "play": "play", "cue_default": "cue", "cue_gotoandplay": "cue", "start": "start", "start_play": "start",
    "sync_enabled": "sync", "beatsync": "sync", "pfl": "pfl", "keylock": "keylock", "quantize": "quantize",
    "slip_enabled": "slip", "volume": "volume", "pregain": "gain", "rate": "rate",
    "beatloop_activate": "loop_auto", "reloop_toggle": "reloop", "reloop_exit": "reloop", "loop_in": "loop_in",
    "loop_out": "loop_out", "loop_halve": "loop_halve", "loop_double": "loop_double",
    "beatjump_backward": "jump_back", "beatjump_forward": "jump_fwd", "rate_temp_up": "bend_up",
    "rate_temp_down": "bend_down", "LoadSelectedTrack": "load", "eject": "eject", "reverseroll": "censor",
    "brake": "brake", "spinback": "spinback", "beats_translate_curpos": "grid_here", "beats_translate_earlier": "grid_earlier",
    "beats_translate_later": "grid_later", "beats_adjust_faster": "bpm_up", "beats_adjust_slower": "bpm_down", "bpm_tap": "grid_tap",
}
_MIXXX_EQ = {"parameter1": "eq_low", "parameter2": "eq_mid", "parameter3": "eq_high",
             "button_parameter1": "kill_low", "button_parameter2": "kill_mid", "button_parameter3": "kill_high"}
_MIXXX_MASTER = {"crossfader": "crossfader", "headMix": "head_mix", "headGain": "head_gain", "gain": "master_gain"}
_MIXXX_OUT = {"play_indicator": "play_lit", "play": "play_lit", "cue_indicator": "cue_lit", "sync_enabled": "sync",
              "pfl": "pfl", "loop_enabled": "loop_on", "keylock": "keylock", "beat_active": "beat_active",
              "track_loaded": "loaded", "quantize": "quantize", "slip_enabled": "slip"}
# Script-handled controls: guessed from the script function's name.
_SCRIPT_GUESS = [
    (re.compile(r"(jog|wheel|platter).*touch|touch", re.I), "touch", "note"),
    (re.compile(r"jog|wheel|platter|scratch", re.I), "jog", "cc"),
    (re.compile(r"\.shift(button|pressed|key)?$", re.I), "shift", "note"),
    (re.compile(r"(tempo|pitch|rate).*(slider|fader)?.*msb|tempo.?slider|pitch.?fader", re.I), "rate", "cc"),
    (re.compile(r"sync", re.I), "sync", "note"),
    (re.compile(r"play", re.I), "play", "note"),
    (re.compile(r"cue", re.I), "cue", "note"),
    (re.compile(r"volume|channel.?fader", re.I), "volume", "cc"),
    (re.compile(r"crossfader", re.I), "crossfader", "cc"),
    (re.compile(r"browse|library|scroll", re.I), "browse", "cc"),
]


def _hexint(s: str | None) -> int | None:
    try:
        return int(str(s).strip(), 0)
    except (TypeError, ValueError):
        return None


def _deck_of(group: str) -> int | None:
    m = re.search(r"\[Channel(\d)\]", group)
    return int(m.group(1)) if m else None


def import_mixxx(xml_text: str, name: str | None = None) -> tuple[dict, list[str]]:
    """A Mixxx .midi.xml mapping -> (NEON profile, list of skipped controls)."""
    if len(xml_text) > 4 * 1024 * 1024:
        raise ValueError("file is too big for a mapping")
    if "<!DOCTYPE" in xml_text or "<!ENTITY" in xml_text:
        raise ValueError("mapping files don't use DOCTYPE/ENTITY; refusing this one")
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as exc:
        raise ValueError(f"not valid XML: {exc}") from None
    info_name = (root.findtext("info/name") or "").strip()
    ctl = root.find("controller")
    dev_id = (ctl.get("id") if ctl is not None else "") or ""
    pname = (name or info_name or dev_id or "Imported controller").strip()
    match = [m for m in {dev_id.strip(), re.sub(r"^\S+\s+", "", info_name).strip()} if len(m) >= 3]

    controls: list[dict] = []
    skipped: list[str] = []
    seen: set[tuple] = set()
    raw = []
    for c in root.iter("control"):
        group = c.findtext("group") or ""
        key = (c.findtext("key") or "").strip()
        st, no = _hexint(c.findtext("status")), _hexint(c.findtext("midino"))
        if st is None or no is None or not (0x80 <= st <= 0xBF) or not (0 <= no <= 0x7F):
            continue
        opts = {o.tag.lower() for o in (c.find("options") if c.find("options") is not None else [])}
        raw.append((group, key, st, no, opts))

    # 14-bit pairs: the same control on CC n and CC n+32
    by_target: dict[tuple, list] = {}
    for r in raw:
        by_target.setdefault((r[0], r[1], r[2]), []).append(r)
    lsb_of: dict[tuple, int] = {}
    lsb_rows: set[tuple] = set()
    for (group, key, st), rows in by_target.items():
        if st & 0xF0 != 0xB0:
            continue
        nos = {r[3] for r in rows}
        for r in rows:
            if r[3] < 32 and r[3] + 32 in nos or "fourteen-bit-msb" in r[4]:
                lsb = r[3] + 32
                lsb_of[(group, key, st, r[3])] = lsb
                lsb_rows.add((group, key, st, lsb))

    # script pairs: fooMSB on one CC and fooLSB on another
    for group, key, st, no, _ in raw:
        if "MSB" in key:
            for g2, k2, s2, n2, _o in raw:
                if g2 == group and s2 == st and k2 == key.replace("MSB", "LSB"):
                    lsb_of[(group, key, st, no)] = n2
                    lsb_rows.add((g2, k2, s2, n2))

    for group, key, st, no, opts in raw:
        if (group, key, st, no) in lsb_rows:
            continue
        deck = _deck_of(group)
        is_cc = st & 0xF0 == 0xB0
        do, extra = None, {}
        if group.startswith("[Channel") and key in _MIXXX_DECK:
            do = _MIXXX_DECK[key]
        elif group.startswith("[Channel") and (m := re.fullmatch(r"hotcue_(\d+)_(activate|gotoandplay|clear)", key)):
            if int(m.group(1)) <= 8:
                do = f"hotcue_{m.group(1)}" + ("_clear" if m.group(2) == "clear" else "")
        elif group.startswith("[Channel") and (m := re.fullmatch(r"beatlooproll_([\d.]+)_activate", key)):
            do, extra = "roll", {"size": float(m.group(1))}
        elif group.startswith("[Channel") and (m := re.fullmatch(r"beatloop_([\d.]+)_(toggle|activate)", key)):
            do, extra = "beatloop", {"size": float(m.group(1))}
        elif group.startswith("[EqualizerRack1_[Channel") and key in _MIXXX_EQ:
            do = _MIXXX_EQ[key]
        elif group.startswith("[QuickEffectRack1_[Channel") and key in ("super1", "enabled"):
            do = "filter" if key == "super1" else None
        elif group in ("[Master]", "[Mixer]") and key in _MIXXX_MASTER:
            do = _MIXXX_MASTER[key]
        elif group in ("[Library]", "[Playlist]") and key in ("MoveVertical", "SelectTrackKnob", "ScrollVertical"):
            do, extra = "browse", {"enc": "twos"}
        elif "." in key:  # handled by a script in Mixxx: guess from the function name
            for rx, guess, want in _SCRIPT_GUESS:
                if rx.search(key) and (want == "cc") == is_cc:
                    do = guess
                    break
            if do == "jog":
                extra = {"enc": "offset64"}
            if do is not None:
                extra["note"] = f"guessed from Mixxx script {key}; check it"
        if do is None or (do in DECK_ACTIONS and deck is None):
            skipped.append(f"{group} {key} ({st:02X} {no:02X})")
            continue
        if do in DECK_ACTIONS and is_cc and do not in ("jog",) and do not in {
                "volume", "gain", "eq_high", "eq_mid", "eq_low", "filter", "rate", "stem_vocals", "stem_drums", "stem_bass", "stem_melody"}:
            skipped.append(f"{group} {key} ({st:02X} {no:02X}): a CC on a button")
            continue
        sig = (st, no, "shift" in key.lower())
        if sig in seen:
            continue
        seen.add(sig)
        entry: dict[str, Any] = {"midi": f"{st:02X} {no:02X}", "do": do}
        if do in DECK_ACTIONS:
            entry["deck"] = deck
        if (group, key, st, no) in lsb_of:
            entry["lsb"] = f"{st:02X} {lsb_of[(group, key, st, no)]:02X}"
        if "invert" in opts:
            entry["invert"] = True
        if "selectknob" in opts or "diff" in opts:
            entry.setdefault("enc", "twos")
        entry.update(extra)
        controls.append(entry)

    leds = []
    for o in root.iter("output"):
        group, key = o.findtext("group") or "", (o.findtext("key") or "").strip()
        st, no = _hexint(o.findtext("status")), _hexint(o.findtext("midino"))
        deck = _deck_of(group)
        frm = _MIXXX_OUT.get(key)
        if (m := re.fullmatch(r"hotcue_(\d)_enabled", key)) and int(m.group(1)) <= 8:
            frm = f"hotcue_{m.group(1)}_status"
        if frm is None or deck is None or st is None or no is None or not (0x80 <= st <= 0xBF):
            continue
        led: dict[str, Any] = {"midi": f"{st:02X} {no:02X}", "deck": deck, "from": frm}
        on, off = _hexint(o.findtext("on")), _hexint(o.findtext("off"))
        if on is not None:
            led["on"] = on
        if off is not None:
            led["off"] = off
        leds.append(led)

    decks = max([c.get("deck", 1) for c in controls] + [2])
    profile = {"schema": SCHEMA, "name": pname, "vendor": "", "match": match or [pname], "decks": decks,
               "source": "Imported by the DJ from a Mixxx mapping file on their own machine.",
               "verified": False, "controls": controls, "leds": leds}
    errs = validate(profile)
    if errs:
        raise ValueError("; ".join(errs[:5]))
    return profile, skipped
