"""Stem separation: vocals, drums, bass and melody for each track, prepared ahead.

Separation runs once per track in a background worker and the four stems are
cached under ~/.cache/neonmixmaker/stems/<id>/ as FLAC, so a track with stems
loads instantly next time. The separator is a command, so the model can be
swapped without touching the player:

    NEON_STEMS_CMD="python -m demucs -n htdemucs -o {out} {track}"

The default runs Demucs (MIT code) from this Python if it is installed, on the
GPU when PyTorch sees one. Its pretrained weights were trained on an
academic-only dataset, so before selling NEON swap in a model with weights
licensed for commercial use. Stems only ever come from files on the DJ's disk.
"""

from __future__ import annotations

import atexit
import hashlib
import os
import shlex
import shutil
import subprocess
import sys
import threading
import time
from collections import deque
from pathlib import Path

from . import osinfo

STEMS = ("vocals", "drums", "bass", "other")  # "other" is shown as MELODY
CACHE = Path(os.environ.get("NEON_STEMS_DIR", Path.home() / ".cache" / "neonmixmaker" / "stems"))
DEFAULT_CMD = f"{shlex.quote(sys.executable)} -m demucs -n htdemucs -o {{out}} {{track}}"


def _low_priority(args: list[str]) -> list[str]:
    """Run the separator at the lowest priority there is: SCHED_IDLE (it only
    gets the CPU when nothing else wants it, so the audio is never starved),
    nice 19, and idle disk priority. Each wrapper only if it's installed.

    macOS has no chrt or ionice; `taskpolicy -b` puts the job in the background
    QoS class instead (low CPU and disk priority, efficiency cores on Apple Silicon)."""
    if osinfo.is_mac():
        if shutil.which("taskpolicy"):
            args = ["taskpolicy", "-b", *args]
        if shutil.which("nice"):
            args = ["nice", "-n", "19", *args]
        return args
    if shutil.which("ionice"):
        args = ["ionice", "-c3", *args]
    if shutil.which("chrt"):
        args = ["chrt", "--idle", "0", *args]
    if shutil.which("nice"):
        args = ["nice", "-n", "19", *args]
    return args


def _separator_env() -> dict:
    """Leave two cores free for the audio and the screen."""
    env = dict(os.environ)
    # On Apple Silicon a few ops Demucs uses aren't on the GPU (MPS) yet; let
    # PyTorch run those on the CPU instead of failing.
    env.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
    n = str(max(1, (os.cpu_count() or 4) - 2))
    for k in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "TORCH_NUM_THREADS"):
        env.setdefault(k, n)
    return env


def stem_id(path: str) -> str:
    p = Path(path)
    try:
        st = p.stat()
        sig = f"{p.resolve()}|{st.st_size}|{int(st.st_mtime)}"
    except OSError:
        sig = str(p)
    return hashlib.sha1(sig.encode()).hexdigest()[:20]


def stem_dir(path: str) -> Path:
    return CACHE / stem_id(path)


def stem_files(path: str) -> dict[str, Path] | None:
    d = stem_dir(path)
    files = {s: d / f"{s}.flac" for s in STEMS}
    return files if all(f.is_file() for f in files.values()) else None


_DEVICE: str | None = None


def device() -> str:
    """Where Demucs runs: an NVIDIA GPU (cuda), Apple Silicon's GPU (mps), or the
    CPU. NEON_STEMS_DEVICE overrides."""
    global _DEVICE
    forced = os.environ.get("NEON_STEMS_DEVICE")
    if forced:
        return forced
    if _DEVICE is None:
        try:
            import torch

            if torch.cuda.is_available():
                _DEVICE = "cuda"
            elif getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
                _DEVICE = "mps"
            else:
                _DEVICE = "cpu"
        except Exception:
            _DEVICE = "cpu"
    return _DEVICE


DEVICE_NOTE = {
    "cuda": "Demucs on the GPU",
    "mps": "Demucs on the Apple Silicon GPU",
    "cpu": "Demucs on the CPU (slow; a GPU makes it several times faster)",
}


def available() -> tuple[bool, str]:
    """Whether a separator can run here, and a note for the DJ."""
    if os.environ.get("NEON_STEMS_CMD"):
        return True, "custom separator"
    try:
        import demucs  # noqa: F401
    except ImportError:
        return False, "Stem separation isn't installed yet (pip install demucs)."
    return True, DEVICE_NOTE.get(device(), f"Demucs on {device()}")


