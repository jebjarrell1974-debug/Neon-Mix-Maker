"""Deck tools: the only way the AI can touch the music.

Every action goes through here, so this is also the safety layer: values are
clamped to safe ranges, transitions are checked before they start, and anything
the crowd would hear can be held for a confirm press on screen.
"""

from __future__ import annotations

from typing import Callable

from .link import PageLink

# The transitions the page knows (automix.js STYLES, kept in step by a test).
# style -> (needs stems on both decks, what runs without them)
TRANSITIONS: dict[str, tuple[bool, str | None]] = {
    "blend": (False, None), "bass_swap": (False, None), "filter": (False, None),
    "loop_out": (False, None), "echo_out": (False, None), "cut": (False, None),
    "spinback": (False, None), "brake": (False, None),
    "vocal_swap": (True, "bass_swap"), "drum_swap": (True, "bass_swap"),
    "acapella_out": (True, "filter"), "stem_stack": (True, "blend"),
    "stem_fade": (True, "blend"), "bass_stem_swap": (True, "bass_swap"),
}
TRANSITION_STYLES = tuple(TRANSITIONS)
AUTOMIX_MODES = ("smart", "random", "fixed")
AUTOMIX_BARS = (0, 4, 8, 16, 32)  # 0 = auto
STEM_NAMES = ("vocals", "drums", "bass", "melody")
ALLOWED_BARS = (4, 8, 16, 32, 64)
MAX_MOVE_MS = 120_000


class SafetyError(Exception):
    """An action was refused. The message is shown to the AI and the DJ."""


def check_deck(deck: int) -> int:
    if deck not in (1, 2):
        raise SafetyError(f"deck must be 1 or 2, got {deck}")
    return deck


def clamp(value: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(value)))


