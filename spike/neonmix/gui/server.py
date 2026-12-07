"""NEON MIX MAKER's local server.

    neonmix-gui            # open the DJ screen
    neonmix-gui --kiosk    # full screen, for a touchscreen

The audio engine runs in the page (Web Audio). This server serves the page,
reads the music on disk (directory tree, libraries, tags, per-track data),
streams audio files to the page, and runs the AI: the AI's moves are queued
here and sent to the page over Server-Sent Events, and the page posts its deck
state back so the AI can see it. The AI asks for confirmation on screen.

Standard library only, so it adds nothing to install.
"""

from __future__ import annotations

import argparse
import itertools
import json
import os
import secrets
import shutil
import subprocess
import sys
import threading
import time
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, parse_qsl, urlencode, urlparse

from ..decks import DeckTools, SafetyError
from . import audio_devices, controllers, files, osinfo, recorder, stems, structure_ai
from ..link import DECKS, LinkError, PageLink

STATIC = Path(__file__).with_name("static")
FRAME_S = 0.04
ENGINE_GRACE_S = 4
# Keep NEON at full speed when its window is hidden, minimized or on another
# workspace. (Chromium only applies flags when it starts, so they don't reach a
# window opened into a browser that's already running; the page's worker clock
# covers that case.)
KEEP_RUNNING_FLAGS = ("--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows",
                      "--disable-renderer-backgrounding")
CONFIRM_TIMEOUT_S = 30
CONTENT_TYPES = {".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml",
                 ".woff2": "font/woff2", ".ttf": "font/ttf", ".txt": "text/plain"}