class StemWorker:
    """One job at a time, in the order asked. Status is kept per track path.

    hold() (optional) is asked before each job; while it says True (a
    transition is running) the next job waits, so a mix gets the whole machine.
    """

    EMPTY_ERROR = "separator made no stems"

    def __init__(self, runner=None, hold=None) -> None:
        self.hold = hold
        self._proc: subprocess.Popen | None = None
        self._cancelled = False
        atexit.register(self._kill)
        self._q: deque[str] = deque()
        self._status: dict[str, dict] = {}
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._runner = runner or self._run_command
        self._thread: threading.Thread | None = None

    def _done(self, path: str) -> bool:
        """Whether this track's job is already done (cached). Subclasses override."""
        return stem_files(path) is not None

    def summary(self) -> dict:
        """How many jobs are waiting, and which one is running."""
        with self._lock:
            running = next((p for p, st in self._status.items() if st.get("state") == "running"), None)
            return {"queued": len(self._q), "running": running}

    def status(self, path: str) -> dict:
        if self._done(path):
            return {"state": "done"}
        with self._lock:
            st = self._status.get(path)
            if st and st["state"] == "queued":
                return {"state": "queued", "ahead": list(self._q).index(path) if path in self._q else 0}
            return dict(st) if st else {"state": "none"}

    def request(self, path: str, front: bool = False) -> dict:
        if self._done(path):
            return {"state": "done"}
        with self._lock:
            st = self._status.get(path, {}).get("state")
            if st in ("queued", "running"):
                if front and path in self._q:  # the DJ wants this one now
                    self._q.remove(path)
                    self._q.appendleft(path)
                return dict(self._status[path])
            self._status[path] = {"state": "queued"}
            (self._q.appendleft if front else self._q.append)(path)
        self._ensure_thread()
        self._wake.set()
        return {"state": "queued"}

    def cancel_all(self) -> int:
        """Empties the queue and stops the job that's running."""
        with self._lock:
            n = len(self._q)
            for p in self._q:
                self._status.pop(p, None)
            self._q.clear()
            running = [p for p, st in self._status.items() if st.get("state") == "running"]
            for p in running:
                self._status.pop(p, None)
        if self._kill():
            n += 1
        return n

    def _kill(self) -> bool:
        proc = self._proc
        if proc is None or proc.poll() is not None:
            return False
        self._cancelled = True
        proc.terminate()
        try:
            proc.wait(5)
        except subprocess.TimeoutExpired:
            proc.kill()
        return True

    def _ensure_thread(self) -> None:
        if self._thread is None or not self._thread.is_alive():
            self._thread = threading.Thread(target=self._loop, daemon=True)
            self._thread.start()

    def _loop(self) -> None:
        while True:
            with self._lock:
                path = self._q.popleft() if self._q else None
                if path:
                    self._status[path] = {"state": "running", "started": time.time()}
            if path is None:
                self._wake.clear()
                self._wake.wait(30)
                continue
            waited = 0
            while self.hold and waited < 120 and self._hold():
                time.sleep(1)  # a transition is running: wait (at most two minutes)
                waited += 1
            self._cancelled = False
            try:
                self._runner(path)
                ok = self._done(path)
                with self._lock:
                    if self._cancelled:
                        self._status.pop(path, None)
                    else:
                        self._status[path] = {"state": "done"} if ok else {"state": "error", "error": self.EMPTY_ERROR}
            except Exception as exc:  # one bad file mustn't stop the queue
                with self._lock:
                    if self._cancelled:
                        self._status.pop(path, None)
                    else:
                        self._status[path] = {"state": "error", "error": str(exc)[:300]}

    def _hold(self) -> bool:
        try:
            return bool(self.hold())
        except Exception:
            return False

    @staticmethod
    def _args(custom: str | None, dev: str | None, work: Path, path: str) -> list[str]:
        cmd = custom or DEFAULT_CMD + (f" -d {dev}" if dev else "")
        return [a.replace("{out}", str(work)).replace("{track}", path) for a in shlex.split(cmd)]

    def _spawn(self, args: list[str]) -> tuple[int, str, str]:
        proc = self._proc = subprocess.Popen(_low_priority(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                             text=True, env=_separator_env())
        try:
            out, err = proc.communicate(timeout=1800)
        except subprocess.TimeoutExpired:
            proc.kill()
            out, err = proc.communicate()
            err = "separator took over 30 minutes"
        finally:
            self._proc = None
        return proc.returncode, out, err

    def _run_command(self, path: str) -> None:
        """Runs the separator into a temp folder, then moves the four stems into the cache."""
        final = stem_dir(path)
        work = final.with_name(final.name + ".work")
        shutil.rmtree(work, ignore_errors=True)
        work.mkdir(parents=True, exist_ok=True)
        custom = os.environ.get("NEON_STEMS_CMD")
        dev = None if custom else device()
        rc, out, err = self._spawn(self._args(custom, dev, work, path))
        if rc != 0 and dev == "mps" and not self._cancelled:
            # Apple's GPU backend still misses the odd op on some PyTorch
            # versions. Run this track on the CPU, and stay there this session.
            global _DEVICE
            _DEVICE = "cpu"
            shutil.rmtree(work, ignore_errors=True)
            work.mkdir(parents=True, exist_ok=True)
            rc, out, err = self._spawn(self._args(None, "cpu", work, path))
        if rc != 0:
            shutil.rmtree(work, ignore_errors=True)
            if self._cancelled:
                raise RuntimeError("cancelled")
            raise RuntimeError(((err or out or "separator failed").strip().splitlines() or ["separator failed"])[-1])
        found = {}
        for s in STEMS:
            hits = sorted(work.rglob(f"{s}.flac")) or sorted(work.rglob(f"{s}.wav"))
            if not hits:
                shutil.rmtree(work, ignore_errors=True)
                raise RuntimeError(f"separator made no {s} stem")
            found[s] = hits[0]
        final.mkdir(parents=True, exist_ok=True)
        for s, f in found.items():
            if f.suffix == ".flac":
                shutil.move(str(f), final / f"{s}.flac")
            else:  # convert a WAV to FLAC if ffmpeg is around, else keep it under the expected name
                ff = shutil.which("ffmpeg")
                if ff:
                    subprocess.run([ff, "-loglevel", "error", "-y", "-i", str(f), str(final / f"{s}.flac")], check=True)
                else:
                    shutil.move(str(f), final / f"{s}.flac")
        shutil.rmtree(work, ignore_errors=True)
