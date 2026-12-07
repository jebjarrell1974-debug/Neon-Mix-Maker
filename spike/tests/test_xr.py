"""Laying NEON out across the VITURE glasses' canvases."""

from neonmix.gui import xr


def mon(name, x, y, w, h, ws):
    return {"name": name, "x": x, "y": y, "width": w, "height": h, "activeWorkspace": {"id": ws}}


GLASSES = [
    mon("eDP-1", 0, 0, 1920, 1080, 1),
    mon("DP-4", 0, -3000, 1920, 1080, 2),           # the glasses themselves, parked
    mon("HEADLESS-46", 1920, 0, 1920, 1440, 51),    # centre
    mon("HEADLESS-45", -2000, 0, 1920, 1440, 61),   # left
    mon("HEADLESS-47", 5000, 0, 1920, 1440, 71),    # right
    mon("HEADLESS-48", 1000, -400, 3072, 320, 81),  # status strip
]


def test_canvases_are_sorted_left_to_right_and_the_strip_is_found():
    slots = xr.canvases(GLASSES)
    assert slots["left"].name == "HEADLESS-45"
    assert slots["centre"].name == "HEADLESS-46"
    assert slots["right"].name == "HEADLESS-47"
    assert slots["strip"].name == "HEADLESS-48"


def test_real_monitors_are_never_used():
    assert xr.canvases([mon("eDP-1", 0, 0, 1920, 1080, 1)]) == {}


def test_each_canvas_gets_its_panel():
    got = {p: (c.workspace, u) for p, c, u in xr.plan(xr.canvases(GLASSES), "http://127.0.0.1:8800/")}
    assert got["library"] == (61, "http://127.0.0.1:8800/?panel=library")
    assert got["decks"] == (51, "http://127.0.0.1:8800/?panel=decks")
    assert got["ai"] == (71, "http://127.0.0.1:8800/?panel=ai")
    assert got["hud"] == (81, "http://127.0.0.1:8800/?panel=hud")


def test_one_canvas_shows_the_whole_controller():
    got = xr.plan(xr.canvases([mon("HEADLESS-1", 0, 0, 1920, 1440, 51)]), "http://x/")
    assert [(p, u) for p, _, u in got] == [("decks", "http://x/?panel=all")]


def test_each_panel_window_has_its_own_profile_and_class():
    a = xr.window_argv("chromium", "ai", "http://x/?panel=ai")
    assert "--class=NeonMixMaker-ai" in a
    assert any(x.startswith("--user-data-dir=") and x.endswith("/neonmix/xr/ai") for x in a)


def test_sound_comes_back_from_the_glasses(monkeypatch):
    calls, state = [], {"default": "glasses-hdmi", "sinks": {"glasses-hdmi"}}

    def fake_run(*cmd, check=False):
        calls.append(cmd)
        if cmd[:2] == ("pactl", "get-default-sink"):
            return state["default"]
        if cmd[:3] == ("pactl", "list", "short"):
            return "\n".join(f"1\t{n}\tx" for n in state["sinks"])
        if cmd[:2] == ("pactl", "set-card-profile"):
            state["sinks"] = {"laptop-speakers"}
        if cmd[:2] == ("pactl", "set-default-sink"):
            state["default"] = cmd[2]
        return ""

    monkeypatch.setattr(xr, "run", fake_run)
    monkeypatch.setattr(xr.shutil, "which", lambda n: "/usr/bin/" + n)
    assert xr.restore_sound("laptop-speakers") == "laptop-speakers"
    assert any(c[:2] == ("pactl", "set-card-profile") for c in calls)  # analog output brought back first


def test_exec_rule_goes_through_hyprctl_eval(monkeypatch):
    calls = []
    monkeypatch.setattr(xr, "run", lambda *c, check=False: calls.append(c) or "")
    xr.hypr_exec("workspace 51 silent", ["chromium", "--app=http://x/?panel=ai"])
    assert calls == [("hyprctl", "eval",
                      'hl.dispatch(hl.dsp.exec_cmd("[workspace 51 silent] chromium \'--app=http://x/?panel=ai\'"))')]
