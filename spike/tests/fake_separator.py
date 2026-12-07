"""Stand-in stem separator for tests: writes four quiet WAV "stems" of the track."""

import sys
import wave
from pathlib import Path

out, track = Path(sys.argv[1]), Path(sys.argv[2])
if track.name.startswith("broken"):
    sys.exit("could not read the file")
d = out / "fake" / track.stem
d.mkdir(parents=True, exist_ok=True)
for s in ("vocals", "drums", "bass", "other"):
    with wave.open(str(d / f"{s}.wav"), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(44100)
        w.writeframes(b"\x00\x00" * 2 * 4410)
