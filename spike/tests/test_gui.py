"""The DJ screen's server: music on disk, audio streaming, page link, on-screen AI confirms."""

from __future__ import annotations

import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from http.server import ThreadingHTTPServer

import pytest

from neonmix.gui import files
from neonmix.gui.server import App, make_handler
from neonmix.link import PageLink


class FakeAgent:
    def __init__(self, app_ref):
        self.app_ref = app_ref

    def ask(self, text):
        return self.app_ref[0].decks.transition(1, 2, 16, "blend")

    def reset(self):
        pass


@pytest.fixture
def music(tmp_path, monkeypatch):
    monkeypatch.setattr(files, "CONFIG_DIR", tmp_path / "config")
    monkeypatch.setattr(files.Path, "home", classmethod(lambda cls: tmp_path / "home"))  # no ~/Music default
    files._tag_cache.clear()
    root = tmp_path / "Music"
    (root / "House").mkdir(parents=True)
    (root / "House" / "Alpha - Warm Up.mp3").write_bytes(b"ID3fake-audio")
    (root / "Beta - Peak Time.flac").write_bytes(b"fLaCfake")
    (root / "notes.txt").write_text("not audio")
    (root / ".hidden").mkdir()
    return root


@pytest.fixture
def served(music):
    link = PageLink()
    link.update_from_page({"decks": {"1": {"play": 1, "bpm": 120, "loaded": 1}, "2": {"loaded": 1, "bpm": 120}}})
    ref = []
    app = App(link, agent=FakeAgent(ref))
    ref.append(app)
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(app))
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield app, link, f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()


def post(url, body):
    req = urllib.request.Request(url, json.dumps(body).encode(), {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=3) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def get(url):
    try:
        with urllib.request.urlopen(url, timeout=3) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def q(path):
    return urllib.parse.quote(str(path))


def wait_for(cond, timeout=3.0):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.02)
    return False


def crossfades(link):
    return [c for c in link.take_commands() if c.get("name") == "crossfader" or c.get("t") == "transition"]


# -------------------------------------------------------------------- page
def test_page_and_static_files_are_served(served):
    _, _, base = served
    html = urllib.request.urlopen(base + "/").read().decode()
    assert "NEON" in html and "/static/app.js" in html and "/static/engine.js" in html
    for f in ("app.css", "engine.js", "deck-worklet.js"):
        assert urllib.request.urlopen(base + "/static/" + f).status == 200


def test_static_files_cannot_escape_the_folder(served):
    _, _, base = served
    with pytest.raises(urllib.error.HTTPError):
        urllib.request.urlopen(base + "/static/../server.py")


# ------------------------------------------------------------------- music
def test_directory_listing_shows_folders_and_counts_audio(served, music):
    _, _, base = served
    code, d = get(f"{base}/api/fs?path={q(music)}")
    assert code == 200
    assert d["dirs"] == ["House"] and d["audio_files"] == 1  # hidden dir and .txt left out
    assert d["parent"] == str(music.parent)


def test_tracks_flat_recursive_and_search(served, music):
    _, _, base = served
    flat = get(f"{base}/api/tracks?dir={q(music)}")[1]["rows"]
    assert [r["title"] for r in flat] == ["Peak Time"] and flat[0]["artist"] == "Beta"
    deep = get(f"{base}/api/tracks?dir={q(music)}&recursive=1")[1]["rows"]
    assert {r["title"] for r in deep} == {"Peak Time", "Warm Up"}
    found = get(f"{base}/api/tracks?dir={q(music)}&recursive=1&q=alpha")[1]["rows"]
    assert [r["title"] for r in found] == ["Warm Up"]


def test_libraries_add_remove_and_ai_search(served, music):
    _, _, base = served
    code, body = post(base + "/api/libraries", {"add": str(music)})
    assert code == 200 and str(music) in body["libraries"]
    assert get(base + "/api/fs/roots")[1]["libraries"] == [str(music)]
    assert [r["title"] for r in files.search("peak")] == ["Peak Time"]
    assert post(base + "/api/libraries", {"add": str(music / "nope")})[0] == 400
    assert post(base + "/api/libraries", {"remove": str(music)})[1]["libraries"] == []


