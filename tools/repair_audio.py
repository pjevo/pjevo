"""Generate candidate karaoke stems locally. No writes to the source recording."""

import math
import os
import re
import subprocess
import sys
from contextlib import ExitStack, contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.parse import urlsplit

import numpy as np
import soundfile as sf
from repair import progress

RATE = 44100
STEMS = ("lead", "backing", "instrumental")
N = 2048
HOP = N // 4
BLOCK = HOP * 128
WINDOW = np.hanning(N + 1)[:-1].astype(np.float32)
# Taper away the bass and upper air where stereo placement is a poor cue.
BAND = np.interp(
    np.fft.rfftfreq(N, 1 / RATE), [0, 85, 180, 6800, 10500], [0, 0, 1, 1, 0]
).astype(np.float32)


def _spectrum(x):
    frames = np.lib.stride_tricks.sliding_window_view(x, N, axis=0)[::HOP]
    left, right = np.fft.rfft(frames * WINDOW, axis=-1).transpose(1, 0, 2)
    return (left + right) * 0.5, (left - right) * 0.5


def _synthesize(mid, side, size):
    # Four shifted Hann windows have a constant squared sum of 1.5.
    stereo = np.stack((mid + side, mid - side), axis=1)
    frames = np.fft.irfft(stereo, axis=-1) * (WINDOW / 1.5)
    y = np.zeros((size, 2), np.float32)
    for k in range(4):
        part = frames[k::4].transpose(0, 2, 1).reshape(-1, 2)
        y[k * HOP : k * HOP + len(part)] += part
    return y


def _smooth(mask):
    return (0.5 * mask[1:-1] + 0.25 * (mask[:-2] + mask[2:])) * BAND


def _adjust(lead, backing, music, reasons):
    """Apply reciprocal transfers, leaving phase and stereo balance intact."""
    lm, ls = _spectrum(lead)
    bm, bs = _spectrum(backing)
    power = np.abs(lm) ** 2
    zero = np.zeros_like(lm[1:-1])
    to_lead, to_back_mid, to_back_side, from_music = zero, zero, zero, zero
    if "lead_bleed" in reasons:

        def overlap(mid, side):
            # Require positive phase agreement, center placement and substantial
            # lead energy. Unrelated or backing-only notes should stay put.
            shared = np.maximum(0, (mid * lm.conj()).real)
            own = np.abs(mid) ** 2
            coherence = shared / np.sqrt((power + 1e-6) * (own + 1e-6))
            dominance = power / (power + own + 6 * np.abs(side) ** 2 + 1e-6)
            return _smooth(coherence * dominance) * mid[1:-1]

        to_lead = 0.68 * overlap(bm, bs)
        from_music = 0.28 * overlap(*_spectrum(music))
    if "backing" in reasons:
        # Keep the centered vocal. Restore the stereo image of wider notes,
        # including their mid component, to the harmony fader.
        side_power = np.abs(ls) ** 2
        wide = 0.60 * _smooth(side_power / (side_power + 0.5 * power + 1e-6))
        to_back_mid = wide * lm[1:-1]
        to_back_side = wide * ls[1:-1]
    moved = _synthesize(to_lead - to_back_mid, -to_back_side, len(lead) - 2 * HOP)
    a = lead[HOP:-HOP] + moved
    if "lead_bleed" in reasons:
        a += _synthesize(from_music, zero, len(moved))
    return a, backing[HOP:-HOP] - moved


@contextmanager
def _separator_log(report):
    """Forward only known devices and the two measured window counters."""
    if os.getenv("PJEVO_REPAIR_PROGRESS") != "1":
        yield subprocess.PIPE
        return

    def consume(stream):
        for line in stream:
            marker = line.rstrip(b"\r\n")
            if marker in (b"pjevo-device split cpu", b"pjevo-device split coreml"):
                try:
                    print(marker.decode("ascii"), file=sys.stderr, flush=True)
                except OSError:
                    pass  # Keep draining the separator if telemetry closes.
                continue
            match = re.fullmatch(rb"(voc|kara) (\d{1,6})/(\d{1,6})\s*", line)
            if not match:
                continue
            done, total = int(match[2]), int(match[3])
            if 0 < done <= total:
                start = 6 if match[1] == b"voc" else 48
                report(start + 42 * done / total, "separate")

    # Drain while subprocess.run enforces its normal timeout. Closing the
    # parent's writer on every exit delivers EOF even on launch failure.
    reader, writer = os.pipe()
    with os.fdopen(reader, "rb") as stream:
        thread = Thread(target=consume, args=(stream,))
        with os.fdopen(writer, "wb") as sink:
            thread.start()
            try:
                yield sink
            finally:
                sink.close()
                thread.join()


