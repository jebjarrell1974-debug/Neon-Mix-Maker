"""Music on disk: the directory tree, libraries, track lists and per-track data.

Used by the built-in player. Libraries are just directories the DJ added; they
live in ~/.config/neonmixmaker/libraries.json. Per-track data the player works
out or the DJ sets (BPM, beat offset, hot cues) lives in tracks.json next to it.
Tags are read by a small built-in reader (ID3v2 in MP3/AIFF/WAV, Vorbis comments
in FLAC/Ogg/Opus) so there is no GPL tag library; otherwise the title comes from
the file name ("Artist - Title.mp3").
"""

from __future__ import annotations

import atexit
import json
import os
import threading
import time
from pathlib import Path

from . import osinfo

AUDIO_EXT = {".mp3", ".flac", ".wav", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".aif", ".aiff", ".webm"}
MAX_SCAN = 5000
CONFIG_DIR = Path(os.environ.get("NEON_CONFIG_DIR", Path.home() / ".config" / "neonmixmaker"))

_lock = threading.Lock()


def stem_files(path: str):
    from .stems import stem_files as sf  # late import keeps files.py usable on its own

    return sf(path)


def _stem_ids_present() -> set[str]:
    """Names of the stem cache folders, listed once per scan, so a big folder
    doesn't cost a stem-cache lookup for every track without stems."""
    from .stems import CACHE

    try:
        return {n for n in os.listdir(CACHE) if not n.endswith(".work")}
    except OSError:
        return set()


_tag_cache: dict[tuple[str, float], dict] = {}
_tag_disk: dict[str, list] | None = None  # path -> [mtime, info], kept across restarts
_tag_dirty = False


def is_audio(p: Path) -> bool:
    return p.suffix.lower() in AUDIO_EXT


def _json_load(name: str, default):
    try:
        return json.loads((CONFIG_DIR / name).read_text())
    except (OSError, ValueError):
        return default


def _json_save(name: str, data, indent: int | None = 1, directory: Path | None = None) -> None:
    d = directory or CONFIG_DIR
    d.mkdir(parents=True, exist_ok=True)
    tmp = d / (name + ".tmp")
    with open(tmp, "w") as f:
        f.write(json.dumps(data, indent=indent))
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(d / name)


# ------------------------------------------------------------------- roots
def roots() -> list[dict]:
    """Places to start browsing: home, ~/Music, /, and mounted drives."""
    home = Path.home()
    out = [{"name": "~ (home)", "path": str(home)}]
    if (home / "Music").is_dir():
        out.append({"name": "~/Music", "path": str(home / "Music")})
    out.append({"name": "/ (root)", "path": "/"})
    seen = set()
    if osinfo.is_mac():
        # External drives, SD cards and network shares mount under /Volumes. The
        # startup disk is there too, as a link back to /, so skip links.
        try:
            vols = sorted(os.scandir("/Volumes"), key=lambda e: e.name.lower())
        except OSError:
            vols = []
        for e in vols:
            if not e.name.startswith(".") and not e.is_symlink() and e.is_dir():
                out.append({"name": e.path, "path": e.path, "mount": True})
        return out
    try:
        mounts = Path("/proc/mounts").read_text().splitlines()
    except OSError:
        mounts = []
    for line in mounts:
        parts = line.split()
        if len(parts) < 2:
            continue
        mp = parts[1].replace("\\040", " ")
        if mp.startswith(("/run/media/", "/media/", "/mnt/")) and mp not in seen:
            seen.add(mp)
            out.append({"name": mp, "path": mp, "mount": True})
    return out


def list_dir(path: str) -> dict:
    p = Path(path).expanduser()
    if not p.is_dir():
        raise FileNotFoundError(f"not a directory: {path}")
    dirs, files = [], []
    try:
        entries = sorted(os.scandir(p), key=lambda e: e.name.lower())
    except PermissionError:
        raise PermissionError(f"no permission to read {p}")
    for e in entries:
        if e.name.startswith("."):
            continue
        try:
            if e.is_dir():
                dirs.append(e.name)
            elif e.is_file() and is_audio(Path(e.name)):
                files.append(e.name)
        except OSError:
            continue
    return {"path": str(p), "parent": str(p.parent) if p != p.parent else None, "dirs": dirs, "audio_files": len(files)}


