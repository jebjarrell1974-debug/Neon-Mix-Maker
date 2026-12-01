"""The library on top of the analysis: what's saved per track, the rows and
search the screen and the AI get, the background analysis to-do list, and
bookmarks."""

import json

import pytest

from neonmix.agent import TOOLS, run_tool
from neonmix.decks import DeckTools
from neonmix.gui import files
from neonmix.link import PageLink

from test_gui import get, music, post, q, served  # noqa: F401  (fixtures)

REC = {"an_v": 1, "an_err": 0, "bpm": 124.0, "key": "8A", "offset": 0.42, "grid_v": 2, "length_s": 300,
       "lufs": -9.1, "energy": 8, "sections": 7, "key_changes": 1, "wave": "0123456789" * 6 + "9876"}


def test_the_analysis_fields_are_kept_and_shown(served, music):
    _, _, base = served
    path = str(music / "Beta - Peak Time.flac")
    post(base + "/api/trackdata", {"path": path, "data": dict(REC, auto_cues=1, evil=1)})
    d = get(f"{base}/api/trackdata?path={q(path)}")[1]
    assert d["grid_v"] == 2 and d["auto_cues"] == 1 and d["lufs"] == -9.1 and "evil" not in d
    rows = {r["path"]: r for r in get(f"{base}/api/tracks?dir={q(music)}&recursive=1")[1]["rows"]}
    row = rows[path]
    assert row["energy"] == 8 and row["lufs"] == -9.1 and row["sections"] == 7 and row["wave"] == REC["wave"]
    assert row["analysed"] == 1
    other = rows[str(music / "House" / "Alpha - Warm Up.mp3")]
    assert other["analysed"] == 0 and "energy" not in other


def test_background_analysis_to_do_list(served, music):
    _, _, base = served
    files.add_library(str(music))
    todo = get(f"{base}/api/library/todo?v=1")[1]["paths"]
    assert sorted(todo) == sorted([str(music / "Beta - Peak Time.flac"), str(music / "House" / "Alpha - Warm Up.mp3")])
    post(base + "/api/trackdata", {"path": todo[0], "data": REC})
    assert get(f"{base}/api/library/todo?v=1")[1]["paths"] == todo[1:]
    assert len(get(f"{base}/api/library/todo?v=2")[1]["paths"]) == 2  # a newer analysis redoes them


def test_search_by_energy(served, music):
    files.add_library(str(music))
    files._scan_cache.clear()
    hi, lo = str(music / "Beta - Peak Time.flac"), str(music / "House" / "Alpha - Warm Up.mp3")
    files.save_track_data(hi, REC)
    files.save_track_data(lo, dict(REC, energy=3))
    assert [r["path"] for r in files.search(energy_min=7, limit=10)] == [hi]
    assert [r["path"] for r in files.search(energy_max=4, limit=10)] == [lo]
    assert len(files.search(limit=10)) == 2


def test_the_ai_gets_energy_but_not_the_waveform():
    seen = {}

    def search(*a, **kw):
        seen.update(kw)
        return [dict(REC, path="/m/x.mp3", artist="A", title="T", analysed=1)]

    k = PageLink()
    out = json.loads(run_tool(DeckTools(k, search=search), "search_library",
                              {"query": "", "bpm_min": 0, "bpm_max": 0, "key": "", "energy_min": 7, "energy_max": 0}))
    assert seen == {"energy_min": 7}
    assert out[0]["energy"] == 8 and "wave" not in out[0] and "analysed" not in out[0]
    props = next(t for t in TOOLS if t["name"] == "search_library")["input_schema"]["properties"]
    assert {"energy_min", "energy_max"} <= set(props)


def test_bookmarks_and_where_you_were(served, music):
    _, _, base = served
    assert get(f"{base}/api/bookmarks")[1] == {"saved": [], "last": {}}
    mark = {"dir": str(music), "recursive": True, "q": "peak", "path": str(music / "Beta - Peak Time.flac"), "name": "Music: peak"}
    b = post(base + "/api/bookmarks", {"save": mark})[1]
    assert b["saved"] == [mark]
    post(base + "/api/bookmarks", {"save": dict(mark, q="warm")})  # same name: replaced, not doubled
    assert [m["q"] for m in get(f"{base}/api/bookmarks")[1]["saved"]] == ["warm"]
    post(base + "/api/bookmarks", {"last": {"dir": str(music), "path": mark["path"]}})
    assert get(f"{base}/api/bookmarks")[1]["last"] == {str(music): mark["path"]}
    post(base + "/api/bookmarks", {"remove": "Music: peak"})
    assert get(f"{base}/api/bookmarks")[1]["saved"] == []


def test_a_bookmark_needs_a_real_directory_path():
    with pytest.raises(ValueError):
        files._clean_mark({"dir": "relative/dir"})


def test_library_analyse_queues_the_ai_analyser(served, music, monkeypatch):
    app, _, base = served
    from neonmix.gui import structure_ai
    asked = []
    monkeypatch.setattr(structure_ai, "available", lambda: (True, "test analyser"))
    monkeypatch.setattr(app.structure, "request", lambda p: asked.append(p) or {"state": "queued"})
    paths = [str(music / "Beta - Peak Time.flac")]
    assert post(base + "/api/structure", {"paths": paths})[1] == {"ok": True, "jobs": {paths[0]: {"state": "queued"}}}
    assert asked == paths
    assert post(base + "/api/structure", {"paths": [str(music / "notes.txt")]})[0] == 400
    st = get(f"{base}/api/structure/status")[1]
    assert st["available"] and st["queued"] == 0 and st["running"] is None
    monkeypatch.setattr(structure_ai, "available", lambda: (False, "not installed"))
    assert post(base + "/api/structure", {"paths": paths})[1]["ok"] is False
