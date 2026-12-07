import json
from types import SimpleNamespace

import pytest

from neonmix.agent import TOOLS, DJAgent, run_tool
from neonmix.decks import DeckTools, SafetyError
from neonmix.link import LinkError, PageLink


def page(over=None, tracks=None, selected=None):
    """A link whose page reports: deck 1 playing at 120, deck 2 loaded and stopped."""
    k = PageLink()
    decks = {
        "1": {"play": 1, "bpm": 120, "loaded": 1, "duration": 300, "volume": 0.9, "position": 0.5},
        "2": {"play": 0, "bpm": 122, "loaded": 1, "duration": 200, "volume": 0},
    }
    for (d, name), v in (over or {}).items():
        decks[str(d)][name] = v
    k.update_from_page({
        "decks": decks, "global": {"crossfader": -1},
        "tracks": tracks or {"1": {"artist": "Alpha", "title": "Warm Up", "key": "8A", "path": "/m/a.mp3"}, "2": None},
        "selected": selected,
    })
    return k


def no_search(*_a, **_k):
    return []


def tools(k, **kw):
    kw.setdefault("search", no_search)
    return DeckTools(k, **kw)


def cmds(k):
    return k.take_commands()


def test_status_names_track_key_and_time_left():
    s = tools(page()).status()
    d1 = s["decks"][0]
    assert d1["track"] == "Alpha - Warm Up" and d1["key"] == "8A"
    assert d1["time_left_s"] == 150.0 and d1["playing"] is True
    assert s["crossfader"] == -1


def test_transition_is_handed_to_the_page():
    k = page()
    out = tools(k).transition(1, 2, 16, "bass_swap")
    assert "16 bars" in out and "next bar" in out
    assert cmds(k) == [{"t": "transition", "from": 1, "to": 2, "style": "bass_swap", "bars": 16}]


def test_stem_transition_says_when_it_falls_back():
    k = page()
    out = tools(k).transition(1, 2, 16, "vocal_swap")
    assert "bass_swap instead" in out
    k = page({(1, "stems_ready"): 1, (2, "stems_ready"): 1})
    assert "instead" not in tools(k).transition(1, 2, 16, "vocal_swap")


@pytest.mark.parametrize("over,args,why", [
    ({(1, "play"): 0}, (1, 2, 16, "blend"), "not playing"),
    ({(2, "loaded"): 0}, (1, 2, 16, "blend"), "no track"),
    ({(2, "play"): 1}, (1, 2, 16, "blend"), "already playing"),
    ({}, (1, 2, 12, "blend"), "bars"),
    ({}, (1, 2, 16, "wobble"), "style"),
    ({(1, "bpm"): 0}, (1, 2, 16, "blend"), "BPM"),
])
def test_transition_refusals(over, args, why):
    k = page(over)
    with pytest.raises(SafetyError, match=why):
        tools(k).transition(*args)
    assert cmds(k) == []


def test_values_are_clamped_and_mapped_to_engine_scales():
    k = page()
    t = tools(k)
    t.set_control(1, "volume", 5)
    t.set_control(1, "low", 0)      # kill
    t.set_control(1, "high", 1)     # flat
    t.set_control(1, "filter", -3)
    t.set_crossfader(9)
    vals = [(x["deck"], x["name"], x["value"]) for x in cmds(k)]
    assert vals == [(1, "volume", 1.0), (1, "eq_low", -1.0), (1, "eq_high", 0.0), (1, "filter", -1.0),
                    (None, "crossfader", 1.0)]


def test_ramp_uses_deck_tempo():
    k = page()
    tools(k).set_control(1, "filter", 0.5, over_beats=8)
    assert cmds(k)[0]["ms"] == 4000


def test_confirm_no_blocks_the_move():
    k = page()
    with pytest.raises(SafetyError, match="said no"):
        tools(k, confirm=lambda _d: False).transition(1, 2, 16, "blend")
    assert cmds(k) == []


def test_cannot_load_onto_playing_deck_and_loads_by_name():
    rows = [{"artist": "Beta", "title": "Peak Time", "path": "/m/b.mp3"}]
    k = page()
    t = DeckTools(k, search=lambda q, *a: rows if "peak" in q else [])
    with pytest.raises(SafetyError, match="playing"):
        t.load_track(1, "peak")
    with pytest.raises(SafetyError, match="matches"):
        t.load_track(2, "nothing")
    assert "Beta - Peak Time" in t.load_track(2, "peak")
    assert cmds(k) == [{"t": "load", "deck": 2, "path": "/m/b.mp3"}]


