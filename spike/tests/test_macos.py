"""The macOS paths, tested on any OS by pretending to be a Mac."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from neonmix.gui import audio_devices, files, osinfo, server, stems, xr

PROFILER = {"SPAudioDataType": [{"_name": "coreaudio_device", "_items": [
    {"_name": "MacBook Pro Speakers", "coreaudio_device_output": 2,
     "coreaudio_default_audio_output_device": "spaudio_yes"},
    {"_name": "MacBook Pro Microphone", "coreaudio_device_input": 1},
    {"_name": "DDJ-400", "coreaudio_device_input": 2, "coreaudio_device_output": 4},
]}]}


@pytest.fixture
def mac(monkeypatch):
    monkeypatch.setattr(osinfo, "is_mac", lambda: True)


def test_sound_outputs_come_from_system_profiler(mac, monkeypatch):
    seen = []

    def fake_run(cmd, **kw):
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, json.dumps(PROFILER), "")

    monkeypatch.setattr(audio_devices.subprocess, "run", fake_run)
    assert audio_devices.list_outputs() == [
        {"name": "MacBook Pro Speakers", "description": "MacBook Pro Speakers", "channels": 2, "default": True},
        {"name": "DDJ-400", "description": "DDJ-400", "channels": 4, "default": False},
    ]
    assert seen[0][-2:] == ["-json", "SPAudioDataType"]
    assert audio_devices.list_cards() == []  # Core Audio has no profiles to switch
    assert "macOS" in audio_devices.note()
    with pytest.raises(OSError):
        audio_devices.set_card_profile("DDJ-400", "pro-audio")


def test_linux_has_no_note(monkeypatch):
    monkeypatch.setattr(osinfo, "is_mac", lambda: False)
    assert audio_devices.note() == ""


def test_drive_roots_are_volumes(mac, monkeypatch, tmp_path):
    vols = tmp_path / "Volumes"
    (vols / "DJ USB").mkdir(parents=True)
    (vols / ".hidden").mkdir()
    (vols / "Macintosh HD").symlink_to("/")
    real_scandir = files.os.scandir
    monkeypatch.setattr(files.os, "scandir", lambda p: real_scandir(vols if p == "/Volumes" else p))
    got = [r for r in files.roots() if r.get("mount")]
    assert [Path(r["path"]).name for r in got] == ["DJ USB"]


def test_separator_uses_background_qos(mac, monkeypatch):
    monkeypatch.setattr(stems.shutil, "which", lambda name: "/usr/bin/" + name)
    args = stems._low_priority(["demucs", "x"])
    assert args == ["nice", "-n", "19", "taskpolicy", "-b", "demucs", "x"]
    assert "chrt" not in args and "ionice" not in args
    assert stems._separator_env()["PYTORCH_ENABLE_MPS_FALLBACK"] == "1"


def test_device_override_and_notes(monkeypatch):
    monkeypatch.setenv("NEON_STEMS_DEVICE", "mps")
    assert stems.device() == "mps"
    monkeypatch.delenv("NEON_STEMS_CMD", raising=False)
    monkeypatch.setitem(sys.modules, "demucs", type(sys)("demucs"))
    assert stems.available() == (True, "Demucs on the Apple Silicon GPU")


def test_default_command_passes_the_device(tmp_path):
    args = stems.StemWorker._args(None, "mps", tmp_path, "/m/t.mp3")
    assert "-d" in args and args[args.index("-d") + 1] == "mps"
    assert "/m/t.mp3" in args and str(tmp_path) in args
    custom = stems.StemWorker._args("sep {track} {out}", None, tmp_path, "/m/t.mp3")
    assert custom == ["sep", "/m/t.mp3", str(tmp_path)]


def test_gpu_failure_falls_back_to_cpu(monkeypatch, tmp_path):
    monkeypatch.setattr(stems, "CACHE", tmp_path / "cache")
    monkeypatch.setattr(stems, "_DEVICE", "mps")
    monkeypatch.delenv("NEON_STEMS_CMD", raising=False)
    monkeypatch.delenv("NEON_STEMS_DEVICE", raising=False)
    tried = []

    def fake_spawn(self, args):
        dev = args[args.index("-d") + 1]
        tried.append(dev)
        if dev == "mps":
            return 1, "", "NotImplementedError: op not on MPS"
        work = Path(args[args.index("-o") + 1])
        for s in stems.STEMS:
            (work / "htdemucs" / "t").mkdir(parents=True, exist_ok=True)
            (work / "htdemucs" / "t" / f"{s}.flac").write_bytes(b"f")
        return 0, "", ""

    monkeypatch.setattr(stems.StemWorker, "_spawn", fake_spawn)
    track = tmp_path / "t.mp3"
    track.write_bytes(b"x")
    stems.StemWorker()._run_command(str(track))
    assert tried == ["mps", "cpu"]
    assert stems.stem_files(str(track))
    assert stems.device() == "cpu"  # stays on the CPU for the rest of the session


def test_finds_browser_inside_app_bundles(mac, monkeypatch, tmp_path):
    monkeypatch.delenv("NEON_BROWSER", raising=False)
    exe = tmp_path / "Brave Browser.app" / "Contents" / "MacOS" / "Brave Browser"
    exe.parent.mkdir(parents=True)
    exe.write_text("")
    monkeypatch.setattr(osinfo, "mac_app_dirs", lambda: [tmp_path / "nothing", tmp_path])
    assert osinfo.find_browser() == str(exe)
    monkeypatch.setattr(osinfo, "mac_app_dirs", lambda: [tmp_path / "nothing"])
    assert osinfo.find_browser() is None


def test_window_on_mac_has_no_linux_class(mac, monkeypatch):
    launched = []
    monkeypatch.setattr(osinfo, "find_browser", lambda: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    monkeypatch.setattr(server.subprocess, "Popen", lambda args, **kw: launched.append(args))
    server.open_window("http://127.0.0.1:8800/", kiosk=False)
    args = launched[0]
    assert args[1] == "--app=http://127.0.0.1:8800/"
    assert not any(a.startswith("--class") for a in args)


def test_xr_explains_itself_on_mac(mac):
    with pytest.raises(SystemExit) as e:
        xr.main(["on"])
    assert "macOS" in str(e.value)
