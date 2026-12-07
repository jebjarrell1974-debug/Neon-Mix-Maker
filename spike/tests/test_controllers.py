"""Controller profiles, Mixxx import, and the sound-card helper."""

from __future__ import annotations

import json
import threading
import urllib.request
from http.server import ThreadingHTTPServer

import pytest

from neonmix.gui import audio_devices, controllers, files
from neonmix.gui.server import App, make_handler
from neonmix.link import PageLink

# A tiny mapping in Mixxx's documented file format, written for this test.
MIXXX_XML = """<?xml version="1.0" encoding="utf-8"?>
<MixxxControllerPreset mixxxVersion="2.4" schemaVersion="1">
  <info><name>Acme DJ-2</name></info>
  <controller id="ACME DJ-2">
    <controls>
      <control><group>[Channel1]</group><key>play</key><status>0x90</status><midino>0x0B</midino><options><normal/></options></control>
      <control><group>[Channel2]</group><key>cue_default</key><status>0x91</status><midino>0x0C</midino></control>
      <control><group>[Channel1]</group><key>volume</key><status>0xB0</status><midino>0x13</midino></control>
      <control><group>[Channel1]</group><key>volume</key><status>0xB0</status><midino>0x33</midino></control>
      <control><group>[EqualizerRack1_[Channel1]_Effect1]</group><key>parameter3</key><status>0xB0</status><midino>0x07</midino></control>
      <control><group>[Master]</group><key>crossfader</key><status>0xB6</status><midino>0x1F</midino></control>
      <control><group>[Channel1]</group><key>hotcue_2_activate</key><status>0x97</status><midino>0x01</midino></control>
      <control><group>[Channel1]</group><key>AcmeDJ2.wheelTouch</key><status>0x90</status><midino>0x36</midino></control>
      <control><group>[Channel1]</group><key>AcmeDJ2.wheelTurn</key><status>0xB0</status><midino>0x22</midino></control>
      <control><group>[Channel1]</group><key>AcmeDJ2.tempoMSB</key><status>0xB0</status><midino>0x00</midino></control>
      <control><group>[Channel1]</group><key>AcmeDJ2.tempoLSB</key><status>0xB0</status><midino>0x20</midino></control>
      <control><group>[Library]</group><key>MoveVertical</key><status>0xB6</status><midino>0x40</midino><options><selectknob/></options></control>
      <control><group>[Channel1]</group><key>AcmeDJ2.mysteryThing</key><status>0x90</status><midino>0x70</midino></control>
    </controls>
    <outputs>
      <output><group>[Channel1]</group><key>play_indicator</key><status>0x90</status><midino>0x0B</midino><on>0x7F</on><off>0x00</off></output>
      <output><group>[Channel1]</group><key>hotcue_2_enabled</key><status>0x97</status><midino>0x01</midino></output>
    </outputs>
  </controller>
</MixxxControllerPreset>
"""


@pytest.fixture
def cfg(tmp_path, monkeypatch):
    monkeypatch.setattr(files, "CONFIG_DIR", tmp_path / "config")
    return tmp_path


def test_bundled_profiles_are_listed(cfg):
    names = {p["name"]: p for p in controllers.list_profiles()}
    assert "Pioneer DDJ-400" in names and "Reloop Mixon 8 Pro" in names
    ddj = names["Pioneer DDJ-400"]
    assert ddj["origin"] == "bundled" and ddj["audio"]["phones"] == [3, 4]
    assert any(c["do"] == "jog" for c in ddj["controls"])


def test_saved_profile_overrides_bundled(cfg):
    mixon = next(p for p in controllers.list_profiles() if p["id"] == "reloop-mixon-8-pro")
    mixon["controls"] = [{"midi": "90 0B", "deck": 1, "do": "play"}]
    saved = controllers.save_profile(mixon)
    assert saved["id"] == "reloop-mixon-8-pro" and saved["origin"] == "user"
    again = next(p for p in controllers.list_profiles() if p["id"] == "reloop-mixon-8-pro")
    assert again["origin"] == "user" and len(again["controls"]) == 1
    assert controllers.delete_profile("reloop-mixon-8-pro")
    assert next(p for p in controllers.list_profiles() if p["id"] == "reloop-mixon-8-pro")["origin"] == "bundled"


@pytest.mark.parametrize("bad", [
    {"controls": []},
    {"name": "x", "controls": [{"midi": "90 0B", "do": "play"}]},           # no deck
    {"name": "x", "controls": [{"midi": "90 0B", "deck": 1, "do": "fly"}]},  # unknown action
    {"name": "x", "controls": [{"midi": "zz", "deck": 1, "do": "play"}]},
    {"name": "x", "controls": [{"deck": 1, "do": "play"}]},
])
def test_bad_profiles_are_refused(cfg, bad):
    assert controllers.validate(bad)
    with pytest.raises(ValueError):
        controllers.save_profile(bad)