class DeckTools:
    def __init__(self, link: PageLink, confirm: Callable[[str], bool] | None = None,
                 search: Callable[..., list[dict]] | None = None, stems=None) -> None:
        self.link = link
        self.stems = stems  # a StemWorker, or None where separation isn't available
        # confirm(description) -> True to go ahead. None means auto mode.
        self.confirm = confirm
        if search is None:
            from .gui.files import search
        self.search = search

    # --------------------------------------------------------------- reading
    def _v(self, deck: int | None, name: str, default: float = 0.0) -> float:
        return self.link.get(deck, name, default)

    def deck_status(self, deck: int) -> dict:
        duration = self._v(deck, "duration")
        position = self._v(deck, "position")
        t = self.link.tracks.get(deck) or {}
        return {
            "deck": deck,
            "loaded": bool(self._v(deck, "loaded")),
            "track": f"{t.get('artist', '')} - {t.get('title', '')}".strip(" -") or None,
            "playing": bool(self._v(deck, "play")),
            "bpm": round(self._v(deck, "bpm"), 2),
            "key": t.get("key") or "unknown",
            "length_s": round(duration, 1),
            "position_pct": round(position * 100, 1),
            "time_left_s": round(max(0.0, duration * (1 - position)), 1),
            "volume": round(self._v(deck, "volume", 1.0), 2),
            "sync": bool(self._v(deck, "sync")),
            "loop_on": bool(self._v(deck, "loop_on")),
            "stems_ready": bool(self._v(deck, "stems_ready")),
            "stem_levels": {s: round(self._v(deck, f"stem_{s}", 1.0), 2) for s in STEM_NAMES},
            **self._structure_status(deck, t),
        }

    def _structure_status(self, deck: int, t: dict) -> dict:
        """Where the deck is in the song, and the song's sections (once analysed)."""
        st = t.get("structure") if isinstance(t.get("structure"), dict) else None
        if not st:
            return {}
        out = {
            "section_now": t.get("section") or None,
            "next_section": t.get("next_section") or None,
            "bars_to_next_section": self._v(deck, "bars_to_next", -1) if self._v(deck, "bars_to_next", -1) >= 0 else None,
            "bar_in_phrase": int(self._v(deck, "phrase_bar")) or None,
            "phrase_sync": bool(self._v(deck, "phrase_sync", 1)),
            "sections": [f"{i + 1}. {s.get('name')} (bar {s.get('bar')}, {s.get('bars')} bars)"
                         for i, s in enumerate(st.get("sections") or [])][:32],
        }
        if t.get("key_now") and t.get("key_now") != t.get("key"):
            out["key_now"] = t.get("key_now")
        if st.get("key_changes"):
            out["key_changes"] = [f"{k.get('key')} from bar {k.get('bar')}" for k in st["key_changes"]]
        if isinstance(t.get("lufs"), (int, float)):
            out["loudness_lufs"] = t["lufs"]
        if isinstance(t.get("energy"), (int, float)):
            out["energy"] = t["energy"]
        return out

    def _sections(self, deck: int) -> list[dict]:
        t = self.link.tracks.get(deck) or {}
        st = t.get("structure") if isinstance(t.get("structure"), dict) else None
        return list((st or {}).get("sections") or [])

    def _find_section(self, deck: int, section: str) -> int:
        """A section by number ("3"), name ("drop 2") or kind ("drop" = the next one)."""
        secs = self._sections(deck)
        if not secs:
            raise SafetyError(f"deck {deck}'s song structure isn't analysed yet (it takes a moment after loading)")
        q = str(section).strip().lower()
        if q.isdigit():
            i = int(q) - 1
            if not 0 <= i < len(secs):
                raise SafetyError(f"deck {deck} has sections 1 to {len(secs)}")
            return i
        names = [str(s.get("name", "")).lower() for s in secs]
        if q in names:
            return names.index(q)
        kinds = [str(s.get("type", "")).lower() for s in secs]
        hits = [i for i, k in enumerate(kinds) if k == q or names[i].startswith(q)]
        if not hits:
            raise SafetyError(f"no {section!r} on deck {deck}; its sections are: " + ", ".join(s.get("name", "") for s in secs))
        now = int(self._v(deck, "section_index")) - 1
        after = [i for i in hits if i > now]
        return after[0] if after else hits[0]

    def jump_to_section(self, deck: int, section: str, loop: bool = False) -> str:
        """Jump (or jump and loop) on the next phrase; queued after a jump already waiting."""
        check_deck(deck)
        if not self._v(deck, "loaded"):
            raise SafetyError(f"deck {deck} has no track loaded")
        i = self._find_section(deck, section)
        name = self._sections(deck)[i].get("name", f"section {i + 1}")
        when = "on the next phrase" if self._v(deck, "phrase_sync", 1) else "on the next bar"
        playing = bool(self._v(deck, "play"))
        self._approve(f"{'Loop' if loop else 'Jump to'} {name} on deck {deck}" + (f" {when}" if playing else ""))
        self.link.press(deck, f"section_{'loop_' if loop else ''}{i + 1}")
        if not playing:
            return f"Deck {deck} cued at {name}" + (" and looping it." if loop else ".")
        return f"Deck {deck} {'loops' if loop else 'jumps to'} {name} {when} (a second jump queues after it)."

    def loop_structure(self, deck: int, what: str) -> str:
        check_deck(deck)
        if what not in ("phrase", "section"):
            raise SafetyError("what must be 'phrase' or 'section'")
        if not self._sections(deck):
            raise SafetyError(f"deck {deck}'s song structure isn't analysed yet")
        self._approve(f"Loop the current {what} on deck {deck}")
        self.link.press(deck, f"loop_{what}")
        return f"Looping the current {what} on deck {deck}."

    def status(self) -> dict:
        return {
            "decks": [self.deck_status(1), self.deck_status(2)],
            "crossfader": round(self._v(None, "crossfader"), 2),
            "automix": self.automix_status(),
            "crossfader_note": "-1 = all deck 1, +1 = all deck 2",
            "keys_note": "keys are Camelot: same number, +/-1, or A<->B with the same number mix well",
        }

    def beats_to_ms(self, deck: int, beats: float) -> int:
        bpm = self._v(check_deck(deck), "bpm")
        if bpm <= 0:
            raise SafetyError(f"deck {deck} has no BPM yet; load a track first")
        ms = int(beats * 60_000 / bpm)
        if ms > MAX_MOVE_MS:
            raise SafetyError(f"{beats} beats is longer than the {MAX_MOVE_MS // 1000} s limit")
        return ms

    # ---------------------------------------------------------- confirmation
    def _approve(self, description: str) -> None:
        if self.confirm is not None and not self.confirm(description):
            raise SafetyError("the DJ said no; nothing was changed")

    def _stopped(self, deck: int) -> None:
        if self._v(check_deck(deck), "play"):
            raise SafetyError(f"deck {deck} is playing; stop it or use the other deck")

    # ------------------------------------------------------------- actions
    def load_selected(self, deck: int) -> str:
        self._stopped(deck)
        path = self.link.selected
        if not path:
            raise SafetyError("no track is selected in the music browser; tap one first, or name it")
        name = path.rsplit("/", 1)[-1]
        self._approve(f"Load {name} onto deck {deck}")
        self.link.load_path(deck, path)
        return f"Loading {name} onto deck {deck}."

    def load_track(self, deck: int, query: str) -> str:
        self._stopped(deck)
        rows = self.search(query)
        if not rows:
            raise SafetyError(f"no track in the libraries matches {query!r}")
        t = rows[0]
        name = f"{t['artist']} - {t['title']}".strip(" -")
        self._approve(f"Load {name} onto deck {deck}")
        self.link.load_path(deck, t["path"])
        return f"Loading {name} onto deck {deck}." + (f" ({len(rows) - 1} other matches.)" if len(rows) > 1 else "")

    def play(self, deck: int, playing: bool) -> str:
        check_deck(deck)
        if playing and not self._v(deck, "loaded"):
            raise SafetyError(f"deck {deck} has no track loaded")
        self._approve(f"{'Start' if playing else 'Stop'} deck {deck}")
        if playing:
            self.link.set(deck, "quantize", 1)
        self.link.set(deck, "play", 1 if playing else 0)
        return f"Deck {deck} {'playing' if playing else 'stopped'}."

    def sync(self, deck: int, on: bool) -> str:
        self.link.set(check_deck(deck), "sync", 1 if on else 0)
        return f"Sync {'on' if on else 'off'} for deck {deck}."

    def set_control(self, deck: int, control: str, value: float, over_beats: float = 0) -> str:
        """value scales, as the AI sees them:
        volume 0..1; low/mid/high 0..2 (1 = flat, 0 = kill); filter -1..1 (0 = off,
        negative = low-pass, positive = high-pass); gain 0..2 (1 = unchanged)."""
        check_deck(deck)
        if control == "volume":
            name, v = "volume", clamp(value, 0, 1)
        elif control in ("low", "mid", "high"):
            name, v = f"eq_{control}", clamp(value, 0, 2) - 1
        elif control == "filter":
            name, v = "filter", clamp(value, -1, 1)
        elif control == "gain":
            name, v = "gain", clamp(value, 0, 2) - 1
        else:
            raise SafetyError(f"unknown control {control!r}")
        ms = self.beats_to_ms(deck, over_beats) if over_beats else 0
        self._approve(f"Set deck {deck} {control} to {value}" + (f" over {over_beats} beats" if ms else ""))
        self.link.fade(deck, name, v, ms)
        return f"Deck {deck} {control} -> {value}" + (f" over {over_beats} beats." if ms else ".")

    def set_crossfader(self, position: float, over_beats: float = 0, beat_deck: int = 1) -> str:
        pos = clamp(position, -1, 1)
        ms = self.beats_to_ms(beat_deck, over_beats) if over_beats else 0
        self._approve(f"Move the crossfader to {pos}" + (f" over {over_beats} beats" if ms else ""))
        self.link.fade(None, "crossfader", pos, ms)
        return f"Crossfader -> {pos}."

    def loop(self, deck: int, beats: float) -> str:
        """beats 0 turns the loop off."""
        check_deck(deck)
        if not self._v(deck, "loaded"):
            raise SafetyError(f"deck {deck} has no track loaded")
        if beats <= 0:
            if self._v(deck, "loop_on"):
                self.link.press(deck, "reloop")
            return f"Loop off on deck {deck}."
        allowed = (0.25, 0.5, 1, 2, 4, 8, 16, 32)
        size = min(allowed, key=lambda a: abs(a - beats))
        self._approve(f"Loop {size} beats on deck {deck}")
        self.link.set(deck, "loop_size", size)
        self.link.press(deck, "loop_auto")
        return f"Looping {size} beats on deck {deck}."

    def set_stem(self, deck: int, stem: str, level: float, over_beats: float = 0) -> str:
        """level 0 (muted) .. 1 (full). Needs the deck's stems to be ready."""
        check_deck(deck)
        if stem not in STEM_NAMES:
            raise SafetyError(f"stem must be one of {', '.join(STEM_NAMES)}")
        if not self._v(deck, "stems_ready"):
            raise SafetyError(f"deck {deck} has no stems yet; prepare them first (prepare_stems)")
        v = clamp(level, 0, 1)
        ms = self.beats_to_ms(deck, over_beats) if over_beats else 0
        self._approve(f"Set deck {deck} {stem} to {v:g}" + (f" over {over_beats} beats" if ms else ""))
        self.link.fade(deck, f"stem_{stem}", v, ms)
        return f"Deck {deck} {stem} -> {v:g}" + (f" over {over_beats} beats." if ms else ".")

    def prepare_stems(self, deck: int) -> str:
        check_deck(deck)
        t = self.link.tracks.get(deck) or {}
        if not t.get("path"):
            raise SafetyError(f"deck {deck} has no track loaded")
        if self.stems is None:
            raise SafetyError("stem separation isn't available here")
        st = self.stems.request(t["path"], front=True)
        if st["state"] == "done":
            return f"Stems for deck {deck} are ready."
        return f"Separating stems for deck {deck} ({st['state']}). They switch on by themselves when ready."

    def _stems_both(self) -> bool:
        return bool(self._v(1, "stems_ready")) and bool(self._v(2, "stems_ready"))

    def _style_note(self, style: str) -> str:
        needs, fallback = TRANSITIONS[style]
        if needs and not self._stems_both():
            return f" Stems aren't ready on both decks, so it runs as {fallback} instead."
        return ""

    def transition(self, from_deck: int, to_deck: int, bars: int = 16, style: str = "blend") -> str:
        if {from_deck, to_deck} != {1, 2}:
            raise SafetyError("transitions run between deck 1 and deck 2")
        if style not in TRANSITIONS:
            raise SafetyError(f"style must be one of {', '.join(TRANSITION_STYLES)}")
        if bars not in ALLOWED_BARS:
            raise SafetyError(f"bars must be one of {ALLOWED_BARS}")
        if not self._v(from_deck, "play"):
            raise SafetyError(f"deck {from_deck} is not playing, so there is nothing to mix out of")
        if not self._v(to_deck, "loaded"):
            raise SafetyError(f"deck {to_deck} has no track loaded")
        if self._v(to_deck, "play"):
            raise SafetyError(f"deck {to_deck} is already playing")
        if (self.link.automix or {}).get("mixing"):
            raise SafetyError("a transition is already running")
        total_ms = self.beats_to_ms(from_deck, bars * 4)
        self._approve(
            f"Mix from deck {from_deck} into deck {to_deck} over {bars} bars "
            f"({total_ms / 1000:.0f} s), style {style}"
        )
        # The page runs it on the audio clock: starts on the next bar, syncs the
        # incoming deck, moves the crossfader/EQ/stems, then stops and resets the old deck.
        self.link.transition(from_deck, to_deck, style, bars)
        return (
            f"Mixing deck {from_deck} into deck {to_deck}: {bars} bars, {style}, starting on the next bar, "
            f"about {total_ms / 1000:.0f} s. Deck {from_deck} stops and resets when it is done."
            + self._style_note(style)
        )

    # ------------------------------------------------------------ auto mix
    def automix_status(self) -> dict:
        am = dict(self.link.automix or {})
        am.setdefault("on", False)
        return am

    def automix(self, on: bool) -> str:
        self._approve("Turn auto mix " + ("on: it plays and mixes tracks by itself" if on else "off"))
        self.link.automix_cmd("on", value=bool(on))
        if not on:
            return "Auto mix off. The decks are yours."
        q = self.automix_status().get("queue_len", 0)
        src = f"the queue ({q} tracks), then " if q else ""
        return f"Auto mix on. It plays {src}the music browser's open list, picking tracks that fit."

    def automix_settings(self, mode: str, styles: list[str], bars: int, fixed_style: str = "") -> str:
        if mode not in AUTOMIX_MODES:
            raise SafetyError(f"mode must be one of {', '.join(AUTOMIX_MODES)}")
        bad = [x for x in styles if x not in TRANSITIONS]
        if bad:
            raise SafetyError(f"unknown transition styles: {', '.join(bad)}")
        if bars not in AUTOMIX_BARS:
            raise SafetyError(f"bars must be one of {AUTOMIX_BARS} (0 = auto)")
        if mode == "fixed":
            if fixed_style not in TRANSITIONS:
                raise SafetyError("fixed mode needs fixed_style: one transition to use every time")
            m = f"fixed:{fixed_style}"
        else:
            m = mode
        self.link.automix_cmd("settings", mode=m, styles=list(styles), bars=int(bars))
        which = ", ".join(styles) if styles else "all styles"
        length = f"{bars} bars" if bars else "auto length"
        how = {"smart": f"smart pick from {which}", "random": f"shuffle through {which}",
               "fixed": f"always {fixed_style}"}[mode]
        return f"Auto mix will {how}, {length}."

    def next_transition(self, style: str, bars: int = 0) -> str:
        if style != "any" and style not in TRANSITIONS:
            raise SafetyError(f"style must be 'any' or one of {', '.join(TRANSITION_STYLES)}")
        if bars not in AUTOMIX_BARS:
            raise SafetyError(f"bars must be one of {AUTOMIX_BARS} (0 = auto)")
        self.link.automix_cmd("next", style=style, bars=int(bars))
        if style == "any" and not bars:
            return "The next transition goes back to auto mix's own pick."
        note = self._style_note(style) if style != "any" else ""
        what = style if style != "any" else "auto mix's pick"
        when = "" if self.automix_status().get("on") else " Auto mix is off; turn it on, or use transition to mix now."
        return f"The next transition will be {what}" + (f" over {bars} bars." if bars else ".") + note + when

    def queue_track(self, query: str, position: str = "end") -> str:
        if position not in ("next", "end"):
            raise SafetyError("position must be 'next' or 'end'")
        if query.strip():
            rows = self.search(query)
            if not rows:
                raise SafetyError(f"no track in the libraries matches {query!r}")
            t = rows[0]
            path, name = t["path"], f"{t['artist']} - {t['title']}".strip(" -")
            meta = {k: t.get(k) for k in ("artist", "title", "bpm", "key") if t.get(k) is not None}
        else:
            path = self.link.selected
            if not path:
                raise SafetyError("no track is selected in the music browser; tap one first, or name it")
            name, meta = path.rsplit("/", 1)[-1], None
        args = {"path": path, "at": position}
        if meta:
            args["meta"] = meta
        self.link.automix_cmd("queue", **args)
        return f"Queued {name} {'to play next' if position == 'next' else 'at the end'}."

    def mix_now(self) -> str:
        am = self.automix_status()
        if am.get("mixing"):
            raise SafetyError("a transition is already running")
        if not (self._v(1, "play") or self._v(2, "play")):
            raise SafetyError("nothing is playing")
        self._approve("Start the next auto mix transition now")
        self.link.automix_cmd("mix_now")
        return "Starting the next transition on the next bar."

    def panic(self) -> str:
        self.link.panic()
        return "Stopped every pending AI move. The decks are yours."
