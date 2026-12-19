"""Align existing catalog text to local vocals. No transcription or network calls."""

import json
import os
import re
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.ndimage import uniform_filter1d
from scipy.signal import resample_poly
from transcribe import TURBO_LABEL, require_turbo
from whisper_runtime import run_whisper

RATE = 16000
HOP = RATE // 100
MIN_WORD = 0.045
MAX_WINDOW = 29.8


def vocals(lead, backing, duration):
    """Read synchronized local stems without holding a full stereo recording in RAM."""
    with sf.SoundFile(lead) as a, sf.SoundFile(backing) as b:
        if not (
            a.samplerate == b.samplerate == 44100
            and 0 < duration <= 1200
            and a.frames == b.frames
            and abs(a.frames / 44100 - duration) < 0.1
            and a.channels == b.channels == 2
        ):
            raise ValueError("Mismatched vocal tracks")
        out = []
        for block in a.blocks(blocksize=441000, dtype="float32"):
            wave = block + 0.55 * b.read(len(block), dtype="float32")
            out.append(resample_poly(wave.mean(axis=1), 160, 441))
    result = np.concatenate(out)
    if not np.all(np.isfinite(result)):
        raise ValueError("Non-finite samples")
    return result


def loudness(audio):
    frames = audio[: len(audio) // HOP * HOP].reshape(-1, HOP)
    return 10 * np.log10(1e-10 + uniform_filter1d(np.mean(frames**2, axis=1), size=4))


def active_region(levels, start, end, size, floor):
    # Catalog timing may hold the final line through the entire instrumental break.
    # Respect its outer limits, but don't include that rest in the alignment.
    left = round(start * 100)
    db = levels[left : round(end * 100)]
    if len(db) < 10:
        return None
    peak = np.percentile(db, 93)
    if peak < floor:
        return None
    live = db > max(floor, peak - 17)
    frames = np.flatnonzero(uniform_filter1d(live.astype(float), size=7) > 0.55)
    if not len(frames):
        return None
    first = max(start, (left + frames[0] - 4) / 100)
    last = min(end, (left + frames[-1] + 8) / 100)
    # A catalog line can include several sung phrases. Keep sustained
    # continuations within a plausible line, but exclude isolated pickups
    # and vocal bleed during a long instrumental outro.
    for gap in np.flatnonzero(np.diff(frames) > 145):
        stop = (left + frames[gap] + 8) / 100
        resume = (left + frames[gap + 1] - 4) / 100
        if stop - first < max(0.55, 0.14 * size):
            continue
        if (
            size < 2
            or resume - stop > 4
            or last - first > min(MAX_WINDOW, max(7, 2.4 * size + 1))
            or last - resume < 0.55
            or np.count_nonzero(frames[gap + 1 :] < frames[gap + 1] + 100) < 20
        ):
            last = min(last, stop)
            break
    if not max(0.12, MIN_WORD * size) < last - first <= MAX_WINDOW:
        return None
    return float(first), float(last)


def language_for(text, net, wave):
    if lang := os.getenv("PJEVO_WHISPER_LANGUAGE"):
        return lang
    if re.search("[ćđ]|[čšž].*[čšž]", text.casefold()):
        return "hr"
    if re.search("[ђћљњџј]", text.casefold()):
        return "sr"
    return net.detect_language(audio=wave[: RATE * 26])[0]


def alignment(net, tokenizer, clip, words, width=7, min_frames=0):
    # Feed the exact reference to the existing model's cross-attention aligner.
    # Tracking token counts here keeps apostrophes, punctuation and diacritics
    # attached to the original words, regardless of Whisper's own segmentation.
    from faster_whisper.audio import pad_or_trim

    lengths = []
    tokens = []
    for word in words:
        encoded = tokenizer.encode(" " + word)
        if not encoded or max(encoded) >= tokenizer.eot:
            return None
        lengths.append(len(encoded))
        tokens.extend(encoded)
    if len(tokens) > 430:
        return None
    mel = net.feature_extractor(clip, padding=0)
    frames = mel.shape[-1]
    if not 10 <= frames <= 3000:
        return None
    # This encoder accepts short even-length inputs, so avoid padding each
    # line out to a 30-second window. A retry may add a little trailing silence.
    encoded = net.encode(pad_or_trim(mel, length=max(min_frames, frames + frames % 2)))
    match = net.model.align(
        encoded, tokenizer.sot_sequence, [tokens], frames, median_filter_width=width
    )[0]
    if not match.alignments:
        return None
    tokens_at, frames_at = np.asarray(match.alignments).T
    jumps = frames_at[np.r_[True, np.diff(tokens_at) != 0]]
    if len(jumps) != len(tokens) + 1:
        return None
    return jumps[np.cumsum(lengths)[:-1]] / net.tokens_per_second


def locate(net, tok, wave, words, start, stop):
    if len(words) == 1:
        return []
    lo, hi = round(start * RATE), round(stop * RATE)
    marks = alignment(net, tok, wave[lo:hi], words)
    if marks is None:
        return None

    # For dense passages, try a wider listening window when the model bunches
    # several words together. Only use it if the starts still fit this line.
    def score(times):
        widths = np.diff(np.r_[0, times, stop - start])
        return np.maximum(0.09 - widths, 0).sum()

    if score(marks) > 0.03 and stop - start < 6.5:
        padded = alignment(net, tok, wave[lo:hi], words, min_frames=650)
        if padded is not None and score(padded) < score(marks):
            marks = padded
    if score(marks) > 0.03 and stop - start < 29:
        earlier = max(0, lo - 4800)
        retry = alignment(net, tok, wave[earlier : hi + 4800], words, 3)
        if retry is not None:
            retry = retry - (lo - earlier) / RATE
            if (
                score(retry) < score(marks)
                and retry[0] > 0
                and retry[-1] < stop - start
            ):
                marks = retry
    return marks


def phrase_pauses(levels, start, end):
    """Interior rests between sustained phrases, with short consonant margins."""
    left = round(start * 100)
    db = levels[left : round(end * 100)]
    if len(db) < 90:
        return
    live = db > max(-60, np.percentile(db, 93) - 18)
    frames = np.flatnonzero(uniform_filter1d(live.astype(float), size=7) > 0.55)
    for i in np.flatnonzero(np.diff(frames) > 53):
        before, after = frames[i], frames[i + 1]
        if (
            np.count_nonzero(live[max(0, before - 60) : before + 1]) >= 14
            and np.count_nonzero(live[after : after + 61]) >= 14
        ):
            yield (left + before + 8) / 100, (left + after - 4) / 100


def split_pauses(boundaries, levels):
    # Attention supplies a shared boundary between each pair of words.
    # A pause needs TWO timestamps: stop filling the preceding word, then
    # leave the next one unlit until singing actually resumes.
    starts, ends = boundaries[:-1].copy(), boundaries[1:].copy()
    if len(starts) < 2:
        return starts, ends
    previous = 0
    for leave, enter in phrase_pauses(levels, starts[0], ends[-1]):
        choices = [
            i
            for i in range(previous + 1, len(starts))
            if leave - 0.65 <= starts[i] <= enter + 0.25
            and leave - starts[i - 1] >= MIN_WORD
            and ends[i] - enter >= MIN_WORD
        ]
        if choices:
            # Whisper usually places the next word at the preceding release.
            i = min(choices, key=lambda k: abs(leave - starts[k]))
            ends[i - 1], starts[i] = leave, enter
            previous = i
    return starts, ends


def intervals(start, end, marks, levels):
    # Project nearly coincident word starts onto a valid sequence. If the
    # attention path collapses, leave the original catalog line intact.
    boundaries = np.r_[start, start + np.asarray(marks, dtype=float), end]
    lengths = np.diff(boundaries)
    if (
        not np.all(np.isfinite(lengths))
        or np.any(lengths < 0)
        or np.count_nonzero(lengths < 0.02) > max(1, len(lengths) // 3)
    ):
        return None
    if end - start <= MIN_WORD * len(lengths):
        return None
    for i in range(1, len(boundaries) - 1):
        low = boundaries[i - 1] + MIN_WORD
        high = end - (len(lengths) - i) * MIN_WORD
        boundaries[i] = min(high, max(low, boundaries[i]))
    spans = []
    for a, b in zip(*split_pauses(boundaries, levels)):
        if b - a > 0.38:
            # Remove silence inside the line without stealing a held syllable.
            left = round(a * 100)
            db = levels[left : round(b * 100)]
            if len(db):
                sounding = np.flatnonzero(db > max(-60, np.percentile(db, 90) - 23))
                if len(sounding):
                    enter = (left + sounding[0] - 3) / 100
                    leave = (left + sounding[-1] + 5) / 100
                    if enter - a > 0.14 and enter < b - 0.08:
                        a = enter
                    if b - leave > 0.18 and leave > a + 0.08:
                        b = leave
        spans.append((round(float(a), 3), round(float(b), 3)))
    return spans


def align(data, wave, net):
    from faster_whisper.tokenizer import Tokenizer

    lines = data["lyrics"]
    lang = language_for(" ".join(line["text"] for line in lines), net, wave)
    tok = Tokenizer(net.hf_tokenizer, True, "transcribe", lang)
    levels = loudness(wave)
    floor = max(-60, np.percentile(levels, 88) - 32)
    result = []
    for i, line in enumerate(lines):
        result.append(line)
        words = line["text"].split()
        if (
            line.get("words")
            or not words
            or len(words) > 120
            or not any(c.isalnum() for c in line["text"])
        ):
            continue
        end = min(line["end"], data["duration"])
        if i + 1 < len(lines):
            end = min(end, lines[i + 1]["start"])
        region = active_region(levels, line["start"], end, len(words), floor)
        if not region:
            continue
        start, stop = region
        marks = locate(net, tok, wave, words, start, stop)
        if marks is None:
            continue
        spans = intervals(start, stop, marks, levels)
        if not spans or len(words) != len(spans):
            continue
        timed = [{"text": w, "start": a, "end": b} for w, (a, b) in zip(words, spans)]
        result[-1] = dict(
            line, start=timed[0]["start"], end=timed[-1]["end"], words=timed
        )
    return result


def main():
    data = json.load(sys.stdin)
    wave = vocals(Path(sys.argv[1]), Path(sys.argv[2]), data["duration"])
    result = run_whisper(require_turbo(), lambda net: align(data, wave, net))
    print(
        json.dumps(
            {"lyrics": result, "model": TURBO_LABEL},
            ensure_ascii=False,
            allow_nan=False,
        )
    )


if __name__ == "__main__":
    main()