class App:
    """Everything the HTTP handlers share: the link to the page, the AI, the chat log."""

    def __init__(self, link: PageLink | None = None, auto: bool = False, agent: Any = None,
                 token: str | None = None, hosts: set[str] | None = None) -> None:
        # token: the key a window needs (from the launcher's URL, then a cookie)
        # before it can use the API. None = open (tests). hosts: the Host
        # headers accepted (stops DNS-rebinding pages); None = any.
        self.token = token
        self.hosts = hosts
        self.link = link or PageLink()
        self.stems = stems.StemWorker(hold=lambda: bool((self.link.automix or {}).get("mixing")))
        # optional AI section labels (structure_ai.py); NEON's own analysis runs in the page regardless
        self.structure = structure_ai.StructureWorker(hold=lambda: bool((self.link.automix or {}).get("mixing")))
        self.recorder = recorder.Recorder()
        self.decks = DeckTools(self.link, confirm=None if auto else self._confirm, stems=self.stems)
        self._agent = agent
        self._agent_lock = threading.Lock()
        self.ai_busy = False
        self.chat: list[dict] = []
        self._chat_ids = itertools.count(1)
        self._chat_lock = threading.Lock()
        self.pending: dict | None = None
        self._confirm_ids = itertools.count(1)
        # Only one window may run the audio engine. It holds the role while its
        # event stream is connected; any other window is told to stand by.
        self._engine_lock = threading.Lock()
        self.engine_cid: str | None = None
        self._streams: dict[str, int] = {}
        self._gone_at: dict[str, float] = {}

    # --------------------------------------------------- the engine window
    def _alive(self, cid: str | None) -> bool:
        if not cid:
            return False
        if self._streams.get(cid, 0) > 0:
            return True
        # a reload drops the stream for a moment; give it a few seconds
        return time.time() - self._gone_at.get(cid, 0) < ENGINE_GRACE_S

    def claim_engine(self, cid: str, force: bool = False) -> dict:
        """Asks for the engine role. Granted if nobody has it, the holder is gone,
        or force is set and nothing is playing in the holder's window."""
        with self._engine_lock:
            owner = self.engine_cid
            playing = any(self.link.get(d, "play") for d in DECKS)
            if owner in (None, cid) or not self._alive(owner) or (force and not playing):
                self.engine_cid = cid
                return {"engine": True}
            return {"engine": False, "playing": playing}

    def stream_open(self, cid: str) -> None:
        with self._engine_lock:
            self._streams[cid] = self._streams.get(cid, 0) + 1

    def stream_closed(self, cid: str) -> None:
        with self._engine_lock:
            self._streams[cid] = max(0, self._streams.get(cid, 0) - 1)
            if not self._streams[cid]:
                del self._streams[cid]
                self._gone_at[cid] = time.time()
                for k in [k for k, t in self._gone_at.items() if time.time() - t > 600]:
                    del self._gone_at[k]

    def is_engine(self, cid: str | None) -> bool:
        """cid None is an old-style caller (tests, scripts): treated as the engine
        unless a real window holds the role."""
        if cid is None:
            return self.engine_cid is None or not self._alive(self.engine_cid)
        return cid == self.engine_cid

    # ------------------------------------------------------------ settings
    @property
    def auto(self) -> bool:
        return self.decks.confirm is None

    def set_auto(self, on: bool) -> None:
        self.decks.confirm = None if on else self._confirm

    # ----------------------------------------------------------------- chat
    def say(self, who: str, text: str) -> None:
        with self._chat_lock:
            self.chat.append({"id": next(self._chat_ids), "who": who, "text": text, "t": time.time()})
            del self.chat[:-200]

    def chat_since(self, last_id: int) -> list[dict]:
        with self._chat_lock:
            return [m for m in self.chat if m["id"] > last_id]

    # ------------------------------------------------------- confirmations
    def _confirm(self, description: str) -> bool:
        """Called on the AI's thread; blocks until the DJ taps Do it / Cancel on screen."""
        box = {"id": next(self._confirm_ids), "text": description, "event": threading.Event(), "ok": False}
        self.pending = box
        box["event"].wait(CONFIRM_TIMEOUT_S)
        self.pending = None
        if not box["event"].is_set():
            self.say("system", "No answer, so I left it.")
        return bool(box["ok"])

    def answer(self, confirm_id: int, ok: bool) -> None:
        box = self.pending
        if box and box["id"] == confirm_id:
            box["ok"] = ok
            box["event"].set()

    # ------------------------------------------------------------------- AI
    def agent(self):
        if self._agent is None:
            from ..agent import DJAgent

            self._agent = DJAgent(self.decks, log=lambda line: self.say("tool", line.strip()))
        return self._agent

    def ask(self, text: str) -> bool:
        """Starts the AI on a request in the background. False if it's already busy."""
        if not self._agent_lock.acquire(blocking=False):
            return False
        self.say("you", text)
        self.ai_busy = True

        def work() -> None:
            try:
                self.say("neon", self.agent().ask(text) or "Done.")
            except Exception as exc:  # keep the set alive whatever happens
                msg = str(exc)
                if "api_key" in msg.lower() or "authentication" in msg.lower():
                    self.say("system", "No Claude API key yet. Quit, run `export ANTHROPIC_API_KEY=...` (or, if you start "
                             "NEON from the Mac app, put that line in ~/.config/neonmixmaker/env) and start "
                             "NEON again. Every manual control works without it.")
                else:
                    self.say("system", f"Couldn't reach Claude: {msg[:300]}")
            finally:
                self.ai_busy = False
                self._agent_lock.release()

        threading.Thread(target=work, daemon=True).start()
        return True

    def panic(self) -> None:
        self.link.panic()
        if self.pending:
            self.answer(self.pending["id"], False)
        self.say("system", "Panic: every AI move cancelled. The decks are yours.")

    def reset(self) -> None:
        if self._agent is not None:
            self._agent.reset()
        self.say("system", "Fresh conversation.")

    # --------------------------------------------------------------- state
    def frame(self, engine: bool = True, cid: str | None = None) -> dict:
        """One SSE frame. Only the window that runs the audio engine takes the AI's commands."""
        if engine and cid is not None and not self.is_engine(cid):
            # it asked to be the engine, but another window is: tell it to stand by
            frame = self.frame(engine=False)
            frame["engine"] = False
            return frame
        pending = self.pending
        ai = {
            "busy": self.ai_busy,
            "auto": self.auto,
            "confirm": {"id": pending["id"], "text": pending["text"]} if pending else None,
        }
        if engine:
            return {"ai": ai, "cmds": self.link.take_commands()}
        # a panel window without the engine (?panel=library|ai|hud) mirrors the decks
        return {"ai": ai, "cmds": [], "state": self.page_state()}

    def page_state(self) -> dict:
        """What the decks window last reported, in the page's own shape."""
        decks: dict[str, dict] = {"1": {}, "2": {}}
        glob: dict[str, float] = {}
        for (deck, k), v in list(self.link.state.items()):
            if deck is None:
                glob[k] = v
            elif str(deck) in decks:
                decks[str(deck)][k] = v
        for n, t in self.link.tracks.items():
            if str(n) in decks:
                decks[str(n)]["track"] = t
                decks[str(n)]["key_name"] = (t or {}).get("key") or ""
        return {"decks": decks, "global": glob, "automix": self.link.automix}