# --------------------------------------------------------------- libraries
def libraries() -> list[str]:
    libs = _json_load("libraries.json", None)
    if libs is None:
        music = Path.home() / "Music"
        libs = [str(music)] if music.is_dir() else []
    return libs


def add_library(path: str) -> list[str]:
    p = str(Path(path).expanduser().resolve())
    if not Path(p).is_dir():
        raise FileNotFoundError(f"not a directory: {path}")
    with _lock:
        libs = libraries()
        if p not in libs:
            libs.append(p)
            _json_save("libraries.json", libs)
    return libs


def remove_library(path: str) -> list[str]:
    with _lock:
        libs = [l for l in libraries() if l != path]
        _json_save("libraries.json", libs)
    return libs


# --------------------------------------------------------------- bookmarks
# A bookmark is a place in the library to come back to: a directory (or a
# library, searched recursively), an optional search, and the track you were
# on. "last" keeps where you were in each directory, so reopening it scrolls
# back to that track.
MAX_BOOKMARKS = 50


def bookmarks() -> dict:
    b = _json_load("bookmarks.json", None)
    if not isinstance(b, dict):
        b = {}
    return {"saved": list(b.get("saved") or []), "last": dict(b.get("last") or {})}


def _clean_mark(m: dict) -> dict:
    d = str(m.get("dir") or "")
    if not d.startswith("/"):
        raise ValueError("a bookmark needs a directory")
    out = {"dir": d, "recursive": bool(m.get("recursive")), "q": str(m.get("q") or "")[:200]}
    if m.get("path"):
        out["path"] = str(m["path"])
    out["name"] = str(m.get("name") or Path(d).name or d)[:80]
    return out


def save_bookmark(mark: dict) -> dict:
    with _lock:
        b = bookmarks()
        m = _clean_mark(mark)
        b["saved"] = [x for x in b["saved"] if x.get("name") != m["name"]][: MAX_BOOKMARKS - 1] + [m]
        _json_save("bookmarks.json", b)
    return b


def remove_bookmark(name: str) -> dict:
    with _lock:
        b = bookmarks()
        b["saved"] = [x for x in b["saved"] if x.get("name") != name]
        _json_save("bookmarks.json", b)
    return b


def remember_position(directory: str, path: str) -> dict:
    """Where you were in a directory (the selected track), to come back to."""
    with _lock:
        b = bookmarks()
        last = b["last"]
        last.pop(directory, None)
        last[directory] = path
        while len(last) > 200:
            last.pop(next(iter(last)))
        _json_save("bookmarks.json", b)
    return b


# ------------------------------------------------------------------ tracks
def _tags(p: Path) -> dict:
    try:
        st = p.stat()
    except OSError:
        return {}
    key = (str(p), st.st_mtime)
    if key in _tag_cache:
        return _tag_cache[key]
    disk = _load_tag_disk().get(str(p))
    if disk and disk[0] == st.st_mtime:
        _tag_cache[key] = disk[1]
        return disk[1]
    info = {"artist": "", "title": "", "genre": "", "bpm": 0.0, "key": "", "length_s": 0.0}
    try:
        tags = read_tags(p)
    except Exception:
        tags = {}
    info.update(artist=tags.get("artist", ""), title=tags.get("title", ""), genre=tags.get("genre", ""),
                key=tags.get("key", ""))
    try:
        info["bpm"] = float(tags.get("bpm") or 0)
    except ValueError:
        pass
    if not info["title"]:
        stem = p.stem
        if " - " in stem:
            a, t = stem.split(" - ", 1)
            info["artist"] = info["artist"] or a.strip()
            info["title"] = t.strip()
        else:
            info["title"] = stem
    if len(_tag_cache) > 100_000:
        _tag_cache.clear()
    _tag_cache[key] = info
    global _tag_dirty
    _load_tag_disk()[str(p)] = [st.st_mtime, info]
    _tag_dirty = True
    return info


