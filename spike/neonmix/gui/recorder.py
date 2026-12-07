"""Mix recording: the page streams 16-bit stereo PCM here and it is written
straight to a WAV file, so an hour-long set never sits in memory.

The WAV header's length is brought up to date every few seconds, so if NEON
crashes or the page reloads mid-set, the file still opens with everything up
to the last few seconds. Any file left unfinished is repaired at the next start.
"""

from __future__ import annotations

import os
import struct
import threading
import time
import uuid
from pathlib import Path

MAX_CHUNK = 8 * 1024 * 1024
HEADER_EVERY_S = 3


def record_dir() -> Path:
    d = Path(os.environ.get("NEON_RECORD_DIR") or Path.home() / "Music" / "NEON Recordings")
    d.mkdir(parents=True, exist_ok=True)
    return d


def _header(rate: int, data_bytes: int) -> bytes:
    ch, bits = 2, 16
    return (b"RIFF" + struct.pack("<I", 36 + data_bytes) + b"WAVE"
            + b"fmt " + struct.pack("<IHHIIHH", 16, 1, ch, rate, rate * ch * bits // 8, ch * bits // 8, bits)
            + b"data" + struct.pack("<I", data_bytes))


def repair(path: Path) -> bool:
    """Fixes the length in the header of a WAV this recorder left unfinished."""
    try:
        with open(path, "r+b") as f:
            head = f.read(44)
            if len(head) < 44 or head[:4] != b"RIFF" or head[36:40] != b"data":
                return False
            rate = struct.unpack("<I", head[24:28])[0]
            have = struct.unpack("<I", head[40:44])[0]
            size = os.path.getsize(path) - 44
            size -= size % 4
            size = min(size, 0xFFFFFFFF - 36)
            if have == size or not 8000 <= rate <= 192000:
                return False
            f.seek(0)
            f.write(_header(rate, size))
        return True
    except OSError:
        return False


class Recorder:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._open: dict[str, dict] = {}
        self._repaired = False

    def _repair_old(self) -> None:
        if self._repaired:
            return
        self._repaired = True
        try:
            for p in record_dir().glob("NEON mix *.wav"):
                repair(p)
        except OSError:
            pass

    def start(self, rate: int) -> dict:
        if not 8000 <= rate <= 192000:
            raise ValueError("bad sample rate")
        self._repair_old()
        path = record_dir() / time.strftime("NEON mix %Y-%m-%d %H-%M-%S.wav")
        f = open(path, "wb")
        f.write(_header(rate, 0))
        rid = uuid.uuid4().hex
        with self._lock:
            self._open[rid] = {"f": f, "rate": rate, "bytes": 0, "path": path, "header_at": time.time()}
        return {"id": rid, "path": str(path)}

    def chunk(self, rid: str, data: bytes) -> None:
        if len(data) % 4:
            raise ValueError("chunk is not whole stereo frames")
        with self._lock:
            r = self._open.get(rid)
            if not r:
                raise ValueError("no such recording")
            f = r["f"]
            f.write(data)
            r["bytes"] += len(data)
            if time.time() - r["header_at"] >= HEADER_EVERY_S:
                # keep the length current so a crash doesn't leave an "empty" file
                r["header_at"] = time.time()
                f.seek(0)
                f.write(_header(r["rate"], min(r["bytes"], 0xFFFFFFFF - 36)))
                f.seek(0, os.SEEK_END)
                f.flush()

    def stop(self, rid: str) -> dict:
        with self._lock:
            r = self._open.pop(rid, None)
        if not r:
            raise ValueError("no such recording")
        f = r["f"]
        size = min(r["bytes"], 0xFFFFFFFF - 36)
        f.seek(0)
        f.write(_header(r["rate"], size))
        f.close()
        return {"path": str(r["path"]), "seconds": round(r["bytes"] / 4 / r["rate"], 1)}