def make_handler(app: App):
    class Handler(BaseHTTPRequestHandler):
        server_version = "NeonMixMaker"
        protocol_version = "HTTP/1.1"  # keep-alive: the page's 10-a-second state posts reuse one connection

        def log_message(self, fmt: str, *args: Any) -> None:  # quiet
            pass

        # ------------------------------------------------------------ helpers
        def _send(self, code: int, body: bytes, ctype: str = "application/json") -> None:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _authorized(self) -> bool:
            """Only NEON's own windows: right Host, same-origin, and the key."""
            if not app.token:
                return True
            host = (self.headers.get("Host") or "").lower()
            if app.hosts is not None and host not in app.hosts:
                return False
            origin = self.headers.get("Origin")
            if origin and origin != "null" and urlparse(origin).netloc.lower() != host:
                return False
            if secrets.compare_digest(self.headers.get("X-Neon-Key", ""), app.token):
                return True
            return secrets.compare_digest(_cookie(self.headers.get("Cookie", ""), COOKIE), app.token)

        def _refuse(self) -> None:
            self.close_connection = True  # its body (if any) wasn't read
            self._send(403, b'{"ok": false, "error": "open NEON from its launcher (neonmix-gui)"}')

        def _json(self, obj: Any, code: int = 200) -> None:
            self._send(code, json.dumps(obj).encode())

        def _body(self, limit: int = 64_000) -> dict:
            n = int(self.headers.get("Content-Length") or 0)
            if n > limit:
                raise ValueError("request too large")
            return json.loads(self.rfile.read(n) or b"{}")

        # --------------------------------------------------------------- GET
        def do_GET(self) -> None:
            url = urlparse(self.path)
            if app.token and url.path in ("/", "/index.html"):
                key = parse_qs(url.query).get("k", [""])[0]
                if key and secrets.compare_digest(key, app.token):
                    # the launcher's link: keep the key in a cookie this site alone sends
                    rest = urlencode([(k, v) for k, v in parse_qsl(url.query) if k != "k"])
                    self.send_response(302)
                    self.send_header("Set-Cookie", f"{COOKIE}={app.token}; Path=/; HttpOnly; SameSite=Strict")
                    self.send_header("Location", "/" + ("?" + rest if rest else ""))
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if not self._authorized():
                    return self._send(403, LOCKED_PAGE, "text/html")
            if url.path != "/api/config" and (url.path == "/events" or url.path.startswith("/api/")) and not self._authorized():
                return self._refuse()
            if url.path == "/events":
                eq = parse_qs(url.query)
                return self._events(eq.get("engine", ["1"])[0] == "1", eq.get("cid", [None])[0])
            q = parse_qs(url.query)
            arg = lambda k, d="": q.get(k, [d])[0]  # noqa: E731
            try:
                if url.path == "/api/config":
                    return self._json({"mode": "web"})
                if url.path == "/api/controllers":
                    return self._json({"profiles": controllers.list_profiles()})
                if url.path == "/api/audio/cards":
                    return self._json({"cards": audio_devices.list_cards(), "outputs": audio_devices.list_outputs(),
                                       "note": audio_devices.note()})
                if url.path == "/api/fs/roots":
                    return self._json({"roots": files.roots(), "libraries": files.libraries()})
                if url.path == "/api/fs":
                    return self._json(files.list_dir(arg("path", str(Path.home()))))
                if url.path == "/api/tracks":
                    return self._json(files.tracks(arg("dir"), arg("recursive") == "1", arg("q")))
                if url.path == "/api/trackdata":
                    return self._json(files.track_data(arg("path")))
                if url.path == "/api/bookmarks":
                    return self._json(files.bookmarks())
                if url.path == "/api/library/todo":
                    # tracks in the libraries that the library analysis hasn't seen yet (background ANALYSE)
                    return self._json({"paths": files.unanalysed(int(arg("v", "1") or 1), min(200, int(arg("limit", "50") or 50)))})
                if url.path == "/api/audio":
                    return self._audio(arg("path"))
                if url.path == "/api/stems":
                    ok, note = stems.available()
                    return self._json(dict(app.stems.status(arg("path")), available=ok, note=note))
                if url.path == "/api/structure/status":
                    ok, note = structure_ai.available()
                    return self._json(dict(app.structure.summary(), available=ok, note=note))
                if url.path == "/api/structure":
                    pth = arg("path")
                    if not files.is_served_audio(pth):
                        raise ValueError(f"not an audio file: {pth}")
                    ok, note = structure_ai.available()
                    if ok and arg("request") == "1":
                        app.structure.request(pth)
                    return self._json(dict(app.structure.info(pth), available=ok, note=note))
                if url.path == "/api/stemfile":
                    found = stems.stem_files(arg("path"))
                    if not found or arg("stem") not in found:
                        return self._send(404, b"no stems for that track yet", "text/plain")
                    return self._audio(str(found[arg("stem")]), trusted=True)
            except (OSError, ValueError) as exc:
                return self._json({"error": str(exc)}, 400)
            path = "index.html" if url.path in ("/", "/index.html") else url.path.lstrip("/")
            if path.startswith("static/"):
                path = path[len("static/"):]
            target = (STATIC / path).resolve()
            if STATIC.resolve() not in target.parents or not target.is_file():
                return self._send(404, b"not found", "text/plain")
            self._send(200, target.read_bytes(), CONTENT_TYPES.get(target.suffix, "application/octet-stream"))

        def _audio(self, path: str, trusted: bool = False) -> None:
            if not trusted and not files.is_served_audio(path):
                return self._send(404, b"not an audio file", "text/plain")
            size = os.path.getsize(path)
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(size))
            self.end_headers()
            with open(path, "rb") as f:
                shutil.copyfileobj(f, self.wfile, 256 * 1024)

        def _events(self, engine: bool, cid: str | None = None) -> None:
            if cid:
                app.stream_open(cid)
            try:
                self._event_loop(engine, cid)
            finally:
                if cid:
                    app.stream_closed(cid)

        def _event_loop(self, engine: bool, cid: str | None) -> None:
            self.send_response(200)
            self.send_header("Connection", "close")
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            last_chat = 0
            # replay recent chat so a reloaded page has context
            try:
                while True:
                    msgs = app.chat_since(last_chat)
                    if msgs:
                        last_chat = msgs[-1]["id"]
                    payload = app.frame(engine, cid)
                    payload["chat"] = msgs
                    self.wfile.write(b"data: " + json.dumps(payload).encode() + b"\n\n")
                    self.wfile.flush()
                    time.sleep(FRAME_S)
            except (BrokenPipeError, ConnectionResetError):
                return

        # -------------------------------------------------------------- POST
        def do_POST(self) -> None:
            if not self._authorized():
                return self._refuse()
            if urlparse(self.path).path == "/api/record":
                return self._record()
            try:
                route = urlparse(self.path).path
                body = self._body(5_000_000 if route == "/api/controllers" else 64_000)
                if route == "/api/load":  # e.g. from a library-only window
                    deck = _deck(body.get("deck"))
                    path = str(body["path"])
                    if not files.is_served_audio(path):
                        raise ValueError("not an audio file")
                    app.link.load_path(deck, path)
                elif route == "/api/ai":
                    text = str(body.get("text", "")).strip()[:500]
                    if not text:
                        raise ValueError("empty request")
                    if not app.ask(text):
                        return self._json({"ok": False, "error": "The AI is still working on the last request."}, 409)
                elif route == "/api/confirm":
                    app.answer(int(body["id"]), bool(body["ok"]))
                elif route == "/api/panic":
                    app.panic()
                elif route == "/api/reset":
                    app.reset()
                elif route == "/api/engine":
                    return self._json(dict(app.claim_engine(str(body["cid"])[:64], bool(body.get("force"))), ok=True))
                elif route == "/api/state":
                    cid = body.get("cid")
                    if not app.is_engine(str(cid) if cid else None):
                        return self._json({"ok": False, "engine": False}, 409)
                    app.link.update_from_page(body)
                elif route == "/api/automix":  # e.g. QUEUE from a library-only window
                    op = str(body.pop("op", ""))
                    if op == "queue":
                        path = str(body.get("path", ""))
                        if not files.is_served_audio(path):
                            raise ValueError("not an audio file")
                    app.link.automix_cmd(op, **{k: v for k, v in body.items() if k in ("path", "meta", "at", "value", "style", "bars")})
                elif route == "/api/bookmarks":
                    if body.get("save"):
                        return self._json(dict(files.save_bookmark(dict(body["save"])), ok=True))
                    if body.get("remove"):
                        return self._json(dict(files.remove_bookmark(str(body["remove"])), ok=True))
                    if body.get("last"):
                        last = dict(body["last"])
                        return self._json(dict(files.remember_position(str(last.get("dir", "")), str(last.get("path", ""))), ok=True))
                elif route == "/api/structure":
                    # queue the AI structure analyser for many tracks (library ANALYSE)
                    ok, note = structure_ai.available()
                    if not ok:
                        return self._json({"ok": False, "error": note})
                    out = {}
                    for pth in (body.get("paths") or [])[:5000]:
                        pth = str(pth)
                        if not files.is_served_audio(pth):
                            raise ValueError(f"not an audio file: {pth}")
                        out[pth] = app.structure.request(pth)
                    return self._json({"ok": True, "jobs": out})
                elif route == "/api/libraries":
                    if body.get("add"):
                        return self._json({"ok": True, "libraries": files.add_library(str(body["add"]))})
                    if body.get("remove"):
                        return self._json({"ok": True, "libraries": files.remove_library(str(body["remove"]))})
                elif route == "/api/stems":
                    if body.get("cancel"):
                        return self._json({"ok": True, "cancelled": app.stems.cancel_all()})
                    paths = body.get("paths") or [body.get("path")]
                    out = {}
                    for pth in paths[:5000]:
                        pth = str(pth)
                        if not files.is_served_audio(pth):
                            raise ValueError(f"not an audio file: {pth}")
                        out[pth] = app.stems.request(pth, front=bool(body.get("now")))
                    return self._json({"ok": True, "jobs": out})
                elif route == "/api/trackdata":
                    return self._json({"ok": True, "data": files.save_track_data(str(body["path"]), dict(body["data"]))})
                elif route == "/api/controllers":
                    if body.get("save"):
                        return self._json({"ok": True, "profile": controllers.save_profile(dict(body["save"]))})
                    if body.get("delete"):
                        return self._json({"ok": True, "deleted": controllers.delete_profile(str(body["delete"]))})
                    if body.get("import_mixxx"):
                        profile, skipped = controllers.import_mixxx(str(body["import_mixxx"]), body.get("name"))
                        saved = controllers.save_profile(profile)
                        return self._json({"ok": True, "profile": saved, "skipped": skipped})
                    raise ValueError("say save, delete or import_mixxx")
                elif route == "/api/audio/cards":
                    card = str(body["card"])
                    profile = str(body.get("profile") or "auto")
                    if profile == "auto":
                        found = next((c for c in audio_devices.list_cards() if c["name"] == card), None)
                        profile = found and audio_devices.best_multi_profile(found)
                        if not profile:
                            raise ValueError("that card has no 4-output profile")
                    audio_devices.set_card_profile(card, profile)
                    return self._json({"ok": True, "profile": profile})
                elif route == "/api/settings":
                    if "auto" in body:
                        app.set_auto(bool(body["auto"]))
                else:
                    return self._json({"ok": False, "error": "unknown route"}, 404)
                self._json({"ok": True})
            except (LinkError, SafetyError, KeyError, ValueError, TypeError, OSError) as exc:
                self.close_connection = True  # the body may not have been read
                self._json({"ok": False, "error": str(exc)}, HTTPStatus.BAD_REQUEST)

        def _record(self) -> None:
            q = parse_qs(urlparse(self.path).query)
            op, rid = q.get("op", [""])[0], q.get("id", [""])[0]
            try:
                if op == "start":
                    return self._json(dict(app.recorder.start(int(q.get("rate", ["48000"])[0])), ok=True))
                if op == "chunk":
                    n = int(self.headers.get("Content-Length") or 0)
                    if n > recorder.MAX_CHUNK:
                        raise ValueError("chunk too large")
                    app.recorder.chunk(rid, self.rfile.read(n))
                    return self._json({"ok": True})
                if op == "stop":
                    return self._json(dict(app.recorder.stop(rid), ok=True))
                raise ValueError("unknown recording op")
            except (ValueError, OSError) as exc:
                self.close_connection = True
                self._json({"ok": False, "error": str(exc)}, HTTPStatus.BAD_REQUEST)

    return Handler


