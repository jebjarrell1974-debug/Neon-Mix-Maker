"""End-to-end smoke run of the real app, for CI on Linux and macOS.

Starts neonmix-gui the way a DJ would (minus the window), checks the API
answers on this OS (sound devices come from the real pactl / system_profiler),
and with --browser opens the DJ screen in Playwright's Chromium and checks the
page starts its audio engine without errors.

    python tests/smoke_app.py [--browser] [--screenshot out.png]
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

PORT = 8811


def get(url: str, token: str = ""):
    req = urllib.request.Request(url, headers={"X-Neon-Key": token} if token else {})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:  # the API answers errors as JSON too
        body = json.loads(e.read() or b"{}")
        body.setdefault("error", f"HTTP {e.code}")
        return body


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--browser", action="store_true")
    ap.add_argument("--screenshot")
    args = ap.parse_args()

    cfg = Path(tempfile.mkdtemp(prefix="neon-smoke-"))
    env = dict(os.environ, NEON_CONFIG_DIR=str(cfg))
    proc = subprocess.Popen([sys.executable, "-m", "neonmix.gui.server", "--no-window", "--port", str(PORT)], env=env)
    base = f"http://127.0.0.1:{PORT}/"
    try:
        for _ in range(60):
            try:
                get(base + "api/config")
                break
            except OSError:
                time.sleep(0.5)
        else:
            raise SystemExit("server never answered")
        token = json.loads((cfg / "session.json").read_text())["token"]

        print("platform:", sys.platform)
        audio = get(base + "api/audio/cards", token)
        print("audio:", json.dumps(audio)[:600])
        if "error" in audio:
            print("note: sound devices unavailable here:", audio["error"])  # CI Linux has no PipeWire
        elif sys.platform == "darwin":
            assert audio["cards"] == [] and "macOS" in audio["note"], audio
        roots = get(base + "api/fs/roots", token)
        print("roots:", [r["path"] for r in roots["roots"]])
        assert roots["roots"][0]["path"] == str(Path.home())
        print("stems:", get(base + "api/stems?path=/nonexistent.mp3", token))

        from neonmix.gui import osinfo
        print("browser found:", osinfo.find_browser())

        if args.browser:
            from playwright.sync_api import sync_playwright

            errors: list[str] = []
            with sync_playwright() as p:
                b = p.chromium.launch(executable_path=os.environ.get("NEON_SMOKE_CHROMIUM") or None,
                                      args=["--autoplay-policy=no-user-gesture-required"])
                page = b.new_page(viewport={"width": 1600, "height": 1000})
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(f"{base}?k={token}")
                page.wait_for_timeout(4000)
                state = page.evaluate("""() => {
                    const eng = window.NeonApp && window.NeonApp.ENG;
                    return {title: document.title, engine: !!eng, ctx: eng && eng.ctx ? eng.ctx.state : null,
                            outputs: eng && eng.ctx ? eng.ctx.destination.maxChannelCount : null,
                            deckParts: document.querySelectorAll('.deck *').length};
                }""")
                print("page:", state)
                if args.screenshot:
                    page.screenshot(path=args.screenshot)
                b.close()
            assert not errors, errors
            assert state["engine"] and state["deckParts"] > 20, state
        print("SMOKE OK")
        return 0
    finally:
        proc.terminate()
        proc.wait(10)


if __name__ == "__main__":
    sys.exit(main())
