"""Optional AI song-structure analysis, for better section labels.

NEON works out every track's structure itself as the track loads
(static/structure.js: downbeats, phrases, sections, key changes, loudness).
That reads energy, bass and harmony, so it is strong on dance music's
intros, buildups, drops and breakdowns, and weaker on telling a verse from
a chorus in a song. A trained model does that better, so if one is installed
it runs here in the background, once per track, and the page folds its
sections and downbeats in (structure.js merge()).

The analyser is a command, like the stem separator, so the model can be
swapped without touching the player:

    NEON_STRUCTURE_CMD="allin1 -o {out} {track}"

It must leave a JSON file in {out} with "segments": [{start, end, label}]
(seconds) and optionally "downbeats": [seconds]. The default is All-In-One
(github.com/mir-aidj/all-in-one, MIT licence; labels intro, verse, chorus,
bridge, inst, solo, break, outro) when its `allin1` command is installed.
Results are cached in ~/.cache/neonmixmaker/structure/<id>.json.

Licences: check a model's weights before shipping it in a product we sell,
not only its code. All-In-One's code is MIT; it was trained on the Harmonix
Set, and uses Demucs (MIT code) internally to split the track first.
"""

from __future__ import annotations

import json
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

from .stems import StemWorker, _low_priority, _separator_env, stem_id

CACHE = Path(os.environ.get("NEON_STRUCTURE_DIR", Path.home() / ".cache" / "neonmixmaker" / "structure"))


def _allin1_installed() -> bool:
    import importlib.util

    try:
        return importlib.util.find_spec("allin1") is not None
    except (ImportError, ValueError):
        return False


def default_cmd() -> str | None:
    # allin1 through NEON's runner (allin1_runner.py): it works without NATTEN
    # and reuses stems NEON already separated
    if not _allin1_installed():
        return None
    return (f"{shlex.quote(sys.executable)} -m neonmix.gui.allin1_runner "
            f"-o {{out}} --demix-dir {{out}}/demix --spec-dir {{out}}/spec {{track}}")


def available() -> tuple[bool, str]:
    if os.environ.get("NEON_STRUCTURE_CMD"):
        return True, "custom structure analyser"
    if default_cmd():
        return True, "All-In-One structure analysis"
    return False, ("the AI structure analyser isn't installed (install NEON with its ai extra: "
                   "pip install -e '.[ai]'); NEON's own analysis is used")


def result_file(path: str) -> Path:
    return CACHE / f"{stem_id(path)}.json"


def cached(path: str) -> dict | None:
    f = result_file(path)
    try:
        return json.loads(f.read_text()) if f.is_file() else None
    except (OSError, ValueError):
        return None


def clean(raw: dict) -> dict:
    """Keep only what the page uses, as plain numbers and short strings."""
    segs = []
    for s in raw.get("segments") or []:
        try:
            start, end, label = float(s["start"]), float(s["end"]), str(s["label"])[:24]
        except (KeyError, TypeError, ValueError):
            continue
        if end > start >= 0:
            segs.append({"start": round(start, 3), "end": round(end, 3), "label": label})
    downs = []
    for t in raw.get("downbeats") or []:
        try:
            downs.append(round(float(t), 3))
        except (TypeError, ValueError):
            continue
    out = {"segments": segs, "downbeats": downs[:4000]}
    if isinstance(raw.get("bpm"), (int, float)):
        out["bpm"] = float(raw["bpm"])
    return out


class StructureWorker(StemWorker):
    """One analysis at a time, in the background, waiting while a mix runs."""

    EMPTY_ERROR = "the structure analyser left no result"

    def _done(self, path: str) -> bool:
        return result_file(path).is_file()

    def _run_command(self, path: str) -> None:
        cmd = os.environ.get("NEON_STRUCTURE_CMD") or default_cmd()
        if not cmd:
            raise RuntimeError("no structure analyser installed")
        work = CACHE / f"{stem_id(path)}.work"
        shutil.rmtree(work, ignore_errors=True)
        work.mkdir(parents=True, exist_ok=True)
        args = [a.replace("{out}", str(work)).replace("{track}", path) for a in shlex.split(cmd)]
        proc = self._proc = subprocess.Popen(_low_priority(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                             text=True, env=_separator_env())
        try:
            out, err = proc.communicate(timeout=1800)
        except subprocess.TimeoutExpired:
            proc.kill()
            out, err = proc.communicate()
            err = "structure analysis took over 30 minutes"
        finally:
            self._proc = None
        try:
            if proc.returncode != 0:
                if self._cancelled:
                    raise RuntimeError("cancelled")
                raise RuntimeError(((err or out or "analyser failed").strip().splitlines() or ["analyser failed"])[-1])
            for f in sorted(work.rglob("*.json")):
                try:
                    raw = json.loads(f.read_text())
                except (OSError, ValueError):
                    continue
                if isinstance(raw, dict) and raw.get("segments"):
                    result_file(path).write_text(json.dumps(clean(raw)))
                    return
            raise RuntimeError("the structure analyser left no result")
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def info(self, path: str) -> dict:
        st = self.status(path)
        if st.get("state") == "done":
            st["result"] = cached(path)
        return st
