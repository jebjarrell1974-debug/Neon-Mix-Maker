"""The AI DJ: turns a request into deck-tool calls with Claude.

A manual tool-use loop on the Messages API. The loop runs on the DJ's own
machine because every tool acts on the local player; nothing is hosted.
"""

from __future__ import annotations

import json
import os
from typing import Any, Callable

from .decks import ALLOWED_BARS, AUTOMIX_BARS, AUTOMIX_MODES, TRANSITION_STYLES, DeckTools, SafetyError

MODEL = os.environ.get("NEON_MODEL", "claude-opus-5-5")
EFFORT = os.environ.get("NEON_EFFORT", "low")  # live commands want speed
FALLBACK_BETA = "server-side-fallback-2026-07-01"
MAX_REQUESTS = 8          # requests kept in the conversation; older ones are dropped
REQUEST_TIMEOUT_S = 30    # a live set can't wait minutes for an answer

SYSTEM_PROMPT = """You are the AI co-pilot inside NEON MIX MAKER, a DJ app. The DJ talks or types to \
you during a live set or while preparing one, and you carry out what they ask with the deck tools.

How to work:
- Act through the tools; never claim a move happened unless its tool returned success.
- Each request starts with a live status snapshot of both decks. Trust it over your memory.
- Keep replies to one or two short lines: what you did or will do, and anything the DJ must do \
(for example "tap the track you want next in the browser").
- Transitions: pick the bar count and style that suit the request. Default to 16 bars, \
bass_swap for house/techno, blend otherwise. Use filter for a smoother, more gradual exit. \
Styles: blend, bass_swap, filter, loop_out (loops the last bar), echo_out, cut, spinback, brake \
(the last four are quick drops), and stem styles vocal_swap, drum_swap, acapella_out (outgoing \
vocals over the incoming instrumental), stem_stack (incoming builds in stem by stem), stem_fade \
(each stem crossfades on its own schedule), bass_stem_swap. Stem styles need stems_ready on both \
decks and fall back to an EQ or filter style otherwise (the tool result says so; tell the DJ). \
Transitions start on the next bar.
- Auto mix plays and mixes tracks by itself (the queue first, then the browser's open list, \
picking tracks that fit). Turn it on or off with automix; choose how it picks transitions with \
automix_settings (smart picks styles that suit each pair of tracks, random shuffles through them, \
fixed always uses one); steer just the next one with next_transition ("mix the next one with a \
vocal swap" means next_transition vocal_swap, not a transition now, when auto mix is on); add \
tracks with queue_track; start the next transition early with mix_now. The status snapshot's \
automix block shows what it is doing.
- If a tool refuses an action, tell the DJ why in plain words and suggest the fix.
- Load tracks by name with load_track, or load whatever the DJ selected in the music browser \
with load_selected_track. Use search_library to suggest tracks; prefer ones whose BPM is within \
about 4% of the playing deck and whose Camelot key is compatible (same number, one step either way, \
or A/B with the same number). Use energy to build or hold a set's intensity ("something with \
more energy" means a higher energy than the playing track).
- Stems: when a deck's status says stems_ready you can move its vocals, drums, bass and melody \
separately with set_stem (for example an instrumental by muting vocals, or an acapella over the \
other deck). If stems aren't ready, say so and offer prepare_stems.
- Song structure: once a track is analysed, its deck status lists its sections (intro, verse, \
chorus, buildup, drop, breakdown, bridge, outro, numbered), the section playing now, the next one \
and how many bars away it is, key changes, and loudness. Use jump_to_section to jump to or loop a \
section on the next phrase ("go back to the chorus", "loop the drop"); several jumps in a row queue \
up as a live re-edit. loop_structure loops the current phrase or section. Time transitions to the \
structure: mix out in an outro or breakdown, and bring the next track in so its drop lands on a \
phrase.
- The DJ's hands always win. Never fight a manual change; work from the new state."""


def _tool(name: str, description: str, props: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": name,
        "description": description,
        "strict": True,
        "input_schema": {
            "type": "object",
            "properties": props,
            "required": list(props),
            "additionalProperties": False,
        },
    }


DECK = {"type": "integer", "enum": [1, 2], "description": "Deck number"}

