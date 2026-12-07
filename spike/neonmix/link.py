"""The link between the AI and the audio engine running in the DJ screen.

The engine (engine.js) lives in the page. The page posts its deck state here
about ten times a second, and the AI's moves are queued here for the page to
pick up over Server-Sent Events. Everything uses the engine's own logical
control names and scales, for example deck 1 "eq_low" in -1..1 (0 is flat),
"filter" in -1..1 (negative is low-pass), "volume" 0..1, and the global
"crossfader" in -1..1.

Fades run in the page against the audio clock, so once a move starts a slow
server can't push it off the beat. A fade of a control the DJ touches is
cancelled on the spot: the DJ's hands always win.
"""

from __future__ import annotations

import threading

DECKS = (1, 2)
MAX_QUEUE = 500

# Controls the AI may set, with the range the engine accepts.
SETTABLE: dict[str, tuple[float, float]] = {
    "play": (0, 1), "sync": (0, 1), "quantize": (0, 1), "keylock": (0, 1), "slip": (0, 1), "pfl": (0, 1),
    "volume": (0, 1), "gain": (-1, 1), "eq_low": (-1, 1), "eq_mid": (-1, 1), "eq_high": (-1, 1),
    "kill_low": (0, 1), "kill_mid": (0, 1), "kill_high": (0, 1), "filter": (-1, 1), "filter_on": (0, 1),
    "rate": (-1, 1), "position": (0, 1), "fx1": (0, 1), "fx2": (0, 1),
    "loop_size": (1 / 32, 128), "jump_size": (0.25, 128), "roll_size": (1 / 32, 4),
    "stem_vocals": (0, 1), "stem_drums": (0, 1), "stem_bass": (0, 1), "stem_melody": (0, 1),
    "key_match": (0, 1), "key_shift": (-6, 6), "phrase_sync": (0, 1),
}
GLOBAL_SETTABLE: dict[str, tuple[float, float]] = {
    "crossfader": (-1, 1), "master_gain": (-1, 1),
    "fx1_mix": (0, 1), "fx1_meta": (0, 1), "fx2_mix": (0, 1), "fx2_meta": (0, 1),
    # 0 echo, 1 reverb, 2 flanger, 3 phaser, 4 gate, 5 crush
    "fx1_type": (0, 5), "fx2_type": (0, 5),
}
# One-shot buttons (pressed, not set).
BUTTONS = {
    "cue", "loop_auto", "reloop", "loop_in", "loop_out", "loop_halve", "loop_double",
    "jump_back", "jump_fwd", "eject", *(f"hotcue_{i}" for i in range(1, 9)),
    *(f"hotcue_{i}_clear" for i in range(1, 9)),
    "brake", "spinback", "echo_out", "grid_double", "grid_half",
    # song structure: jump to (or loop) section N on the next phrase, step through
    # sections, loop the current section or phrase, clear queued re-edits
    *(f"section_{i}" for i in range(1, 33)), *(f"section_loop_{i}" for i in range(1, 33)),
    "section_next", "section_prev", "loop_section", "loop_phrase", "edit_clear",
}


AUTOMIX_OPS = {"on", "settings", "next", "queue", "clear_queue", "mix_now"}


class LinkError(ValueError):
    """A command the engine doesn't have, or a bad deck number."""


def _check(deck: int | None, name: str) -> tuple[float, float]:
    if deck is None:
        if name not in GLOBAL_SETTABLE:
            raise LinkError(f"no global control {name!r}")
        return GLOBAL_SETTABLE[name]
    if deck not in DECKS:
        raise LinkError(f"deck must be 1 or 2, got {deck}")
    if name not in SETTABLE:
        raise LinkError(f"no deck control {name!r}")
    return SETTABLE[name]


class PageLink:
    def __init__(self) -> None:
        # (deck or None, name) -> value, as the page last reported it
        self.state: dict[tuple[int | None, str], float] = {}
        self.tracks: dict[int, dict | None] = {1: None, 2: None}
        self.selected: str | None = None  # path of the track selected in the music browser
        self.automix: dict = {}  # auto mix status, as the page last reported it
        self._cmds: list[dict] = []
        self._lock = threading.Lock()

    # ------------------------------------------------------------- reading
    def get(self, deck: int | None, name: str, default: float = 0.0) -> float:
        return self.state.get((deck, name), default)

    def update_from_page(self, snap: dict) -> None:
        for deck_s, values in (snap.get("decks") or {}).items():
            try:
                deck = int(deck_s)
            except (TypeError, ValueError):
                continue
            if deck not in DECKS or not isinstance(values, dict):
                continue
            for k, v in values.items():
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    self.state[(deck, str(k))] = float(v)
        for k, v in (snap.get("global") or {}).items():
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                self.state[(None, str(k))] = float(v)
        for deck_s, t in (snap.get("tracks") or {}).items():
            try:
                deck = int(deck_s)
            except (TypeError, ValueError):
                continue
            if deck in DECKS:
                self.tracks[deck] = t if isinstance(t, dict) else None
        am = snap.get("automix")
        if isinstance(am, dict):
            self.automix = am
        sel = snap.get("selected")
        self.selected = sel if isinstance(sel, str) else None

    # ------------------------------------------------------------- writing
    def _queue(self, cmd: dict) -> None:
        with self._lock:
            self._cmds.append(cmd)
            del self._cmds[:-MAX_QUEUE]

    def take_commands(self) -> list[dict]:
        with self._lock:
            out, self._cmds = self._cmds, []
        return out

    def set(self, deck: int | None, name: str, value: float) -> None:
        lo, hi = _check(deck, name)
        v = max(lo, min(hi, float(value)))
        self.state[(deck, name)] = v  # so a read straight after sees it
        self._queue({"t": "set", "deck": deck, "name": name, "value": v})

    def fade(self, deck: int | None, name: str, target: float, ms: int, delay_ms: int = 0) -> None:
        lo, hi = _check(deck, name)
        v = max(lo, min(hi, float(target)))
        self._queue({"t": "fade", "deck": deck, "name": name, "value": v, "ms": int(ms), "delay": int(delay_ms)})

    def press(self, deck: int, name: str) -> None:
        if deck not in DECKS:
            raise LinkError(f"deck must be 1 or 2, got {deck}")
        if name not in BUTTONS:
            raise LinkError(f"no button {name!r}")
        self._queue({"t": "set", "deck": deck, "name": name, "value": 1})
        self._queue({"t": "set", "deck": deck, "name": name, "value": 0})

    def load_path(self, deck: int, path: str) -> None:
        if deck not in DECKS:
            raise LinkError(f"deck must be 1 or 2, got {deck}")
        self._queue({"t": "load", "deck": deck, "path": path})

    def transition(self, from_deck: int, to_deck: int, style: str, bars: int) -> None:
        """The page plans and runs the whole transition on the audio clock (automix.js)."""
        if {from_deck, to_deck} != set(DECKS):
            raise LinkError("transitions run between deck 1 and deck 2")
        self._queue({"t": "transition", "from": from_deck, "to": to_deck, "style": style, "bars": int(bars)})

    def automix_cmd(self, op: str, **args) -> None:
        """Auto mix: on, settings, next, queue, clear_queue, mix_now."""
        if op not in AUTOMIX_OPS:
            raise LinkError(f"no auto mix command {op!r}")
        self._queue({"t": "automix", "op": op, **args})

    def panic(self) -> None:
        """Cancel every pending AI move. The page drops its fades too."""
        with self._lock:
            self._cmds = [{"t": "panic"}]
