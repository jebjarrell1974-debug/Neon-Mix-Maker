"""Sound cards, for picking where NEON plays: Linux (PipeWire / PulseAudio) and macOS.

DJ controllers with a built-in sound card (DDJ-400, Mixon 8 Pro, most others)
show up as a 4-output card: master on outputs 1/2, headphones on 3/4. PipeWire
often starts them on a stereo profile, which hides outputs 3/4, so the
headphone cue can't reach them. This module lists the cards and their
profiles and can switch a card to a 4-output one ("Pro Audio" or "Analog
Surround 4.0"). It shells out to `pactl`, which pipewire-pulse provides.

macOS (Core Audio) has no profiles to switch: a class-compliant controller
shows every output it has, so a 4-output card is ready as soon as it's
plugged in. There, list_cards() is empty, list_outputs() reads
`system_profiler`, and the browser picks the device itself (setSinkId).

Standard library only.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from typing import Any

from . import osinfo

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


def note() -> str:
    """A line for the DJ about how this system handles 4-output cards."""
    if osinfo.is_mac():
        return ("macOS shows every output a controller has, so there is nothing to switch here. "
                "Pick the controller as the device above, then the controller mode. If it plays stereo only, "
                "check its output format in Audio MIDI Setup.")
    return ""


def _system_profiler() -> list[dict]:
    exe = shutil.which("system_profiler") or "/usr/sbin/system_profiler"
    out = subprocess.run([exe, "-json", "SPAudioDataType"], capture_output=True, text=True, timeout=15)
    if out.returncode != 0:
        raise OSError((out.stderr or "system_profiler failed").strip()[:300])
    data = json.loads(out.stdout or "{}")
    devices = []
    for group in data.get("SPAudioDataType") or []:
        devices.extend(group.get("_items") or [])
    return devices


def mac_outputs(devices: list[dict]) -> list[dict]:
    """Output devices from system_profiler's audio report."""
    out = []
    for d in devices:
        try:
            ch = int(d.get("coreaudio_device_output") or 0)
        except (TypeError, ValueError):
            ch = 0
        if ch <= 0:
            continue
        name = d.get("_name", "")
        out.append({"name": name, "description": name, "channels": ch,
                    "default": d.get("coreaudio_default_audio_output_device") == "spaudio_yes"})
    return out


def list_cards() -> list[dict]:
    """Sound cards with their output profiles. `multi` = can do 4+ outputs."""
    if osinfo.is_mac():
        return []  # Core Audio has no card profiles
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
    if osinfo.is_mac():
        return mac_outputs(_system_profiler())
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
    if osinfo.is_mac():
        raise OSError("macOS has no card profiles to switch; every output is already there")
    exe = shutil.which("pactl")
    if not exe:
        raise OSError("pactl isn't installed")
    out = subprocess.run([exe, "set-card-profile", card, profile], capture_output=True, text=True, timeout=5)
    if out.returncode != 0:
        raise OSError((out.stderr or "pactl failed").strip()[:300])