def test_track_data_round_trip_feeds_the_table(served, music):
    _, _, base = served
    path = str(music / "Beta - Peak Time.flac")
    post(base + "/api/trackdata", {"path": path, "data": {"bpm": 126.0, "key": "8A", "cue": 1.5, "evil": 1}})
    d = get(f"{base}/api/trackdata?path={q(path)}")[1]
    assert d == {"bpm": 126.0, "key": "8A", "cue": 1.5}
    row = get(f"{base}/api/tracks?dir={q(music)}")[1]["rows"][0]
    assert row["bpm"] == 126.0 and row["key"] == "8A"


def test_audio_is_served_only_for_audio_files(served, music):
    _, _, base = served
    body = urllib.request.urlopen(f"{base}/api/audio?path={q(music / 'Beta - Peak Time.flac')}").read()
    assert body == b"fLaCfake"
    for bad in (music / "notes.txt", "relative.mp3", music / "missing.mp3"):
        with pytest.raises(urllib.error.HTTPError):
            urllib.request.urlopen(f"{base}/api/audio?path={q(bad)}")


# -------------------------------------------------------------- page link
def test_page_state_and_load_requests(served, music):
    app, link, base = served
    post(base + "/api/state", {"decks": {"2": {"bpm": 124.5}}, "selected": "/x.mp3",
                               "tracks": {"2": {"artist": "B", "title": "T", "key": "9A"}}})
    assert link.get(2, "bpm") == 124.5 and link.selected == "/x.mp3"
    assert app.decks.deck_status(2)["track"] == "B - T"
    path = str(music / "Beta - Peak Time.flac")
    assert post(base + "/api/load", {"deck": 2, "path": path})[0] == 200
    assert app.frame(engine=False)["cmds"] == []  # only the engine window takes commands
    assert app.frame()["cmds"] == [{"t": "load", "deck": 2, "path": path}]
    assert post(base + "/api/load", {"deck": 2, "path": str(music / "notes.txt")})[0] == 400
    assert post(base + "/api/load", {"deck": 5, "path": path})[0] == 400


# ---------------------------------------------------------------------- AI
def test_ai_move_waits_for_the_on_screen_confirm(served):
    app, link, base = served
    assert post(base + "/api/ai", {"text": "mix into deck 2"})[0] == 200
    assert wait_for(lambda: app.pending is not None)
    assert crossfades(link) == []  # nothing yet
    frame = app.frame()
    assert frame["ai"]["confirm"]["text"].startswith("Mix from deck 1 into deck 2")
    post(base + "/api/confirm", {"id": app.pending["id"], "ok": True})
    got = []
    assert wait_for(lambda: got.extend(crossfades(link)) or got)
    assert got[0] == {"t": "transition", "from": 1, "to": 2, "style": "blend", "bars": 16}
    assert wait_for(lambda: any(m["who"] == "neon" for m in app.chat))


def test_cancel_on_screen_means_nothing_moves(served):
    app, link, base = served
    post(base + "/api/ai", {"text": "mix into deck 2"})
    assert wait_for(lambda: app.pending is not None)
    post(base + "/api/confirm", {"id": app.pending["id"], "ok": False})
    assert wait_for(lambda: not app.ai_busy)
    assert crossfades(link) == []


def test_panic_cancels_a_pending_confirm_and_tells_the_page(served):
    app, link, base = served
    post(base + "/api/ai", {"text": "mix"})
    assert wait_for(lambda: app.pending is not None)
    post(base + "/api/panic", {})
    assert wait_for(lambda: not app.ai_busy)
    assert link.take_commands() == [{"t": "panic"}]


def test_auto_mode_skips_the_confirm(served):
    app, link, base = served
    post(base + "/api/settings", {"auto": True})
    assert app.auto
    post(base + "/api/ai", {"text": "mix"})
    got = []
    assert wait_for(lambda: got.extend(crossfades(link)) or got)


# -------------------------------------------------------------- tag reader
def _id3v23(frames):
    body = b""
    for fid, text in frames.items():
        data = b"\x03" + text.encode()
        body += fid.encode() + len(data).to_bytes(4, "big") + b"\x00\x00" + data
    size = len(body)
    ss = bytes([(size >> 21) & 0x7F, (size >> 14) & 0x7F, (size >> 7) & 0x7F, size & 0x7F])
    return b"ID3\x03\x00\x00" + ss + body


