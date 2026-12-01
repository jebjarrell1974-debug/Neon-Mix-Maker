"""Song structure on the Python side: the AI tools that use it, and the
optional AI structure analyser (structure_ai.py) with a stand-in command."""

import json
import sys
import time

import pytest

from neonmix.agent import TOOLS, run_tool
from neonmix.decks import DeckTools, SafetyError
from neonmix.gui import structure_ai
from neonmix.link import BUTTONS, SETTABLE, PageLink

SECTIONS = [
    {"name": "INTRO", "type": "intro", "bar": 1, "bars": 16, "start_s": 0},
    {"name": "BUILDUP 1", "type": "buildup", "bar": 17, "bars": 8, "start_s": 30},
    {"name": "DROP 1", "type": "drop", "bar": 25, "bars": 16, "start_s": 45},
    {"name": "BREAKDOWN", "type": "breakdown", "bar": 41, "bars": 16, "start_s": 75},
    {"name": "DROP 2", "type": "drop", "bar": 57, "bars": 16, "start_s": 105},
    {"name": "OUTRO", "type": "outro", "bar": 73, "bars": 16, "start_s": 135},
]


def page(section_index=2, playing=1, structure=True):
    k = PageLink()
    k.update_from_page({
        "decks": {"1": {"play": playing, "bpm": 126, "loaded": 1, "duration": 170, "section_index": section_index,
                        "bars_to_next": 6, "phrase_bar": 3, "phrase_sync": 1},
                  "2": {"play": 0, "loaded": 0}},
        "tracks": {"1": {"artist": "A", "title": "B", "key": "8A", "key_now": "10A", "path": "/m/a.mp3",
                         "section": "BUILDUP 1", "next_section": "DROP 1", "lufs": -8.4,
                         "structure": {"sections": SECTIONS, "key_changes": [{"key": "8A", "bar": 1}, {"key": "10A", "bar": 57}],
                                       "lufs": -8.4, "phrase_bars": 8, "source": "neon"} if structure else None}},
    })
    return k


def tools(k):
    return DeckTools(k, search=lambda *a, **kw: [])


def test_status_tells_the_ai_where_it_is_in_the_song():
    st = tools(page()).deck_status(1)
    assert st["section_now"] == "BUILDUP 1" and st["next_section"] == "DROP 1"
    assert st["bars_to_next_section"] == 6 and st["bar_in_phrase"] == 3
    assert st["sections"][2] == "3. DROP 1 (bar 25, 16 bars)"
    assert st["key_now"] == "10A" and st["key_changes"] == ["8A from bar 1", "10A from bar 57"]
    assert st["loudness_lufs"] == -8.4
    # before the analysis there's nothing extra
    assert "sections" not in tools(page(structure=False)).deck_status(1)


def test_jump_to_section_by_number_name_and_kind():
    k = page(section_index=2)  # in BUILDUP 1
    t = tools(k)
    assert "DROP 1" in t.jump_to_section(1, "drop")  # the next drop
    assert k.take_commands()[-2] == {"t": "set", "deck": 1, "name": "section_3", "value": 1}
    t.jump_to_section(1, "drop 2", loop=True)
    assert k.take_commands()[-2]["name"] == "section_loop_5"
    t.jump_to_section(1, "6")
    assert k.take_commands()[-2]["name"] == "section_6"
    # past the last drop, "drop" goes back to the first one
    k2 = page(section_index=6)
    tools(k2).jump_to_section(1, "drop")
    assert k2.take_commands()[-2]["name"] == "section_3"


def test_jump_to_section_refuses_clearly():
    with pytest.raises(SafetyError, match="sections are: INTRO"):
        tools(page()).jump_to_section(1, "chorus")
    with pytest.raises(SafetyError, match="sections 1 to 6"):
        tools(page()).jump_to_section(1, "9")
    with pytest.raises(SafetyError, match="isn't analysed yet"):
        tools(page(structure=False)).jump_to_section(1, "drop")


def test_loop_structure_and_the_tools_are_wired():
    k = page()
    assert run_tool(tools(k), "loop_structure", {"deck": 1, "what": "phrase"}).startswith("Looping")
    assert k.take_commands()[-2]["name"] == "loop_phrase"
    names = {t["name"] for t in TOOLS}
    assert {"jump_to_section", "loop_structure"} <= names
    assert run_tool(tools(page()), "jump_to_section", {"deck": 1, "section": "outro", "loop": False})
    for b in ("section_1", "section_32", "section_loop_8", "section_next", "section_prev", "loop_section", "loop_phrase", "edit_clear"):
        assert b in BUTTONS
    assert "phrase_sync" in SETTABLE


@pytest.fixture
def analyser(tmp_path, monkeypatch):
    monkeypatch.setattr(structure_ai, "CACHE", tmp_path / "cache")
    (tmp_path / "cache").mkdir()
    script = tmp_path / "fake_allin1.py"
    script.write_text(
        "import json, sys, pathlib\n"
        "out, track = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])\n"
        "if track.name.startswith('broken'): sys.exit('could not read the file')\n"
        "(out / 'struct').mkdir(parents=True, exist_ok=True)\n"
        "(out / 'struct' / (track.stem + '.json')).write_text(json.dumps({'bpm': 126, 'downbeats': [0.5, 2.4],\n"
        "  'segments': [{'start': 0, 'end': 30.1, 'label': 'intro'}, {'start': 30.1, 'end': 60, 'label': 'chorus'},\n"
        "               {'start': 'x', 'end': 1, 'label': 'bad'}]}))\n"
    )
    monkeypatch.setenv("NEON_STRUCTURE_CMD", f"{sys.executable} {script} {{out}} {{track}}")
    return structure_ai.StructureWorker()


def wait_done(w, path):
    for _ in range(100):
        st = w.status(path)
        if st["state"] in ("done", "error"):
            return st
        time.sleep(0.05)
    return w.status(path)


def test_ai_structure_runs_once_and_is_cached(analyser, tmp_path):
    track = tmp_path / "song.mp3"
    track.write_bytes(b"x")
    assert structure_ai.available()[0]
    assert analyser.request(str(track))["state"] == "queued"
    assert wait_done(analyser, str(track))["state"] == "done"
    info = analyser.info(str(track))
    assert info["result"]["segments"] == [{"start": 0.0, "end": 30.1, "label": "intro"}, {"start": 30.1, "end": 60.0, "label": "chorus"}]
    assert info["result"]["downbeats"] == [0.5, 2.4]
    assert json.loads(structure_ai.result_file(str(track)).read_text())["bpm"] == 126
    assert analyser.request(str(track)) == {"state": "done"}  # cached: no second run


def test_a_failed_ai_analysis_is_reported(analyser, tmp_path):
    track = tmp_path / "broken.mp3"
    track.write_bytes(b"x")
    analyser.request(str(track))
    st = wait_done(analyser, str(track))
    assert st["state"] == "error" and "could not read" in st["error"]


def test_without_an_analyser_neon_says_its_own_analysis_is_used(monkeypatch):
    monkeypatch.delenv("NEON_STRUCTURE_CMD", raising=False)
    monkeypatch.setattr(structure_ai, "default_cmd", lambda: None)
    ok, note = structure_ai.available()
    assert not ok and "NEON's own analysis" in note
