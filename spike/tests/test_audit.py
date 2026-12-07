"""Fixes from the stability audit: one engine window, the key, recorder
repair, AI history, the separator's priority, tag reading and track data."""

from __future__ import annotations

import json
import struct
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from neonmix import agent as agent_mod
from neonmix.agent import DJAgent
from neonmix.decks import DeckTools
from neonmix.gui import files, recorder, server, stems
from neonmix.gui.server import App, make_handler
from neonmix.link import PageLink


# ------------------------------------------------------------ helpers
def serve(app):
    s = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(app))
    s.daemon_threads = True
    threading.Thread(target=s.serve_forever, daemon=True).start()
    return s, f"http://127.0.0.1:{s.server_address[1]}"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def call(url, body=None, headers=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data, {"Content-Type": "application/json", **(headers or {})})
    opener = urllib.request.build_opener(NoRedirect)
    try:
        with opener.open(req, timeout=3) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


@pytest.fixture
def cfg(tmp_path, monkeypatch):
    monkeypatch.setattr(files, "CONFIG_DIR", tmp_path / "config")
    return tmp_path


# ------------------------------------------------- one engine window
def test_first_window_gets_engine_second_stands_by():
    app = App(PageLink())
    assert app.claim_engine("a")["engine"]
    app.stream_open("a")
    assert not app.claim_engine("b")["engine"]
    assert app.is_engine("a") and not app.is_engine("b")
    assert not app.is_engine(None)  # a live window holds it


def test_take_over_only_when_nothing_plays():
    link = PageLink()
    app = App(link)
    app.claim_engine("a")
    app.stream_open("a")
    link.update_from_page({"decks": {"1": {"play": 1}}})
    assert not app.claim_engine("b", force=True)["engine"]
    link.update_from_page({"decks": {"1": {"play": 0}}})
    assert app.claim_engine("b", force=True)["engine"]
    assert app.engine_cid == "b"


def test_engine_passes_on_after_grace(monkeypatch):
    app = App(PageLink())
    app.claim_engine("a")
    app.stream_open("a")
    app.stream_closed("a")
    assert not app.claim_engine("b")["engine"]  # a reload gets a few seconds
    monkeypatch.setattr(server, "ENGINE_GRACE_S", 0)
    assert app.claim_engine("b")["engine"]


def test_state_from_a_standby_window_is_refused():
    link = PageLink()
    app = App(link)
    s, base = serve(app)
    try:
        assert json.loads(call(base + "/api/engine", {"cid": "a"})[2])["engine"]
        app.stream_open("a")
        code, _, _ = call(base + "/api/state", {"cid": "b", "decks": {"1": {"bpm": 99}}})
        assert code == 409
        assert link.get(1, "bpm") != 99
        code, _, _ = call(base + "/api/state", {"cid": "a", "decks": {"1": {"bpm": 99}}})
        assert code == 200 and link.get(1, "bpm") == 99
    finally:
        s.shutdown()


def test_frame_for_standby_window_says_not_engine():
    app = App(PageLink())
    app.claim_engine("a")
    app.stream_open("a")
    assert app.frame(engine=True, cid="b").get("engine") is False


# ------------------------------------------------------------- the key
@pytest.fixture
def locked():
    app = App(PageLink(), token="sekret")
    s, base = serve(app)
    host = base.split("//")[1]
    app.hosts = {host}
    yield app, base, host
    s.shutdown()


def test_api_needs_the_key(locked):
    app, base, _ = locked
    assert call(base + "/api/fs/roots")[0] == 403
    assert call(base + "/api/fs/roots", headers={"X-Neon-Key": "wrong"})[0] == 403
    assert call(base + "/api/fs/roots", headers={"X-Neon-Key": "sekret"})[0] == 200
    assert call(base + "/api/fs/roots", headers={"Cookie": "neon_k=sekret"})[0] == 200
    assert call(base + "/api/config")[0] == 200  # the launcher's "is it up" check


def test_page_without_key_is_locked(locked):
    _, base, _ = locked
    code, _, body = call(base + "/")
    assert code == 403 and b"NEON" in body