def _load_tag_disk() -> dict:
    global _tag_disk
    if _tag_disk is None:
        _tag_disk = _json_load("tagcache.json", {})
        if not isinstance(_tag_disk, dict):
            _tag_disk = {}
    return _tag_disk


def _save_tag_disk() -> None:
    global _tag_dirty
    if _tag_dirty and _tag_disk is not None:
        _tag_dirty = False
        try:
            _json_save("tagcache.json", _tag_disk, indent=None)
        except OSError:
            pass


# ------------------------------------------------------------- tag reader
_ID3_FRAMES = {"TIT2": "title", "TPE1": "artist", "TCON": "genre", "TBPM": "bpm", "TKEY": "key",
               "TT2": "title", "TP1": "artist", "TCO": "genre", "TBP": "bpm", "TKE": "key"}
_VORBIS = {"TITLE": "title", "ARTIST": "artist", "GENRE": "genre", "BPM": "bpm", "INITIALKEY": "key", "KEY": "key"}


def _syncsafe(b: bytes) -> int:
    return (b[0] << 21) | (b[1] << 14) | (b[2] << 7) | b[3]


def _id3_text(data: bytes) -> str:
    if not data:
        return ""
    enc, raw = data[0], data[1:]
    codec = {0: "latin-1", 1: "utf-16", 2: "utf-16-be", 3: "utf-8"}.get(enc, "latin-1")
    return raw.decode(codec, "replace").split("\x00")[0].strip()


def _parse_id3(buf: bytes) -> dict:
    """ID3v2.2/2.3/2.4 text frames from a buffer starting with 'ID3'."""
    out: dict[str, str] = {}
    ver, flags, size = buf[3], buf[5], _syncsafe(buf[6:10])
    body = buf[10:10 + size]
    pos = 0
    if flags & 0x40 and ver >= 3:  # extended header
        ext = _syncsafe(body[0:4]) if ver == 4 else int.from_bytes(body[0:4], "big") + 4
        pos = ext
    hdr = 6 if ver == 2 else 10
    while pos + hdr <= len(body):
        fid = body[pos:pos + (3 if ver == 2 else 4)].decode("latin-1", "replace")
        if not fid.strip("\x00") or not fid.isalnum():
            break
        if ver == 2:
            fsize = int.from_bytes(body[pos + 3:pos + 6], "big")
        elif ver == 4:
            fsize = _syncsafe(body[pos + 4:pos + 8])
        else:
            fsize = int.from_bytes(body[pos + 4:pos + 8], "big")
        data = body[pos + hdr:pos + hdr + fsize]
        if fid in _ID3_FRAMES and _ID3_FRAMES[fid] not in out:
            text = _id3_text(data)
            if fid in ("TCON", "TCO") and text.startswith("(") and ")" in text:
                text = text.split(")", 1)[1] or text
            out[_ID3_FRAMES[fid]] = text
        pos += hdr + fsize
    return out


def _parse_vorbis(block: bytes) -> dict:
    out: dict[str, str] = {}
    vlen = int.from_bytes(block[0:4], "little")
    pos = 4 + vlen
    n = int.from_bytes(block[pos:pos + 4], "little")
    pos += 4
    for _ in range(min(n, 500)):
        ln = int.from_bytes(block[pos:pos + 4], "little")
        pos += 4
        item = block[pos:pos + ln].decode("utf-8", "replace")
        pos += ln
        k, _, v = item.partition("=")
        name = _VORBIS.get(k.upper())
        if name and name not in out:
            out[name] = v.strip()
    return out


