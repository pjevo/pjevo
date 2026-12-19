"""Generate draft karaoke lines from a local lead-vocal WAV. No network access."""

import argparse
import json
import math
import os
from pathlib import Path
import signal
import sys

from lyric_context import hints, restore_spelling
from whisper_runtime import decode_vocals, run_whisper

# Keep all library caches local. The tokenizer ships beside the weights so
# faster-whisper never needs the Hugging Face model hub at inference time.
ROOT = Path(__file__).resolve().parents[1]
os.environ["HF_HOME"] = str(ROOT / ".runtime" / "hf")
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["CT2_VERBOSE"] = "-1"
MODELS = Path(os.environ.get("PJEVO_MODELS", ROOT / ".runtime" / "models"))
TURBO_MODEL = MODELS / "whisper-turbo"
TURBO_LABEL = "Whisper large-v3 turbo"
TURBO_FILES = (
    "config.json",
    "preprocessor_config.json",
    "tokenizer.json",
    "vocabulary.json",
    "model.bin",
)


def require_turbo():
    """Require the full local model, including its 128-bin feature extractor."""
    for name in TURBO_FILES:
        path = TURBO_MODEL / name
        if not path.is_file() or not path.stat().st_size:
            raise ValueError(
                f"Missing {TURBO_LABEL} {name}. Run tools/transcribe-setup.sh"
            )
    return TURBO_MODEL


def lines_from_segments(segments, duration):
    """Preserve measured word times. Break long segments into readable phrases."""
    lines = []
    previous_end = 0.0

    def append_line(words):
        lines.append(
            {
                "start": words[0]["start"],
                "end": words[-1]["end"],
                "text": " ".join(w["text"] for w in words),
                "words": words,
            }
        )

    for segment in segments:
        if segment.avg_logprob < -1.15 or segment.compression_ratio > 2.5:
            continue
        words = []
        for word in segment.words or []:
            text = word.word.strip()
            if not text or not (math.isfinite(word.start) and math.isfinite(word.end)):
                continue
            start = max(round(word.start, 3), previous_end)
            end = min(round(word.end, 3), duration)
            if end <= start:
                continue
            if words and (
                len(words) >= 9
                or start - previous_end > 0.65
                or end - words[0]["start"] > 5.5
                or sum(len(w["text"]) + 1 for w in words) + len(text) > 48
            ):
                append_line(words)
                words = []
            words.append({"start": start, "end": end, "text": text})
            previous_end = end
        if words:
            append_line(words)
    return lines


def transcribe(path, context=""):
    if not path.is_file():
        raise ValueError("Expected a local WAV file")
    model_path = require_turbo()

    import numpy as np
    import soundfile as sf
    from scipy.signal import resample_poly

    # Start from the isolated lead, preserving the recording's timeline.
    audio, rate = sf.read(path, dtype="float32", always_2d=True)
    if rate != 44_100 or audio.shape[1] != 2:
        raise ValueError("Expected 44.1 kHz stereo lead WAV")
    duration = len(audio) / rate
    # The separator sometimes routes the melody into the backing channel.
    # Preserve quieter harmonies on the ASR input without changing the mix.
    backing = path.with_name("backing.wav")
    if path.name == "lead.wav" and not backing.is_symlink() and backing.is_file():
        with sf.SoundFile(backing) as track:
            if (track.samplerate, track.channels, len(track)) == (rate, 2, len(audio)):
                for offset in range(0, len(audio), 65_536):
                    block = track.read(65_536, dtype="float32", always_2d=True)
                    audio[offset : offset + len(block)] += 0.6 * block
    mono = resample_poly(audio.mean(axis=1), 160, 441)
    del audio
    if not np.isfinite(mono).all():
        raise ValueError("Invalid lead audio")
    if not len(mono) or np.max(np.abs(mono)) < 0.0001:
        return []

    segments = run_whisper(
        model_path,
        lambda model: decode_vocals(
            model,
            mono,
            language=os.environ.get("PJEVO_WHISPER_LANGUAGE") or None,
            hints=hints(context),
            vad=True,
        ),
    )
    lines = lines_from_segments(segments, duration)
    restore_spelling(lines, context)
    return lines


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path, metavar="PATH_TO_LEAD.wav")
    parser.add_argument(
        "--json-object", action="store_true", help="Include model attribution"
    )
    parser.add_argument(
        "--context", action="store_true", help="Read verified lyrics from stdin"
    )
    args = parser.parse_args(argv)
    context = json.load(sys.stdin).get("context", "") if args.context else ""
    if not isinstance(context, str) or len(context) > 32000:
        context = ""
    lines = transcribe(args.path, context)
    result = {"lyrics": lines, "model": TURBO_LABEL} if args.json_object else lines
    if args.json_object and context:
        result["usedContext"] = bool(hints(context))
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    if hasattr(signal, "alarm"):
        signal.alarm(895)  # Server imposes an independent 900-second deadline.
    try:
        main()
    except Exception as exc:
        sys.exit(f"Local transcription failed: {exc}")
