"""Lay NEON out across the VITURE glasses' virtual screens.

    neonmix-xr            # XR desktop on, one NEON window per screen
    neonmix-xr off        # close the NEON windows and put the XR desktop away (viture head reset)

A VITURE glasses setup (a `viture` helper on your PATH, `viture head on`) makes
three world-anchored Hyprland canvases in an arc (left, centre, right) and a wide
status strip above them. Each canvas is an ordinary Hyprland monitor with its
own workspaces, so NEON needs no XR code: it opens one window per canvas, each
showing one part of the controller (index.html?panel=...):

    left   = library   centre = decks   right = AI   strip = hud

Every window is the same page talking to the same local server, so they stay
in step. Only the decks window plays audio.

Audio: turning the XR desktop on moves the default sound output to the
glasses. A DJ must never end up playing the set through their glasses, so this
puts the default output back the way it was unless you ask for --audio glasses.
"""

from __future__ import annotations

import argparse
import json
import os
import shlex
import shutil
import subprocess
import sys
import time
import urllib.request
from dataclasses import dataclass
from pathlib import Path

from . import osinfo
from .server import KEEP_RUNNING_FLAGS, read_token, with_key

PANELS_BY_SLOT = {"left": "library", "centre": "decks", "right": "ai", "strip": "hud"}
WINDOW_CLASS = "NeonMixMaker"


@dataclass
class Canvas:
    name: str
    x: int
    y: int
    width: int
    height: int
    workspace: int


def canvases(monitors: list[dict]) -> dict[str, Canvas]:
    """Which virtual canvas is left / centre / right / strip, from `hyprctl -j monitors`.

    The canvases are Hyprland headless outputs. The strip is the wide, short one;
    the other three are ordered left to right by their x position."""
    found = []
    for m in monitors:
        if not str(m.get("name", "")).upper().startswith("HEADLESS") or m.get("disabled"):
            continue
        ws = (m.get("activeWorkspace") or {}).get("id")
        if ws is None:
            continue
        found.append(Canvas(m["name"], int(m.get("x", 0)), int(m.get("y", 0)),
                            int(m.get("width", 0)), int(m.get("height", 0)), int(ws)))
    slots: dict[str, Canvas] = {}
    strips = [c for c in found if c.height and c.width / c.height > 4]
    if strips:
        slots["strip"] = strips[0]
    screens = sorted((c for c in found if c not in strips), key=lambda c: c.x)
    if len(screens) >= 3:
        slots["left"], slots["centre"], slots["right"] = screens[0], screens[len(screens) // 2], screens[-1]
    elif len(screens) == 2:
        slots["left"], slots["centre"] = screens
    elif len(screens) == 1:
        slots["centre"] = screens[0]
    return slots


def plan(slots: dict[str, Canvas], base_url: str) -> list[tuple[str, Canvas, str]]:
    """(panel, canvas, url) for each canvas we found. If a canvas is missing, its
    panel isn't lost: the decks window falls back to the whole controller."""
    out = []
    for slot, panel in PANELS_BY_SLOT.items():
        c = slots.get(slot)
        if c:
            out.append((panel, c, f"{base_url}?panel={panel}"))
    have = {p for p, _, _ in out}
    if "decks" in have and not {"library", "ai"} <= have:
        out = [(p, c, u.replace("?panel=decks", "?panel=all")) if p == "decks" else (p, c, u) for p, c, u in out]
    return out


# ------------------------------------------------------------------ system
def run(*cmd: str, check: bool = False) -> str:
    r = subprocess.run(cmd, capture_output=True, text=True)
    if check and r.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd)}: {r.stderr.strip() or r.stdout.strip()}")
    return r.stdout.strip()


def hypr_monitors() -> list[dict]:
    return json.loads(run("hyprctl", "-j", "monitors", "all", check=True) or "[]")


def lua_str(s: str) -> str:
    return json.dumps(s)  # a JSON string is a valid Lua string literal for what we pass


def hypr_exec(rule: str, argv: list[str]) -> None:
    """Start a program under a Hyprland exec rule (e.g. 'workspace 51 silent').

    This targets Hyprland 0.56 with the Lua config, where `hyprctl dispatch` is
    gone; dispatchers go through `hyprctl eval`."""
    cmd = " ".join(shlex.quote(a) for a in argv)
    run("hyprctl", "eval", f"hl.dispatch(hl.dsp.exec_cmd({lua_str(f'[{rule}] {cmd}')}))", check=True)


def browser() -> str:
    exe = osinfo.find_browser()
    if not exe:
        raise SystemExit("No Chromium-family browser found (chromium, chrome, brave or edge).")
    return exe


def profile_dir(panel: str) -> Path:
    return Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "neonmix" / "xr" / panel


def window_argv(exe: str, panel: str, url: str) -> list[str]:
    # A profile per panel, so each window is its own process and the
    # workspace rule lands on it (a shared profile hands the window to the
    # first process, which ignores the rule).
    profile = profile_dir(panel)
    return [exe, f"--app={url}", f"--class={WINDOW_CLASS}-{panel}", f"--user-data-dir={profile}",
            "--no-first-run", "--disable-pinch", "--overscroll-history-navigation=0",
            "--autoplay-policy=no-user-gesture-required", *KEEP_RUNNING_FLAGS]


def server_up(url: str) -> bool:
    try:
        with urllib.request.urlopen(url.rstrip("/") + "/api/config", timeout=1) as r:  # open without the key
            return r.status == 200
    except OSError:
        return False


