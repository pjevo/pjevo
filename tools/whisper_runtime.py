"""Whisper Turbo on Apple Metal or the portable CPU path."""

from functools import lru_cache
import gc
import math
import os
import platform
import sys


def metal_available():
    if (
        sys.platform != "darwin"
        or platform.machine() != "arm64"
        or os.getenv("PJEVO_ACCELERATOR") == "cpu"
        or os.getenv("PJEVO_WHISPER_DEVICE", "auto") not in ("auto", "mps")
    ):
        return False

    try:
        import ctranslate2

        return (
            ctranslate2.get_mps_device_count() > 0
            and "float16" in ctranslate2.get_supported_compute_types("mps")
        )
    except (ImportError, AttributeError, OSError, RuntimeError, ValueError):
        return False


# One-shot scripts and repairs do not retain their model. A dedicated
# server child can reuse one instance, never using it concurrently.
reuse_model = False


def _load(path, device):
    from faster_whisper import WhisperModel

    return WhisperModel(
        str(path),
        local_files_only=True,
        device=device,
        compute_type="float16" if device == "mps" else "int8",
        cpu_threads=4,
        num_workers=1,
    )


_cached = lru_cache(maxsize=1)(_load)


def run_whisper(path, operation):
    """Run only the model work. Callers must exhaust lazy segments before returning."""

    def run(device):
        print(f"pjevo-device whisper {device}", file=sys.stderr, flush=True)
        load = _cached if reuse_model else _load
        return operation(load(path, device))

    if metal_available():
        try:
            return run("mps")
        except Exception as exc:
            # No partial lines are committed. Do not log prompts or repeat a
            # catalog lookup, online review or other repair side effects.
            print(
                f"Whisper Metal failed ({type(exc).__name__}), retrying on CPU",
                file=sys.stderr,
            )
        # Release the failed model and its lazy iterator before loading another.
        _cached.cache_clear()
        gc.collect()
        # A failed GPU is retried on the next job, without retaining
        # two different copies of Turbo or tainting later estimates.
        try:
            return run("cpu")
        finally:
            _cached.cache_clear()
    return run("cpu")


def checked_segments(segments):
    """Reject invalid decoder output while it is still possible to retry on CPU."""
    for segment in segments:
        if not math.isfinite(segment.avg_logprob) or any(
            not all(math.isfinite(v) for v in (word.start, word.end, word.probability))
            for word in segment.words or ()
        ):
            raise ValueError("Non-finite Whisper prediction")
        yield segment


def missed_passages(audio, segments):
    """Find long, dense vocal runs between recognized segments, including the tail."""
    import numpy as np

    rate = 16000
    if len(audio) < rate * 6:
        return []
    blocks = audio[: len(audio) // 1600 * 1600].reshape(-1, 1600)
    power = np.mean(blocks * blocks, axis=1)
    # 100 ms frames. Require energy within 18 dB of a loud vocal, above -55 dB.
    voiced = power > max(10**-5.5, np.percentile(power, 90) * 10**-1.8)
    gaps = []
    end = 0.0
    for segment in [*segments, None]:
        start = segment.words[0].start if segment else len(audio) / rate
        if 6 <= start - end <= 30:
            active = voiced[round(end * 10) : round(start * 10)]
            if active.mean() >= 0.65:
                gaps.append((end, start))
        if segment:
            end = max(end, segment.words[-1].end)
    return sorted(gaps, key=lambda gap: gap[1] - gap[0], reverse=True)[:2]


def decode_vocals(model, audio, *, language, hints, vad, collect=list):
    """Decode and give a skipped vocal passage one isolated, bounded retry."""
    from dataclasses import replace

    options = dict(
        language=language,
        **hints,
        word_timestamps=True,
        temperature=0,
        beam_size=4,
        condition_on_previous_text=False,
        hallucination_silence_threshold=2.5,
    )
    segments, _ = model.transcribe(
        audio,
        **options,
        vad_filter=vad,
        vad_parameters={
            "threshold": 0.25,
            "min_silence_duration_ms": 1100,
            "speech_pad_ms": 400,
        }
        if vad
        else None,
    )
    kept = [
        s
        for s in collect(checked_segments(segments))
        if s.words and s.avg_logprob >= -1.15 and s.compression_ratio <= 2.5
    ]
    for start, end in missed_passages(audio, kept):
        clip = audio[round(start * 16000) : round(end * 16000)]
        retry, _ = model.transcribe(clip, **options, vad_filter=False)
        for s in checked_segments(retry):
            if (
                not s.words
                or s.no_speech_prob > 0.5
                or s.avg_logprob < -0.8
                or s.compression_ratio > 2.3
            ):
                continue
            words = [
                replace(w, start=round(start + w.start, 3), end=round(start + w.end, 3))
                for w in s.words
                if 0 <= w.start < w.end <= end - start + 0.0001
            ]
            if words and words[0].start >= start and words[-1].end <= end:
                kept.append(
                    replace(s, words=words, start=words[0].start, end=words[-1].end)
                )
    return sorted(kept, key=lambda s: s.words[0].start)