def test_load_selected_track():
    k = page(selected="/m/c.flac")
    assert "c.flac" in tools(k).load_selected(2)
    assert cmds(k) == [{"t": "load", "deck": 2, "path": "/m/c.flac"}]
    with pytest.raises(SafetyError, match="selected"):
        tools(page()).load_selected(2)


def test_loop_snaps_to_allowed_sizes():
    k = page()
    tools(k).loop(1, 3.5)
    assert cmds(k) == [
        {"t": "set", "deck": 1, "name": "loop_size", "value": 4},
        {"t": "set", "deck": 1, "name": "loop_auto", "value": 1},
        {"t": "set", "deck": 1, "name": "loop_auto", "value": 0},
    ]


def test_panic_drops_queued_moves():
    k = page()
    t = tools(k)
    t.transition(1, 2, 16, "blend")
    t.panic()
    assert cmds(k) == [{"t": "panic"}]


def test_link_refuses_unknown_controls():
    k = PageLink()
    with pytest.raises(LinkError):
        k.set(1, "self_destruct", 1)
    with pytest.raises(LinkError):
        k.set(3, "volume", 1)
    with pytest.raises(LinkError):
        k.press(1, "volume")


def test_page_state_ignores_junk():
    k = PageLink()
    k.update_from_page({"decks": {"9": {"play": 1}, "x": 1, "1": {"play": True, "bpm": 128, "s": "x"}},
                        "global": {"crossfader": 0.5}, "selected": 7})
    assert k.get(1, "bpm") == 128 and k.get(1, "play") == 0  # bools aren't numbers here
    assert k.get(None, "crossfader") == 0.5 and k.selected is None


def test_tool_schemas_are_strict():
    for t in TOOLS:
        schema = t["input_schema"]
        assert t["strict"] is True
        assert schema["additionalProperties"] is False
        assert set(schema["required"]) == set(schema["properties"])


class FakeClient:
    """Scripted stand-in for anthropic.Anthropic: one tool call, then text."""

    def __init__(self):
        self.calls = []
        self.beta = SimpleNamespace(messages=SimpleNamespace(create=self.create))

    def create(self, **kw):
        self.calls.append(kw)
        if len(self.calls) == 1:
            return SimpleNamespace(
                stop_reason="tool_use",
                content=[
                    SimpleNamespace(
                        type="tool_use", id="t1", name="transition",
                        input={"from_deck": 1, "to_deck": 2, "bars": 16, "style": "blend"},
                    )
                ],
            )
        return SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text="Mixing now.")])


def test_agent_runs_tool_and_returns_text():
    k = page()
    client = FakeClient()
    agent = DJAgent(tools(k), client=client, log=lambda _: None)
    assert agent.ask("mix into the next one") == "Mixing now."
    first = client.calls[0]
    assert first["model"] == "claude-opus-5-5"
    assert first["fallbacks"] == "default"
    assert "<deck_status>" in first["messages"][0]["content"]
    assert any(c["t"] == "transition" and c["style"] == "blend" for c in cmds(k))
    result = agent.messages[2]["content"][0]  # user turn carrying the tool result
    assert result["type"] == "tool_result" and result["is_error"] is False


def test_refused_tool_comes_back_as_error():
    k = page({(2, "loaded"): 0})
    out = run_tool(tools(k), "get_status", {})
    assert json.loads(out)["decks"][1]["loaded"] is False
    with pytest.raises(SafetyError):
        run_tool(tools(k), "transition", {"from_deck": 1, "to_deck": 2, "bars": 16, "style": "blend"})


def test_search_tool_uses_the_libraries():
    seen = []
    t = DeckTools(page(), search=lambda *a: seen.append(a) or [{"title": "X"}])
    out = run_tool(t, "search_library", {"query": "house", "bpm_min": 0, "bpm_max": 125, "key": ""})
    assert json.loads(out) == [{"title": "X"}]
    assert seen == [("house", None, 125, None)]