def read_tags(p: Path) -> dict:
    """Reads only as much of the file as the tags need (16 KB to start with),
    so scanning a big library doesn't read gigabytes."""
    with open(p, "rb") as f:
        head = f.read(16 * 1024)
        if head[:3] == b"ID3" and len(head) >= 10:
            need = 10 + _syncsafe(head[6:10])
            if need > len(head):
                head += f.read(min(need, 8 * 1024 * 1024) - len(head))
            return _parse_id3(head)
        if head[:4] == b"fLaC":
            pos = 4
            for _ in range(64):  # metadata blocks, skipping big ones (pictures) without reading them
                f.seek(pos)
                bh = f.read(4)
                if len(bh) < 4:
                    break
                last, btype = bh[0] & 0x80, bh[0] & 0x7F
                blen = int.from_bytes(bh[1:4], "big")
                if btype == 4:
                    return _parse_vorbis(f.read(min(blen, 1024 * 1024)))
                pos += 4 + blen
                if last:
                    break
            return {}
        if head[:4] == b"OggS":
            if len(head) < 64 * 1024:
                head += f.read(64 * 1024 - len(head))
            for marker in (b"\x03vorbis", b"OpusTags"):
                i = head.find(marker)
                if i >= 0:
                    return _parse_vorbis(head[i + len(marker):])
            return {}
        if head[:4] in (b"RIFF", b"FORM"):  # WAV / AIFF with an embedded ID3 chunk
            head += f.read(256 * 1024 - len(head))
            for tag in (b"id3 ", b"ID3 "):
                i = head.find(tag)
                if i >= 0 and head[i + 8:i + 11] == b"ID3":
                    return _parse_id3(head[i + 8:])
    return {}


def tracks(directory: str, recursive: bool = False, query: str = "") -> dict:
    root = Path(directory).expanduser()
    if not root.is_dir():
        raise FileNotFoundError(f"not a directory: {directory}")
    found: list[Path] = []
    truncated = False
    if recursive:
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
            for name in sorted(filenames):
                if is_audio(Path(name)):
                    found.append(Path(dirpath) / name)
                    if len(found) >= MAX_SCAN:
                        truncated = True
                        break
            if truncated:
                break
    else:
        found = sorted((root / n for n in os.listdir(root) if is_audio(Path(n))), key=lambda x: x.name.lower())
    with _lock:
        data = dict(_track_db())
    words = query.lower().split()
    rows = []
    have_stems = _stem_ids_present()
    from .stems import stem_id
    for p in found:
        t = _tags(p)
        extra = data.get(str(p), {})
        row = {
            "path": str(p),
            "artist": t.get("artist", ""),
            "title": t.get("title", p.stem),
            "genre": t.get("genre", ""),
            "bpm": round(extra.get("bpm") or t.get("bpm") or 0, 1),
            "key": extra.get("key") or t.get("key", ""),
            "length_s": extra.get("length_s") or t.get("length_s", 0),
            "stems": bool(have_stems) and stem_id(str(p)) in have_stems and stem_files(str(p)) is not None,
            **_library_fields(extra),
        }
        hay = f"{row['artist']} {row['title']} {row['genre']} {p.name}".lower()
        if all(w in hay for w in words):
            rows.append(row)
    _save_tag_disk()
    return {"dir": str(root), "rows": rows, "truncated": truncated}


def _library_fields(extra: dict) -> dict:
    """The analysed extras a library row shows (empty until the track is analysed)."""
    out = {"analysed": int(extra.get("an_v") or 0)}
    for k in ("lufs", "energy", "sections", "key_changes", "wave"):
        if extra.get(k) is not None:
            out[k] = extra[k]
    return out


_scan_cache: dict[str, tuple[float, list[dict]]] = {}


def unanalysed(version: int = 1, limit: int = 50) -> list[str]:
    """Tracks in the libraries whose library analysis is missing or older than `version`."""
    out: list[str] = []
    with _lock:
        db = dict(_track_db())
    for lib in libraries():
        root = Path(lib)
        if not root.is_dir():
            continue
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
            for name in sorted(filenames):
                if not is_audio(Path(name)):
                    continue
                pth = str(Path(dirpath) / name)
                if int(db.get(pth, {}).get("an_v") or 0) < version:
                    out.append(pth)
                    if len(out) >= limit:
                        return out
    return out
SCAN_TTL_S = 60


