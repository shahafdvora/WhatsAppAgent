"""Hebrew speech to text for the bot. Kept running by src/voice.js, so the model
loads once. One JSON object per line: {"id", "audio": base64} in,
{"id", "text"} or {"id", "error"} out. The audio is never written to disk."""

import base64
import io
import json
import os
import sys

os.nice(10) if hasattr(os, "nice") else None  # the WhatsApp connection comes first
sys.stdin.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8")

import numpy as np  # noqa: E402
from faster_whisper import WhisperModel, decode_audio  # noqa: E402
from faster_whisper.vad import get_speech_timestamps  # noqa: E402

WINDOW = 30 * 16000  # the length Whisper always works on

model = WhisperModel(sys.argv[1], device="cpu", compute_type="int8")


def say(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


say({"ready": True})
for line in sys.stdin:
    req = json.loads(line)
    try:
        audio = decode_audio(io.BytesIO(base64.b64decode(req["audio"])))
        if not get_speech_timestamps(audio):  # Whisper invents words in silence
            say({"id": req["id"], "text": ""})
            continue
        # Measured on Hebrew sentences: padding the sound itself to 30s, rather than
        # leaving it to faster-whisper, cut the errors by two thirds ("כן תאשר" was
        # heard as "קנטה שיר"). A window under 30s is faster but garbles names.
        short = len(audio) <= WINDOW
        if short:
            audio = np.pad(audio, (0, WINDOW - len(audio)))
        segments, _ = model.transcribe(
            audio,
            language="he",
            beam_size=1,
            vad_filter=not short,
            condition_on_previous_text=False,
            without_timestamps=short,
        )
        say({"id": req["id"], "text": " ".join(s.text.strip() for s in segments).strip()})
    except Exception as e:  # one bad file must not take the worker down
        say({"id": req["id"], "error": f"{type(e).__name__}: {e}"})
