"""Auto mix through the AI's tools, and the Python/JS transition lists kept in step."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from neonmix.agent import run_tool
from neonmix.decks import TRANSITIONS, SafetyError

from test_decks import cmds, page, tools

STATIC = Path(__file__).resolve().parents[1] / "neonmix" / "gui" / "static"


def test_automix_on_and_off():
    k = page()
    assert "Auto mix on" in tools(k).automix(True)
    assert tools(k).automix(False).startswith("Auto mix off")
    assert cmds(k) == [
        {"t": "automix", "op": "on", "value": True},
        {"t": "automix", "op": "on", "value": False},
    ]


def test_automix_waits_for_the_confirm():
    k = page()
    with pytest.raises(SafetyError):
        tools(k, confirm=lambda _d: False).automix(True)
    assert cmds(k) == []


def test_settings_modes():
    k = page()
    t = tools(k)
    assert "shuffle through vocal_swap, drum_swap" in t.automix_settings("random", ["vocal_swap", "drum_swap"], 0)
    assert "always echo_out, 8 bars" in t.automix_settings("fixed", [], 8, "echo_out")
    assert cmds(k) == [
        {"t": "automix", "op": "settings", "mode": "random", "styles": ["vocal_swap", "drum_swap"], "bars": 0},
        {"t": "automix", "op": "settings", "mode": "fixed:echo_out", "styles": [], "bars": 8},
    ]
    with pytest.raises(SafetyError):
        t.automix_settings("fixed", [], 0, "")
    with pytest.raises(SafetyError):
        t.automix_settings("smart", ["wobble"], 0)
    with pytest.raises(SafetyError):
        t.automix_settings("smart", [], 12)


def test_next_transition_vocal_swap():
    # "mix the next one with a vocal swap", auto mix on, stems ready on both decks
    k = page({(1, "stems_ready"): 1, (2, "stems_ready"): 1})
    k.automix = {"on": True}
    out = run_tool(tools(k), "next_transition", {"style": "vocal_swap", "bars": 0})
    assert out == "The next transition will be vocal_swap."
    assert cmds(k) == [{"t": "automix", "op": "next", "style": "vocal_swap", "bars": 0}]


def test_next_transition_warns_about_fallback_and_automix_off():
    k = page()
    out = tools(k).next_transition("drum_swap", 16)
    assert "over 16 bars" in out and "bass_swap instead" in out and "Auto mix is off" in out


def test_queue_by_name_and_selected():
    k = page(selected="/m/sel.mp3")
    rows = [{"path": "/m/b.mp3", "artist": "Beta", "title": "Two", "bpm": 124, "key": "9A"}]
    t = tools(k, search=lambda q, *a: rows if "beta" in q else [])
    assert t.queue_track("beta", "next") == "Queued Beta - Two to play next."
    assert t.queue_track("", "end") == "Queued sel.mp3 at the end."
    assert cmds(k) == [
        {"t": "automix", "op": "queue", "path": "/m/b.mp3", "at": "next",
         "meta": {"artist": "Beta", "title": "Two", "bpm": 124, "key": "9A"}},
        {"t": "automix", "op": "queue", "path": "/m/sel.mp3", "at": "end"},
    ]
    with pytest.raises(SafetyError):
        t.queue_track("nothing like this", "end")


def test_mix_now_refuses_mid_transition():
    k = page()
    k.automix = {"on": True, "mixing": {"style": "blend"}}
    with pytest.raises(SafetyError):
        tools(k).mix_now()
    with pytest.raises(SafetyError):
        tools(k).transition(1, 2, 16, "blend")


def test_status_includes_automix():
    k = page()
    k.update_from_page({"automix": {"on": True, "queue_len": 3, "mode": "random"}})
    st = tools(k).status()
    assert st["automix"]["on"] is True and st["automix"]["queue_len"] == 3


@pytest.mark.skipif(not shutil.which("node"), reason="node isn't installed")
def test_python_and_page_know_the_same_transitions():
    out = subprocess.run(
        ["node", "-e", "console.log(JSON.stringify(require(process.argv[1]).catalog()))", str(STATIC / "automix.js")],
        capture_output=True, text=True, check=True,
    ).stdout
    js = json.loads(out)
    assert set(js) == set(TRANSITIONS)
    for style, (needs, fallback) in TRANSITIONS.items():
        assert js[style]["stems"] == needs and js[style]["fallback"] == fallback, style
