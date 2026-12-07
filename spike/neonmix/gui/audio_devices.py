"""Sound cards on Linux (PipeWire / PulseAudio), for picking where NEON plays.

DJ controllers with a built-in sound card (DDJ-400, Mixon 8 Pro, most others)
show up as a 4-output card: master on outputs 1/2, headphones on 3/4. PipeWire
often starts them on a stereo profile, which hides outputs 3/4, so the
headphone cue can't reach them. This module lists the cards and their
profiles and can switch a card to a 4-output one ("Pro Audio" or "Analog
Surround 4.0"). It shells out to `pactl`, which pipewire-pulse provides.

Standard library only.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from typing import Any

SAFE_NAME = re.compile(r"^[A-Za-z0-9_.:@+-]{1,200}$")


def _pactl(*args: str) -> Any:
    exe = shutil.which("pactl")
    if not exe:
        raise OSError("pactl isn't installed (it comes with pipewire-pulse or pulseaudio-utils)")
    out = subprocess.run([exe, "-f", "json", *args], capture_output=True, text=True, timeout=5)
    if out.returncode != 0:
        raise OSError((out.stderr or out.stdout or "pactl failed").strip()[:300])
    return json.loads(out.stdout or "null")


def _channels(profile_name: str, desc: str) -> int:
    s = f"{profile_name} {desc}".lower()
    if "pro-audio" in s or "pro audio" in s:
        return 99  # every channel the card has
    for word, n in (("7.1", 8), ("5.1", 6), ("surround-71", 8), ("surround-51", 6), ("4.0", 4), ("surround-40", 4)):
        if word in s:
            return n
    return 2 if "stereo" in s else 1 if "mono" in s else 0


def list_cards() -> list[dict]:
    """Sound cards with their output profiles. `multi` = can do 4+ outputs."""
    cards = []
    for c in _pactl("list", "cards") or []:
        profiles = []
        raw = c.get("profiles") or {}
        for pname, p in raw.items():
            if not isinstance(p, dict) or pname == "off":
                continue
            ch = _channels(pname, p.get("description", ""))
            profiles.append({"name": pname, "description": p.get("description", pname), "available": p.get("available", True),
                             "outputs": ch})
        props = c.get("properties") or {}
        cards.append({
            "name": c.get("name", ""), "description": props.get("device.description") or c.get("name", ""),
            "active": c.get("active_profile", ""), "profiles": profiles,
            "multi": any(p["outputs"] >= 4 and p["available"] for p in profiles),
        })
    return cards


def list_outputs() -> list[dict]:
    """Playback devices (sinks) with how many channels each has."""
    out = []
    try:
        default = (_pactl("info") or {}).get("default_sink_name")
    except (OSError, ValueError):
        default = None
    for s in _pactl("list", "sinks") or []:
        spec = s.get("sample_specification", "") or ""
        m = re.search(r"(\d+)ch", spec)
        out.append({"name": s.get("name", ""), "description": s.get("description", ""),
                    "channels": int(m.group(1)) if m else len(str(s.get("channel_map", "")).split(",")),
                    "default": s.get("name") == default})
    return out


def best_multi_profile(card: dict) -> str | None:
    """The profile to pick for a controller: a 4.0 output if there is one, else Pro Audio."""
    ok = [p for p in card["profiles"] if p["available"]]
    for want in (4, 6, 8, 99):
        hits = [p for p in ok if p["outputs"] == want]
        if hits:  # keep the mic/input side too when a profile offers both
            return sorted(hits, key=lambda p: "input" not in p["name"])[0]["name"]
    return None


def set_card_profile(card: str, profile: str) -> None:
    if not SAFE_NAME.match(card) or not SAFE_NAME.match(profile):
        raise ValueError("bad card or profile name")
    exe = shutil.which("pactl")
    if not exe:
        raise OSError("pactl isn't installed")
    out = subprocess.run([exe, "set-card-profile", card, profile], capture_output=True, text=True, timeout=5)
    if out.returncode != 0:
        raise OSError((out.stderr or "pactl failed").strip()[:300])