def default_sink() -> str:
    return run("pactl", "get-default-sink") if shutil.which("pactl") else ""


def sinks() -> set[str]:
    out = run("pactl", "list", "short", "sinks") if shutil.which("pactl") else ""
    return {line.split("\t")[1] for line in out.splitlines() if "\t" in line}


# `viture head on` switches the laptop's sound card to its HDMI profile so the
# glasses get sound, and that profile has no analog output: the laptop speakers
# and headphone jack disappear. These undo it (same names viture uses).
LAPTOP_CARD = os.environ.get("NEON_XR_CARD", "alsa_card.pci-0000_00_1f.3")
LAPTOP_PROFILE = os.environ.get("NEON_XR_PROFILE", "output:analog-stereo+input:analog-stereo")


def restore_sound(before: str) -> str:
    """Put the default output back to `before`. Returns where sound goes now."""
    if not before or not shutil.which("pactl") or default_sink() == before:
        return default_sink()
    if before not in sinks():  # the laptop's analog output was switched away
        run("pactl", "set-card-profile", LAPTOP_CARD, LAPTOP_PROFILE)
        for _ in range(20):
            if before in sinks():
                break
            time.sleep(0.1)
    run("pactl", "set-default-sink", before)
    return default_sink()


# -------------------------------------------------------------------- main
def on(args: argparse.Namespace) -> int:
    base = f"http://127.0.0.1:{args.port}/"
    if not server_up(base):
        cmd = [sys.executable, "-m", "neonmix.gui.server", "--no-window", "--port", str(args.port)]
        subprocess.Popen(cmd, start_new_session=True)
        for _ in range(50):
            if server_up(base):
                break
            time.sleep(0.1)
        else:
            raise SystemExit(f"NEON's server didn't start on {base}")
        print(f"Started NEON at {base}")

    sink_before = default_sink()
    if not args.no_head:
        if not shutil.which("viture"):
            raise SystemExit("`viture` isn't on PATH. Plug in the glasses and set up ~/.local/bin/viture first.")
        if subprocess.run(["viture", "is", "head"], capture_output=True).returncode == 0:
            print("XR desktop already on.")
            r = subprocess.CompletedProcess([], 0)
        else:
            print("Turning on the XR desktop (viture head on)...")
            env = dict(os.environ)
            # NEON fills the status strip itself, so viture's own HUD program
            # is swapped for one that exits at once (the canvas stays).
            env.setdefault("VITURE_HUD_CMD", shutil.which("true") or "/usr/bin/true")
            r = subprocess.run(["viture", "head", "on"], env=env)
        if r.returncode != 0:
            raise SystemExit("`viture head on` failed. Are the glasses plugged in? Try `viture head reset`.")

    slots = canvases(hypr_monitors())
    if "centre" not in slots:
        raise SystemExit("No glasses canvases found. Is the XR desktop on? (`viture head on`)")

    exe = browser()
    token = read_token(args.port)
    for panel, canvas, url in plan(slots, base):
        if panel == "decks":
            # the glasses' decks window takes over from a normal NEON window,
            # but only if nothing is playing there (the server checks)
            url += "&takeover=1"
        url = with_key(url, token)
        hypr_exec(f"workspace {canvas.workspace} silent", window_argv(exe, panel, url))
        print(f"  {panel:8s} -> {canvas.name} (workspace {canvas.workspace})")

    if args.audio == "keep" and sink_before and default_sink() != sink_before:
        now = restore_sound(sink_before)
        if now == sink_before:
            print(f"Sound stays on {sink_before}, not the glasses.")
        else:
            print(f"!! Couldn't move sound back to {sink_before}; it's on {now or 'nothing'}. Check before you play.")
    if "bluez" in default_sink():
        print("!! Sound is going to Bluetooth, which lags too much to beatmatch by ear. Use the controller's or interface's output.")
    print("NEON is in your glasses. SUPER+ALT+C recentres; `neonmix-xr off` puts it away.")
    return 0


def off(args: argparse.Namespace) -> int:
    # each panel window runs on its own profile folder, which names it exactly
    for panel in PANELS_BY_SLOT.values():
        run("pkill", "-f", f"--user-data-dir={profile_dir(panel)}( |$)")
    if not args.no_head and shutil.which("viture"):
        # reset, not off: off leaves the empty canvases where the mouse can wander
        subprocess.run(["viture", "head", "reset"])
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="neonmix-xr", description="NEON MIX MAKER across the VITURE glasses' screens")
    ap.add_argument("action", nargs="?", choices=["on", "off"], default="on")
    ap.add_argument("--port", type=int, default=int(os.environ.get("NEON_GUI_PORT", 8800)))
    ap.add_argument("--no-head", action="store_true", help="don't turn the XR desktop on or off, use the canvases already there")
    ap.add_argument("--audio", choices=["keep", "glasses"], default="keep",
                    help="keep: sound stays where it was (default); glasses: let it move to the glasses")
    args = ap.parse_args(argv)
    if osinfo.is_mac():
        raise SystemExit("neonmix-xr drives the VITURE XR desktop on Linux (Hyprland). On macOS, run neonmix-gui and "
                         "drag its window onto the glasses' screen.")
    return on(args) if args.action == "on" else off(args)


if __name__ == "__main__":
    sys.exit(main())