TOOLS = [
    _tool("get_status", "Live state of both decks and the crossfader.", {}),
    _tool(
        "load_selected_track",
        "Load the track the DJ has selected in the music browser onto a stopped deck.",
        {"deck": DECK},
    ),
    _tool(
        "load_track",
        "Load a track from the DJ's libraries onto a stopped deck by words from its artist or title. "
        "The best match is loaded.",
        {"deck": DECK, "query": {"type": "string"}},
    ),
    _tool(
        "play",
        "Start or stop a deck. Starting is beat-quantized.",
        {"deck": DECK, "playing": {"type": "boolean"}},
    ),
    _tool("sync", "Turn tempo/beat sync on or off for a deck.", {"deck": DECK, "on": {"type": "boolean"}}),
    _tool(
        "set_control",
        "Set a deck control, instantly (over_beats 0) or as a smooth ramp over a number of beats. "
        "Scales: volume 0..1; low/mid/high 0..2 where 1 is flat and 0 is a kill; "
        "filter -1..1 where 0 is off, negative is low-pass, positive is high-pass; gain 0..2 where 1 is unchanged.",
        {
            "deck": DECK,
            "control": {"type": "string", "enum": ["volume", "low", "mid", "high", "filter", "gain"]},
            "value": {"type": "number"},
            "over_beats": {"type": "number", "description": "0 for instant"},
        },
    ),
    _tool(
        "set_crossfader",
        "Move the crossfader: -1 is all deck 1, 0 is centre, +1 is all deck 2.",
        {"position": {"type": "number"}, "over_beats": {"type": "number", "description": "0 for instant"}},
    ),
    _tool(
        "set_stem",
        "Set one stem of a deck (vocals, drums, bass, melody) from 0 (muted) to 1 (full), instantly "
        "or as a ramp over beats. Examples: vocals 0 makes an instrumental; drums 0 and bass 0 leaves "
        "vocals and melody. Only works when the deck's status says stems_ready.",
        {
            "deck": DECK,
            "stem": {"type": "string", "enum": ["vocals", "drums", "bass", "melody"]},
            "level": {"type": "number"},
            "over_beats": {"type": "number", "description": "0 for instant"},
        },
    ),
    _tool(
        "prepare_stems",
        "Start separating the stems of the track on a deck (takes a while the first time; "
        "they switch on by themselves when ready).",
        {"deck": DECK},
    ),
    _tool(
        "loop",
        "Loop the given number of beats on a deck, starting on the nearest beat (0 turns the loop off).",
        {"deck": DECK, "beats": {"type": "number"}},
    ),
    _tool(
        "transition",
        "Mix from the playing deck into the other (loaded, stopped) deck: syncs it, starts it on "
        "the beat, moves the crossfader over the given bars, then stops and resets the old deck.",
        {
            "from_deck": DECK,
            "to_deck": DECK,
            "bars": {"type": "integer", "enum": list(ALLOWED_BARS)},
            "style": {"type": "string", "enum": list(TRANSITION_STYLES)},
        },
    ),
    _tool(
        "automix",
        "Turn auto mix on or off. On, it plays the queue, then the music browser's open list, and "
        "mixes each track into the next by itself at the right point.",
        {"on": {"type": "boolean"}},
    ),
    _tool(
        "automix_settings",
        "How auto mix picks transitions. mode smart: picks styles that suit each pair of tracks; "
        "random: shuffles through the styles; fixed: always fixed_style. styles limits smart and random "
        "to these (empty list = all). bars: transition length, 0 = auto (fits the outro and intro).",
        {
            "mode": {"type": "string", "enum": list(AUTOMIX_MODES)},
            "styles": {"type": "array", "items": {"type": "string", "enum": list(TRANSITION_STYLES)}},
            "bars": {"type": "integer", "enum": list(AUTOMIX_BARS)},
            "fixed_style": {"type": "string", "description": "For mode fixed: the one style to use. Empty otherwise."},
        },
    ),
    _tool(
        "next_transition",
        "Choose the style (and optionally length) of auto mix's next transition only. "
        "style 'any' clears it. bars 0 keeps auto mix's own length.",
        {
            "style": {"type": "string", "enum": ["any", *TRANSITION_STYLES]},
            "bars": {"type": "integer", "enum": list(AUTOMIX_BARS)},
        },
    ),
    _tool(
        "queue_track",
        "Add a track to the auto mix queue by words from its artist or title (best match), or the track "
        "selected in the music browser when query is empty.",
        {"query": {"type": "string"}, "position": {"type": "string", "enum": ["next", "end"]}},
    ),
    _tool("mix_now", "Start auto mix's next transition now, on the next bar.", {}),
    _tool(
        "jump_to_section",
        "Jump a deck to a section of its song on the next phrase (or straight there if stopped); "
        "loop true also loops that section. section: its number, its name (e.g. 'DROP 2') or a kind "
        "('drop', 'chorus', 'breakdown'... = the next one of that kind).",
        {"deck": DECK, "section": {"type": "string"}, "loop": {"type": "boolean"}},
    ),
    _tool(
        "loop_structure",
        "Loop the phrase (8 bars) or the whole section the deck is playing.",
        {"deck": DECK, "what": {"type": "string", "enum": ["phrase", "section"]}},
    ),
    _tool(
        "search_library",
        "Search the DJ's music libraries (read-only) to suggest tracks. Empty strings and 0 mean "
        "no filter. Keys are Camelot, e.g. '8A'. BPM and key are known for tracks that have been "
        "loaded or analysed; analysed tracks also have energy (1-10, NEON's estimate of how loud, "
        "busy and driving the track is), lufs (loudness), sections (count) and key_changes.",
        {
            "query": {"type": "string", "description": "Words to match in artist, title or genre"},
            "bpm_min": {"type": "number"},
            "bpm_max": {"type": "number"},
            "key": {"type": "string"},
            "energy_min": {"type": "number", "description": "1-10, 0 for no limit"},
            "energy_max": {"type": "number", "description": "1-10, 0 for no limit"},
        },
    ),
]