def test_launcher_link_sets_cookie_and_drops_key(locked):
    _, base, _ = locked
    code, h, _ = call(base + "/?k=sekret&takeover=1")
    assert code == 302
    assert h["Location"] == "/?takeover=1"
    assert "neon_k=sekret" in h["Set-Cookie"] and "HttpOnly" in h["Set-Cookie"] and "SameSite=Strict" in h["Set-Cookie"]
    assert call(base + "/?k=nope")[0] == 403


def test_wrong_host_and_foreign_origin_are_refused(locked):
    _, base, host = locked
    key = {"X-Neon-Key": "sekret"}
    assert call(base + "/api/fs/roots", headers={**key, "Host": "evil.example:80"})[0] == 403
    assert call(base + "/api/fs/roots", headers={**key, "Origin": "http://evil.example"})[0] == 403
    assert call(base + "/api/fs/roots", headers={**key, "Origin": f"http://{host}"})[0] == 200


def test_session_file_is_private_and_matches_port(cfg):
    server.write_session(5555, "tok")
    f = server.session_file()
    assert f.stat().st_mode & 0o777 == 0o600
    assert server.read_token(5555) == "tok"
    assert server.read_token(5556) == ""
    assert server.with_key("http://x/?a=1", "tok") == "http://x/?a=1&k=tok"
    assert server.with_key("http://x/", "") == "http://x/"


# ----------------------------------------------------------- recorder
def _wav_len(path):
    return struct.unpack("<I", path.read_bytes()[40:44])[0]


def test_recorder_keeps_header_current(tmp_path, monkeypatch):
    monkeypatch.setenv("NEON_RECORD_DIR", str(tmp_path))
    monkeypatch.setattr(recorder, "HEADER_EVERY_S", 0)
    r = recorder.Recorder()
    rec = r.start(48000)
    r.chunk(rec["id"], b"\x01\x00\x02\x00" * 100)
    from pathlib import Path
    assert _wav_len(Path(rec["path"])) == 400  # before stop: a crash here keeps the audio
    r.stop(rec["id"])


def test_repair_fixes_an_unfinished_file(tmp_path):
    p = tmp_path / "NEON mix old.wav"
    p.write_bytes(recorder._header(44100, 0) + b"\x00" * 4002)
    assert recorder.repair(p)
    assert _wav_len(p) == 4000
    assert not recorder.repair(p)  # already right
    (tmp_path / "junk.wav").write_bytes(b"nope")
    assert not recorder.repair(tmp_path / "junk.wav")


# --------------------------------------------------------------- AI
def _decks():
    k = PageLink()
    k.update_from_page({"decks": {"1": {"play": 1, "bpm": 120, "loaded": 1}, "2": {"loaded": 1, "bpm": 120}}})
    return DeckTools(k, confirm=None)


def _text(t):
    return SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=t)])


def test_failed_request_leaves_history_clean():
    def boom(**kw):
        raise RuntimeError("network down")
    client = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(create=boom)))
    a = DJAgent(_decks(), client=client, log=lambda _: None)
    with pytest.raises(RuntimeError):
        a.ask("mix")
    assert a.messages == []


def test_tool_crash_becomes_error_result(monkeypatch):
    calls = []

    def create(**kw):
        calls.append(json.loads(json.dumps(kw["messages"], default=lambda o: o.__dict__)))
        if len(calls) == 1:
            return SimpleNamespace(stop_reason="tool_use", content=[
                SimpleNamespace(type="tool_use", id="t1", name="transition", input={})])
        return _text("ok")

    def crash(*a, **k):
        raise TypeError("bad")
    monkeypatch.setattr(agent_mod, "run_tool", crash)
    client = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(create=create)))
    a = DJAgent(_decks(), client=client, log=lambda _: None)
    assert a.ask("mix") == "ok"
    result = calls[1][-1]["content"][0]
    assert result["is_error"] and "Failed" in result["content"]


def test_history_is_trimmed_at_request_starts():
    client = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(create=lambda **kw: _text("ok"))))
    a = DJAgent(_decks(), client=client, log=lambda _: None)
    for i in range(agent_mod.MAX_REQUESTS + 5):
        a.ask(f"request {i}")
    a._trim()
    starts = [m for m in a.messages if m["role"] == "user"]
    assert len(starts) <= agent_mod.MAX_REQUESTS
    assert a.messages[0]["role"] == "user" and isinstance(a.messages[0]["content"], str)


