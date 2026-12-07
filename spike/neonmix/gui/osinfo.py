"""What operating system NEON is on, and where its browser lives.

NEON runs from the same code on Linux and macOS. The few places that differ
(sound card listing, drive roots, the separator's priority, finding a
Chromium-family browser) ask here.

Standard library only.
"""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path


def is_mac() -> bool:
    return sys.platform == "darwin"


# Chromium-family browsers, best first. On Linux they are commands on PATH; on
# macOS they are app bundles, so we look for the binary inside each bundle.
LINUX_BROWSERS = ("chromium", "google-chrome-stable", "google-chrome", "brave", "brave-browser",
                  "microsoft-edge-stable", "microsoft-edge")
MAC_BROWSERS = (
    ("Google Chrome.app", "Google Chrome"),
    ("Chromium.app", "Chromium"),
    ("Brave Browser.app", "Brave Browser"),
    ("Microsoft Edge.app", "Microsoft Edge"),
)


def mac_app_dirs() -> list[Path]:
    return [Path("/Applications"), Path.home() / "Applications"]


def find_browser() -> str | None:
    """Path to a Chromium-family browser, or None. NEON_BROWSER overrides."""
    forced = os.environ.get("NEON_BROWSER")
    if forced:
        return shutil.which(forced) or (forced if Path(forced).is_file() else None)
    if is_mac():
        for bundle, binary in MAC_BROWSERS:
            for base in mac_app_dirs():
                exe = base / bundle / "Contents" / "MacOS" / binary
                if exe.is_file():
                    return str(exe)
        return None
    for name in LINUX_BROWSERS:
        exe = shutil.which(name)
        if exe:
            return exe
    return None