def test_import_mixxx_mapping(cfg):
    p, skipped = controllers.import_mixxx(MIXXX_XML)
    assert p["name"] == "Acme DJ-2" and "ACME DJ-2" in p["match"]
    by = {(c["do"], c.get("deck")): c for c in p["controls"]}
    assert by[("play", 1)]["midi"] == "90 0B"
    assert by[("cue", 2)]["midi"] == "91 0C"
    assert by[("volume", 1)] == {"midi": "B0 13", "do": "volume", "deck": 1, "lsb": "B0 33"}
    assert by[("eq_high", 1)]["midi"] == "B0 07"
    assert by[("crossfader", None)]["midi"] == "B6 1F"
    assert by[("hotcue_2", 1)]["midi"] == "97 01"
    assert by[("touch", 1)]["midi"] == "90 36"
    assert by[("jog", 1)]["enc"] == "offset64"
    assert by[("rate", 1)]["lsb"] == "B0 20"
    assert by[("browse", None)]["enc"] == "twos"
    assert any("mysteryThing" in s for s in skipped)
    assert {"midi": "90 0B", "deck": 1, "from": "play_lit", "on": 127, "off": 0} in p["leds"]
    assert {"midi": "97 01", "deck": 1, "from": "hotcue_2_status"} in p["leds"]
    assert controllers.validate(p) == []


def test_import_refuses_entities(cfg):
    with pytest.raises(ValueError):
        controllers.import_mixxx('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><x>&a;</x>')
    with pytest.raises(ValueError):
        controllers.import_mixxx("not xml at all <")


@pytest.fixture
def served(cfg):
    app = App(link=PageLink())
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(app))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()


def _post(url, body):
    req = urllib.request.Request(url, json.dumps(body).encode(), {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=3) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return json.loads(e.read())


def test_controller_routes(served):
    with urllib.request.urlopen(served + "/api/controllers") as r:
        assert any(p["name"] == "Pioneer DDJ-400" for p in json.loads(r.read())["profiles"])
    r = _post(served + "/api/controllers", {"import_mixxx": MIXXX_XML})
    assert r["ok"] and r["profile"]["origin"] == "user" and r["skipped"]
    r = _post(served + "/api/controllers", {"save": {"name": "My Box", "match": ["Box"], "controls": [{"midi": "90 01", "deck": 1, "do": "play"}]}})
    assert r["ok"] and r["profile"]["id"] == "my-box"
    r = _post(served + "/api/controllers", {"save": {"name": "bad", "controls": [{"midi": "90 01", "do": "play"}]}})
    assert not r["ok"]
    with urllib.request.urlopen(served + "/static/controllers.js") as r:
        assert b"NeonControllers" in r.read()
    with urllib.request.urlopen(served + "/") as r:
        html = r.read().decode()
    assert "/static/midi-core.js" in html and "/static/controllers.js" in html


def test_sound_cards(monkeypatch):
    monkeypatch.setattr(audio_devices.osinfo, "is_mac", lambda: False)
    cards = [{"name": "alsa_card.usb-Pioneer_DDJ-400", "active_profile": "output:analog-stereo",
              "properties": {"device.description": "DDJ-400"},
              "profiles": {"off": {}, "output:analog-stereo": {"description": "Analog Stereo Output", "available": True},
                           "output:analog-surround-40": {"description": "Analog Surround 4.0 Output", "available": True},
                           "pro-audio": {"description": "Pro Audio", "available": True}}},
             {"name": "alsa_card.pci", "active_profile": "output:analog-stereo", "properties": {},
              "profiles": {"output:analog-stereo": {"description": "Analog Stereo Output", "available": True}}}]
    sinks = [{"name": "ddj", "description": "DDJ-400 Analog Surround 4.0", "sample_specification": "s32le 4ch 48000Hz"}]
    monkeypatch.setattr(audio_devices, "_pactl", lambda *a: {"cards": cards, "sinks": sinks, "info": {"default_sink_name": "ddj"}}[a[-1]])
    got = audio_devices.list_cards()
    assert got[0]["multi"] and not got[1]["multi"]
    assert audio_devices.best_multi_profile(got[0]) == "output:analog-surround-40"
    assert audio_devices.list_outputs() == [{"name": "ddj", "description": "DDJ-400 Analog Surround 4.0", "channels": 4, "default": True}]
    with pytest.raises(ValueError):
        audio_devices.set_card_profile("card; rm -rf /", "pro-audio")