# ------------------------------------------------------- separator
def test_separator_runs_low_priority(monkeypatch):
    monkeypatch.setattr(stems.osinfo, "is_mac", lambda: False)
    monkeypatch.setattr(stems.shutil, "which", lambda name: "/usr/bin/" + name)
    args = stems._low_priority(["demucs", "x"])
    assert args[:3] == ["nice", "-n", "19"]
    assert "chrt" in args and "ionice" in args and args[-2:] == ["demucs", "x"]
    monkeypatch.setattr(stems.shutil, "which", lambda name: None)
    assert stems._low_priority(["demucs"]) == ["demucs"]
    env = stems._separator_env()
    assert int(env["OMP_NUM_THREADS"]) >= 1


def test_cancel_stops_the_running_job(tmp_path, monkeypatch):
    monkeypatch.setattr(stems, "CACHE", tmp_path / "cache")
    monkeypatch.setattr(stems, "_low_priority", lambda a: a)
    monkeypatch.setenv("NEON_STEMS_CMD", f"{sys.executable} -c \"import time; time.sleep(30)\"")
    track = tmp_path / "t.mp3"
    track.write_bytes(b"x")
    w = stems.StemWorker()
    w.request(str(track))
    for _ in range(100):
        if w._proc is not None:
            break
        time.sleep(0.05)
    assert w._proc is not None
    proc = w._proc
    assert w.cancel_all() >= 1
    assert proc.poll() is not None
    for _ in range(100):
        if w.status(str(track))["state"] == "none":
            break
        time.sleep(0.05)
    assert w.status(str(track))["state"] == "none"


def test_jobs_wait_while_a_mix_runs(tmp_path, monkeypatch):
    monkeypatch.setattr(stems, "CACHE", tmp_path / "cache")
    ran = []
    mixing = [True]
    w = stems.StemWorker(runner=ran.append, hold=lambda: mixing[0])
    w.request(str(tmp_path / "a.mp3"))
    time.sleep(1.3)
    assert ran == []
    mixing[0] = False
    for _ in range(40):
        if ran:
            break
        time.sleep(0.1)
    assert ran == [str(tmp_path / "a.mp3")]


# -------------------------------------------------- tags & track data
def _vorbis(fields):
    vendor = b"neon"
    out = struct.pack("<I", len(vendor)) + vendor + struct.pack("<I", len(fields))
    for f in fields:
        b = f.encode()
        out += struct.pack("<I", len(b)) + b
    return out


def test_flac_tags_found_after_a_big_picture(tmp_path):
    pic = b"\x00" * 200_000  # bigger than the first read
    com = _vorbis(["ARTIST=Gamma", "TITLE=Deep"])
    data = (b"fLaC"
            + bytes([0]) + (34).to_bytes(3, "big") + b"\x00" * 34          # STREAMINFO
            + bytes([6]) + len(pic).to_bytes(3, "big") + pic               # PICTURE
            + bytes([0x80 | 4]) + len(com).to_bytes(3, "big") + com)       # VORBIS_COMMENT, last
    p = tmp_path / "x.flac"
    p.write_bytes(data)
    tags = files.read_tags(p)
    assert tags.get("artist") == "Gamma" and tags.get("title") == "Deep"


def test_track_data_writes_once_after_a_burst(cfg, monkeypatch):
    monkeypatch.setattr(files, "WRITE_DELAY_S", 0.2)
    for i in range(20):
        files.save_track_data("/m/a.mp3", {"offset": i / 100})
    db = files.CONFIG_DIR / "tracks.json"
    assert files.track_data("/m/a.mp3")["offset"] == 0.19  # read back from memory at once
    time.sleep(0.5)
    assert json.loads(db.read_text())["/m/a.mp3"]["offset"] == 0.19


def test_flush_writes_pending_now(cfg, monkeypatch):
    monkeypatch.setattr(files, "WRITE_DELAY_S", 60)
    files.save_track_data("/m/b.mp3", {"bpm": 124})
    files.flush()
    assert json.loads((files.CONFIG_DIR / "tracks.json").read_text())["/m/b.mp3"]["bpm"] == 124