def _flac(comments):
    vendor = b"neon"
    vc = len(vendor).to_bytes(4, "little") + vendor + len(comments).to_bytes(4, "little")
    for c in comments:
        vc += len(c.encode()).to_bytes(4, "little") + c.encode()
    streaminfo = b"\x00" + (34).to_bytes(3, "big") + b"\x00" * 34
    return b"fLaC" + streaminfo + bytes([0x84]) + len(vc).to_bytes(3, "big") + vc


def test_tags_are_read_without_a_gpl_library(tmp_path):
    mp3 = tmp_path / "x.mp3"
    mp3.write_bytes(_id3v23({"TIT2": "Night Drive", "TPE1": "Neon", "TBPM": "124", "TKEY": "8A", "TCON": "(13)House"})
                    + b"\xff\xfb" + b"\x00" * 100)
    assert files.read_tags(mp3) == {"title": "Night Drive", "artist": "Neon", "bpm": "124", "key": "8A",
                                    "genre": "House"}
    fl = tmp_path / "y.flac"
    fl.write_bytes(_flac(["ARTIST=Aurora", "title=Skyline", "BPM=128"]))
    assert files.read_tags(fl) == {"artist": "Aurora", "title": "Skyline", "bpm": "128"}
    files._tag_cache.clear()
    row = files.tracks(str(tmp_path))["rows"]
    assert {(r["artist"], r["title"], r["bpm"]) for r in row} == {("Neon", "Night Drive", 124.0), ("Aurora", "Skyline", 128.0)}


# ------------------------------------------------------------------- stems
@pytest.fixture
def separator(tmp_path, monkeypatch):
    import sys

    from neonmix.gui import stems

    monkeypatch.setattr(stems, "CACHE", tmp_path / "stems")
    script = Path(__file__).with_name("fake_separator.py")
    monkeypatch.setenv("NEON_STEMS_CMD", f"{sys.executable} {script} {{out}} {{track}}")
    return stems


def test_stems_are_separated_cached_and_served(served, music, separator):
    app, link, base = served
    track = str(music / "Beta - Peak Time.flac")
    assert get(f"{base}/api/stems?path={q(track)}")[1]["state"] == "none"
    code, body = post(base + "/api/stems", {"path": track, "now": True})
    assert code == 200 and body["jobs"][track]["state"] in ("queued", "running", "done")
    assert wait_for(lambda: get(f"{base}/api/stems?path={q(track)}")[1]["state"] == "done", 15)
    for s in separator.STEMS:
        assert urllib.request.urlopen(f"{base}/api/stemfile?path={q(track)}&stem={s}").status == 200
    rows = get(f"{base}/api/tracks?dir={q(music)}")[1]["rows"]
    assert rows[0]["stems"] is True
    with pytest.raises(urllib.error.HTTPError):  # only the four stem names are served
        urllib.request.urlopen(f"{base}/api/stemfile?path={q(track)}&stem=../../etc")


def test_a_failed_separation_is_reported_and_the_queue_keeps_going(served, music, separator):
    app, link, base = served
    bad = music / "broken - track.mp3"
    bad.write_bytes(b"ID3junk")
    good = str(music / "House" / "Alpha - Warm Up.mp3")
    post(base + "/api/stems", {"paths": [str(bad), good]})
    assert wait_for(lambda: get(f"{base}/api/stems?path={q(good)}")[1]["state"] == "done", 15)
    st = get(f"{base}/api/stems?path={q(bad)}")[1]
    assert st["state"] == "error" and "could not read" in st["error"]
    assert post(base + "/api/stems", {"path": str(music / "notes.txt")})[0] == 400


def test_ai_stem_moves_need_ready_stems(served):
    app, link, base = served
    with pytest.raises(Exception, match="no stems yet"):
        app.decks.set_stem(1, "vocals", 0)
    link.update_from_page({"decks": {"1": {"stems_ready": 1}}})
    app.set_auto(True)
    assert "vocals -> 0" in app.decks.set_stem(1, "vocals", 0, over_beats=4)
    c = link.take_commands()[-1]
    assert c == {"t": "fade", "deck": 1, "name": "stem_vocals", "value": 0.0, "ms": 2000, "delay": 0}