COOKIE = "neon_k"
LOCKED_PAGE = (b"<!doctype html><meta charset=utf-8><title>NEON MIX MAKER</title>"
               b"<body style='background:#120f18;color:#ddd;font:18px system-ui;padding:3em'>"
               b"<h1>NEON MIX MAKER</h1><p>Open NEON from its launcher (or run <code>neonmix-gui</code>).<br>"
               b"For safety, NEON only answers its own windows.</p>")


def _cookie(header: str, name: str) -> str:
    for part in (header or "").split(";"):
        k, _, v = part.strip().partition("=")
        if k == name:
            return v
    return ""


def session_file() -> Path:
    return files.CONFIG_DIR / "session.json"


def write_session(port: int, token: str) -> None:
    """So a second launch and neonmix-xr can open windows with the key."""
    f = session_file()
    f.parent.mkdir(parents=True, exist_ok=True)
    tmp = f.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        json.dump({"port": port, "token": token}, fh)
    os.replace(tmp, f)


def read_token(port: int) -> str:
    try:
        d = json.loads(session_file().read_text())
        return d["token"] if d.get("port") == port else ""
    except (OSError, ValueError, KeyError):
        return ""


def with_key(url: str, token: str) -> str:
    if not token:
        return url
    return url + ("&" if "?" in url else "?") + "k=" + token