def _alternate(original, start, stop, tmp, stack, report):
    # Invert polarity and move the model's chunk boundaries. Undo BOTH before
    # averaging. The archived original already includes the common import gain.
    shift = 5501
    source = tmp / "shifted.wav"
    with sf.SoundFile(source, "w", RATE, 2, subtype="FLOAT") as dst:
        dst.write(np.zeros((shift, 2), np.float32))
        original.seek(start)
        for block in original.blocks(
            blocksize=BLOCK, frames=stop - start, dtype="float32"
        ):
            dst.write(-block)
    binary = os.getenv("PJEVO_SPLIT", "separator/target/release/pjevo-split")
    env = dict(os.environ, PJEVO_THREADS="4")
    with _separator_log(report) as log:
        subprocess.run(
            [binary, source, tmp],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=log,
            check=True,
            timeout=1800,
        )
    estimates = []
    for stem in STEMS[:2]:
        stream = stack.enter_context(sf.SoundFile(tmp / (stem + ".wav")))
        _validate(stream, stop - start + shift)
        estimates.append(stream)
    return estimates, shift - start


def _validate(stream, frames):
    if (stream.samplerate, stream.channels, stream.frames) != (
        RATE,
        2,
        frames,
    ) or not frames:
        raise ValueError("Expected synchronized 44.1 kHz stereo stems.")


def _pcm24(original, lead, backing):
    # Allocate integer headroom for the remaining stems before rounding.
    # This keeps the decoded three-way sum sample-exact even near full scale.
    scale = 1 << 23
    limit = scale - 1
    remaining = np.rint(original.astype(np.float64) * scale)
    if np.max(np.abs(remaining)) > scale:
        raise ValueError("Recording exceeds the supported FLAC range.")
    for available, signal in ((2 * limit, lead), (limit, backing)):
        if not np.isfinite(signal).all():
            raise ValueError("Non-finite audio in repair.")
        q = np.clip(np.rint(signal * scale), -limit, limit)
        q = np.clip(q, remaining - available, remaining + available)
        remaining -= q
        yield (q.astype(np.int32) << 8)
    yield (remaining.astype(np.int32) << 8)


def _read(stream, start, end):
    stream.seek(start)
    block = stream.read(end - start, dtype="float32")
    if len(block) != end - start or not np.isfinite(block).all():
        raise ValueError("Invalid or truncated recording.")
    return block