def search(query: str = "", bpm_min=None, bpm_max=None, key=None, limit: int = 15,
           energy_min=None, energy_max=None) -> list[dict]:
    """Search every library for the AI: words in artist/title/genre, optional BPM range and key.
    A library's scan is reused for a minute, so a run of AI searches doesn't rescan the disk."""
    out = []
    words = query.lower().split()
    for lib in libraries():
        hit = _scan_cache.get(lib)
        if hit and time.time() - hit[0] < SCAN_TTL_S:
            rows = hit[1]
        else:
            try:
                rows = tracks(lib, recursive=True)["rows"]
            except OSError:
                continue
            _scan_cache[lib] = (time.time(), rows)
        with _lock:
            db = dict(_track_db())
        for r in rows:
            r = dict(r)
            extra = db.get(r["path"], {})  # BPM/key analysed since the scan
            if extra.get("bpm"):
                r["bpm"] = round(extra["bpm"], 1)
            if extra.get("key"):
                r["key"] = extra["key"]
            r.update(_library_fields(extra))
            hay = f"{r['artist']} {r['title']} {r['genre']} {Path(r['path']).name}".lower()
            if not all(w in hay for w in words):
                continue
            if bpm_min and r["bpm"] and r["bpm"] < bpm_min:
                continue
            if bpm_max and r["bpm"] and r["bpm"] > bpm_max:
                continue
            if key and r["key"] and r["key"] != key:
                continue
            if energy_min and r.get("energy") and r["energy"] < energy_min:
                continue
            if energy_max and r.get("energy") and r["energy"] > energy_max:
                continue
            out.append(r)
            if len(out) >= limit:
                return out
    return out


def is_served_audio(path: str) -> bool:
    p = Path(path)
    return p.is_absolute() and is_audio(p) and p.is_file()


# -------------------------------------------------------------- track data
# tracks.json lives in memory; changes are written shortly after the last one,
# so a run of grid nudges or cue edits is one write, not one each.
_db: dict | None = None
_db_dir: Path | None = None
_db_timer: threading.Timer | None = None
WRITE_DELAY_S = 0.5


def _track_db() -> dict:
    """The track data (call with _lock held)."""
    global _db, _db_dir, _db_timer
    if _db is not None and _db_dir != CONFIG_DIR and _db_timer is not None:
        _db_timer.cancel()  # the config folder moved: write out what's pending for the old one first
        _db_timer = None
        _json_save_to(_db_dir, "tracks.json", _db)
    if _db is None or _db_dir != CONFIG_DIR:
        _db = _json_load("tracks.json", {})
        _db_dir = CONFIG_DIR
    return _db


def flush() -> None:
    """Writes pending track data now (also runs at exit)."""
    global _db_timer
    with _lock:
        if _db_timer is not None:
            _db_timer.cancel()
            _db_timer = None
            if _db is not None and _db_dir is not None:
                _json_save_to(_db_dir, "tracks.json", _db)


def _json_save_to(directory: Path, name: str, data) -> None:
    # the directory is passed down, not swapped into CONFIG_DIR: another thread
    # (a bookmark or library save) may be writing to CONFIG_DIR at the same time
    _json_save(name, data, directory=directory)


atexit.register(flush)


# what the decks and the library save per track (anything else is dropped)
TRACK_FIELDS = {
    "bpm", "offset", "key", "length_s", "cues", "cue",
    "grid_v",  # 2: offset is the first downbeat (song structure)
    "auto_cues",  # 1: section cues were placed once; never again
    "an_v", "an_err", "lufs", "energy", "sections", "key_changes", "wave",  # library analysis (analysis.js libraryRecord)
}


def track_data(path: str) -> dict:
    with _lock:
        return dict(_track_db().get(path, {}))


def save_track_data(path: str, update: dict) -> dict:
    global _db_timer
    allowed = TRACK_FIELDS
    with _lock:
        data = _track_db()
        cur = data.get(path, {})
        cur.update({k: v for k, v in update.items() if k in allowed})
        data[path] = cur
        if _db_timer is not None:
            _db_timer.cancel()
        _db_timer = threading.Timer(WRITE_DELAY_S, flush)
        _db_timer.daemon = True
        _db_timer.start()
        return dict(cur)