def _deck(deck: Any) -> int:
    d = int(deck)
    if d not in DECKS:
        raise ValueError("deck must be 1 or 2")
    return d


def open_window(url: str, kiosk: bool) -> None:
    """A browser window with no tabs or address bar, where Chromium-family browsers allow it."""
    exe = osinfo.find_browser()
    if exe:
        args = [exe, f"--app={url}", "--disable-pinch", "--overscroll-history-navigation=0",
                "--autoplay-policy=no-user-gesture-required", *KEEP_RUNNING_FLAGS]
        if not osinfo.is_mac():
            args.insert(2, "--class=NeonMixMaker")  # the window class Hyprland/X11 rules match on
        if kiosk:
            args.append("--kiosk")
        subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        return
    webbrowser.open(url)


def _running(url: str) -> bool:
    import urllib.request
    try:
        with urllib.request.urlopen(url + "api/config", timeout=2) as r:
            return r.status == 200
    except Exception:
        return False


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="neonmix-gui", description="NEON MIX MAKER DJ screen")
    ap.add_argument("--auto", action="store_true", help="the AI acts without asking first")
    ap.add_argument("--port", type=int, default=int(os.environ.get("NEON_GUI_PORT", 8800)))
    ap.add_argument("--lan", action="store_true", help="also serve to other devices on your network (no password!)")
    ap.add_argument("--kiosk", action="store_true", help="open full screen")
    ap.add_argument("--no-window", action="store_true", help="don't open a browser window")
    args = ap.parse_args(argv)

    token = secrets.token_urlsafe(24)
    hosts = None if args.lan else {f"127.0.0.1:{args.port}", f"localhost:{args.port}"}
    app = App(auto=args.auto, token=token, hosts=hosts)
    host = "0.0.0.0" if args.lan else "127.0.0.1"
    url = f"http://127.0.0.1:{args.port}/"
    try:
        server = ThreadingHTTPServer((host, args.port), make_handler(app))
    except OSError:
        # Already running (say, started from the app launcher twice): just open a window onto it.
        if _running(url):
            print(f"NEON MIX MAKER is already running at {url}")
            if not args.no_window:
                open_window(with_key(url, read_token(args.port)), args.kiosk)
            return 0
        raise
    write_session(args.port, token)
    server.daemon_threads = True
    print(f"NEON MIX MAKER at {url}  (Ctrl+C to quit)")
    if args.lan:
        print(f"On other devices: http://<this computer's address>:{args.port}/?k={token}  (the k= part is the password)")
    if not args.no_window:
        open_window(with_key(url, token), args.kiosk)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print()
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