def repair_audio(song, reasons, folder, output, position=None):
    """Create one candidate, optionally centered on a reported playback time."""
    steps = {
        "lead_bleed": "filtered centered vocal overlap",
        "backing": "moved wider vocal detail to backing",
        "artifacts": "blended a second, polarity-inverted separation",
    }
    selected = [k for k in steps if k in reasons]
    if not selected:
        return {"summary": "No mix repair requested."}
    report = progress("audio")
    report(2, "read")
    folder, output = Path(folder).resolve(), Path(output).resolve()
    if output == folder:
        raise ValueError("Use a separate candidate directory.")
    output.mkdir(parents=True, exist_ok=True)
    names = {stem: stem + ".flac" for stem in STEMS}
    with TemporaryDirectory(dir=output) as temp, ExitStack() as stack:
        tmp = Path(temp)
        inputs = []
        for stem in ("original", *STEMS):
            basename = Path(urlsplit(song["audio"][stem]).path).name
            path = (folder / basename).resolve()
            if path.parent != folder:
                raise ValueError("Stem outside song directory.")
            stream = stack.enter_context(sf.SoundFile(path))
            inputs.append(stream)
            _validate(stream, inputs[0].frames)
        length = inputs[0].frames
        start, stop = 0, length
        if position is not None:
            if not math.isfinite(position) or not 0 <= position <= length / RATE + 0.05:
                raise ValueError("Playback position outside recording.")
            center = round(position * RATE)
            start, stop = max(0, center - 10 * RATE), min(length, center + 10 * RATE)
        doubles = []
        if position is not None and selected == ["lead_bleed"]:
            from vocal_doubles import detect, reroute

            report(5, "doubles")
            doubles = detect(inputs[1], inputs[2], position)
        if "artifacts" in selected:
            report(6, "separate")
            context = 7 * RATE
            alt, offset = _alternate(
                inputs[0],
                max(0, start - context),
                min(length, stop + context),
                tmp,
                stack,
                report,
            )
        writers = [
            stack.enter_context(
                sf.SoundFile(tmp / name, "w", RATE, 2, subtype="PCM_24")
            )
            for name in names.values()
        ]
        changed = False
        base = 91 if "artifacts" in selected else 10
        for i in range(0, length, BLOCK):
            report(base + (98 - base) * i / length, "remix")
            j = min(i + BLOCK, length)
            lo, hi = max(0, i - 2 * N), min(length, j + 2 * N)
            original, lead, backing, music = [_read(f, lo, hi) for f in inputs]
            sl = slice(i - lo, j - lo)
            a, b = lead[sl], backing[sl]
            if doubles:
                if any(
                    lo_sample < j and hi_sample > i for lo_sample, hi_sample in doubles
                ):
                    a, b = reroute(a, b, i, doubles)
                    changed |= bool(np.any(a != lead[sl]))
                # Leave the instrumental and the rest of the track sample-identical.
                for writer, samples in zip(writers, (a, b, music[sl])):
                    writer.write(samples)
                continue
            if j > start and i < stop:
                new_a, new_b = lead.copy(), backing.copy()
                if "artifacts" in selected:
                    for current, model in zip((new_a, new_b), alt):
                        current[:] = 0.55 * current - 0.45 * _read(
                            model, lo + offset, hi + offset
                        )
                    music = original - new_a - new_b
                if "lead_bleed" in selected or "backing" in selected:
                    pad = ((lo - i + 2 * N, j + 2 * N - hi), (0, 0))
                    adjusted = _adjust(
                        *(np.pad(x, pad) for x in (new_a, new_b, music)), selected
                    )
                    # Avoid imposing the spectrum of the zero padding on sudden
                    # starts or cuts. Only taper the spectral transfer, not audio.
                    frames = np.arange(i, j)
                    edge = np.minimum(frames, length - 1 - frames)
                    weight = np.sin(np.minimum(edge / 1024, 1) * np.pi / 2) ** 2
                    weight = weight.astype(np.float32)[:, None]
                    cut = 2 * N - HOP
                    new_a, new_b = (
                        x[sl] + (y[cut : cut + j - i] - x[sl]) * weight
                        for x, y in zip((new_a, new_b), adjusted)
                    )
                else:
                    new_a, new_b = new_a[sl], new_b[sl]
                fade = 1
                if position is not None:
                    distance = np.abs(np.arange(i, j) - center) / RATE
                    fade = 0.5 + 0.5 * np.cos(np.pi * np.clip((distance - 8) / 2, 0, 1))
                    fade = fade.astype(np.float32)[:, None]
                da, db = (new_a - a) * fade, (new_b - b) * fade
                changed |= bool(np.max(np.abs(da)) > 2e-6 or np.max(np.abs(db)) > 2e-6)
                a, b = a + da, b + db
            for writer, samples in zip(writers, _pcm24(original[sl], a, b)):
                writer.write(samples)
        report(98, "save")
        stack.close()
        if not changed:
            return {
                "summary": "No measurable change to the vocal mix. Kept the existing stems."
            }
        for name in names.values():
            (tmp / name).replace(output / name)
    if doubles:

        def clock(n):
            seconds = round(n / RATE)
            return f"{seconds // 60}:{seconds % 60:02d}"

        spans = ", ".join(f"{clock(lo)}–{clock(hi)}" for lo, hi in doubles)
        return {
            "summary": f"Possible vocal doubles at {spans}. This version moves most of the doubled voice to the lead control and leaves the instrumental untouched.",
            "audio": names,
        }
    where = f" near {position:.1f}s" if position is not None else ""
    changes = ", ".join(steps[k] for k in selected)
    return {
        "summary": f"Updated the mix{where}. {changes[:1].upper()}{changes[1:]}.",
        "audio": names,
    }