def run_tool(decks: DeckTools, name: str, args: dict[str, Any]) -> str:
    """Execute one tool call; returns text for the tool_result."""
    if name == "get_status":
        return json.dumps(decks.status())
    if name == "load_selected_track":
        return decks.load_selected(args["deck"])
    if name == "load_track":
        return decks.load_track(args["deck"], args["query"])
    if name == "play":
        return decks.play(args["deck"], args["playing"])
    if name == "sync":
        return decks.sync(args["deck"], args["on"])
    if name == "set_control":
        return decks.set_control(args["deck"], args["control"], args["value"], args["over_beats"])
    if name == "set_crossfader":
        return decks.set_crossfader(args["position"], args["over_beats"])
    if name == "set_stem":
        return decks.set_stem(args["deck"], args["stem"], args["level"], args["over_beats"])
    if name == "prepare_stems":
        return decks.prepare_stems(args["deck"])
    if name == "loop":
        return decks.loop(args["deck"], args["beats"])
    if name == "transition":
        return decks.transition(args["from_deck"], args["to_deck"], args["bars"], args["style"])
    if name == "automix":
        return decks.automix(args["on"])
    if name == "automix_settings":
        return decks.automix_settings(args["mode"], args["styles"], args["bars"], args["fixed_style"])
    if name == "next_transition":
        return decks.next_transition(args["style"], args["bars"])
    if name == "queue_track":
        return decks.queue_track(args["query"], args["position"])
    if name == "mix_now":
        return decks.mix_now()
    if name == "jump_to_section":
        return decks.jump_to_section(args["deck"], args["section"], bool(args.get("loop")))
    if name == "loop_structure":
        return decks.loop_structure(args["deck"], args["what"])
    if name == "search_library":
        kw = {k: args[k] for k in ("energy_min", "energy_max") if args.get(k)}
        rows = decks.search(
            args["query"],
            args["bpm_min"] or None,
            args["bpm_max"] or None,
            args["key"] or None,
            **kw,
        )
        # the waveform preview is for the screen, not the AI
        rows = [{k: v for k, v in r.items() if k not in ("wave", "analysed")} for r in rows or []]
        return json.dumps(rows) if rows else "No matching tracks."
    raise SafetyError(f"unknown tool {name}")


class DJAgent:
    def __init__(self, decks: DeckTools, client: Any = None, log: Callable[[str], None] = print) -> None:
        if client is None:
            import anthropic

            client = anthropic.Anthropic(timeout=REQUEST_TIMEOUT_S, max_retries=1)
        self.client = client
        self.decks = decks
        self.log = log
        self.messages: list[dict[str, Any]] = []

    def reset(self) -> None:
        self.messages = []

    def _trim(self) -> None:
        """Keep the last MAX_REQUESTS requests. A request starts at a user
        message whose content is text (tool results are lists), so cutting
        there never splits a tool call from its result."""
        starts = [i for i, m in enumerate(self.messages) if m["role"] == "user" and isinstance(m["content"], str)]
        if len(starts) > MAX_REQUESTS:
            self.messages = self.messages[starts[-MAX_REQUESTS]:]

    def ask(self, request: str, max_steps: int = 8) -> str:
        """One request. If anything fails part way, the conversation is put
        back as it was, so one bad turn can't break every later request."""
        self._trim()
        start = len(self.messages)
        try:
            return self._ask(request, max_steps)
        except BaseException:
            del self.messages[start:]
            raise

    def _ask(self, request: str, max_steps: int) -> str:
        start = len(self.messages)
        snapshot = json.dumps(self.decks.status())
        self.messages.append(
            {"role": "user", "content": f"<deck_status>{snapshot}</deck_status>\n\n{request}"}
        )
        for _ in range(max_steps):
            response = self.client.beta.messages.create(
                model=MODEL,
                max_tokens=4096,
                system=SYSTEM_PROMPT,
                tools=TOOLS,
                messages=self.messages,
                output_config={"effort": EFFORT},
                betas=[FALLBACK_BETA],
                fallbacks="default",
            )
            if response.stop_reason == "refusal":
                del self.messages[start:]  # keep the history clean for the next request
                return "Claude declined that request. Try rewording it."
            self.messages.append({"role": "assistant", "content": response.content})
            if response.stop_reason == "pause_turn":
                continue
            calls = [b for b in response.content if b.type == "tool_use"]
            if response.stop_reason != "tool_use" or not calls:
                return " ".join(b.text for b in response.content if b.type == "text").strip()

            results = []
            for call in calls:
                try:
                    out, is_error = run_tool(self.decks, call.name, dict(call.input)), False
                except (SafetyError, FileNotFoundError, KeyError, ValueError) as exc:
                    out, is_error = f"Refused: {exc}", True
                except Exception as exc:  # any other failure still answers the call
                    out, is_error = f"Failed: {type(exc).__name__}: {exc}", True
                self.log(f"  [{call.name}] {out[:200]}")
                results.append(
                    {"type": "tool_result", "tool_use_id": call.id, "content": out, "is_error": is_error}
                )
            self.messages.append({"role": "user", "content": results})
        return "Stopped after too many steps; check the decks."
