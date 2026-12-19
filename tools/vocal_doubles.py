"""Detect and separate likely stereo vocal doubles. No speaker identification."""

from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import soundfile as sf
from scipy.ndimage import gaussian_filter1d, maximum_filter1d, uniform_filter1d

# 20 ms frames, a 50 Hz frequency grid at the stem sample rate.
RATE = 44100
FRAME = RATE // 50
WINDOW = np.hanning(FRAME).astype("float32")


def _features(stream, start, frames):
    stream.seek(start * FRAME)
    energy, width, spectra = [], [], []
    for chunk in stream.blocks(
        blocksize=FRAME * 250, frames=frames * FRAME, dtype="float32"
    ):
        y = chunk.reshape(-1, FRAME, 2)
        bins = np.fft.rfft(y * WINDOW[None, :, None], axis=1)[:, 3:140]
        power = (np.abs(bins) ** 2).mean(axis=-1)
        total = power.sum(axis=-1)
        side = (np.abs(bins[:, :, 0] - bins[:, :, 1]) ** 2).sum(axis=-1) / 4
        # Power in both channels also captures wide doubles which cancel in mono.
        energy.append(10 * np.log10(1e-8 + total / (FRAME**2 * 0.1875)))
        width.append(side / (total + 1e-8))
        spectra.append(np.sqrt(power / (total[:, None] + 1e-8)))
    return tuple(np.concatenate(items) for items in (energy, width, spectra))


def _runs(mask):
    return np.flatnonzero(np.diff(np.r_[False, mask, False])).reshape(-1, 2)


def _mean(values, frames):
    return uniform_filter1d(values.astype(float), frames, mode="constant")


def detect(lead, backing, position):
    """Return pairs of sample offsets only for phrases adjoining the report.

    This is a conservative mix suggestion. Genuine harmonies can follow the same
    rhythm, so require a wide, sustained, similarly loud layer with synchronous
    syllables and above-chance spectral overlap. Never change an import by default.
    """
    anchor = round(position * 50)
    start = max(0, anchor - 1500)
    count = min(lead.frames // FRAME, anchor + 1500) - start
    possible = _candidates(lead, backing, start, count)
    if not any(i - 100 <= anchor <= j + 100 for i, j in possible):
        return []
    # Include the following or preceding phrase across a short musical break.
    linked = [(i, j) for i, j in possible if i - 100 <= anchor <= j + 100]
    return [
        (i * FRAME, j * FRAME)
        for i, j in possible
        if any(i <= end + 150 and j >= begin - 150 for begin, end in linked)
    ]


def _candidates(lead, backing, start, count):
    """Sustained shared syllable timing above the time-shifted spectral baseline."""
    if count < 200:
        return []
    a, _, x = _features(lead, start, count)
    b, width, y = _features(backing, start, count)
    level = np.percentile(a, 90)
    if level < -48:
        return []
    active = (a > level - 20) & (b > level - 21)
    a, b = np.maximum(a - level, -20), np.maximum(b - level, -21)
    shared = (_mean(active, 48) > 0.74) & (_mean(b - a, 48) > -8) & (_mean(b, 48) > -15)
    possible = []
    for i, j in _runs(shared):
        if j - i < 180 or np.mean(width[i:j]) < 0.16:
            continue
        if min(np.std(a[i:j]), np.std(b[i:j])) < 1:
            continue
        if np.corrcoef(a[i:j], b[i:j])[0, 1] < 0.28:
            continue
        # Compare with time-shuffled spectra from the same phrase. Continuous
        # pads and notes at the same pitch often score high even out of sync.
        scores = [
            np.mean(np.sum(np.roll(x[i:j], lag, axis=0) * y[i:j], axis=1))
            for lag in (0, -37, -22, 22, 37)
        ]
        if scores[0] - np.mean(scores[1:]) < 0.04:
            continue
        # Follow the syllables through the smoothing margin. Stop at a gap so
        # a solo pickup or backing response stays on its own fader.
        edges = _mean(active, 5) > 0.39
        lo, hi = i, j
        while lo > max(0, i - 23) and edges[lo - 1]:
            lo -= 1
        while hi < min(count, j + 23) and edges[hi]:
            hi += 1
        possible.append((int(start + lo), int(start + hi)))
    return possible


def reroute(lead, backing, offset, ranges):
    """Transfer a stereo double to lead with 140 ms ramps and 20 dB reduction.

    Apply identical integer deltas in opposite directions so the summed mix is
    unchanged even when the archived recording and the stem sum differ slightly.
    """
    time = offset + np.arange(len(lead))
    weight = np.zeros(len(time))
    for lo, hi in ranges:
        ramp = np.clip(np.minimum(time - lo, hi - time) / (0.14 * RATE), 0, 1)
        weight = np.maximum(weight, 0.45 * (1 - np.cos(np.pi * ramp)))
    scale = 1 << 23
    a = np.rint(lead.astype(np.float64) * scale)
    b = np.rint(backing.astype(np.float64) * scale)
    delta = np.clip(np.rint(weight[:, None] * b), -scale - a, scale - 1 - a)
    return (a + delta) / scale, (b - delta) / scale

# Use a longer (80 ms) window for resolving pitches than for finding phrases.
# The same real-valued mask on L and R preserves phase and stereo placement.
_N = FRAME * 4
_WINDOW = np.hanning(_N + 1)[:-1].astype(np.float32)
_BLOCK = 200
_MARGIN = 20
_SCALE = 1 << 23


def _read(stream, start, end):
    lo, hi = max(0, start), min(stream.frames, end)
    stream.seek(lo)
    data = stream.read(hi - lo, dtype="float32")
    if len(data) != hi - lo or not np.isfinite(data).all():
        raise ValueError("Invalid stem audio")
    return np.pad(data, ((lo - start, end - hi), (0, 0)))


def _windows(data, hop=FRAME):
    windows = np.lib.stride_tricks.sliding_window_view(data, _N, axis=0)[::hop]
    return np.fft.rfft(windows * _WINDOW, axis=-1)


def _magnitude(bins):
    return np.sqrt(np.mean(np.abs(bins) ** 2, axis=1))


def _unison(lead, backing, start, end):
    """Reject passages better explained by a consistent harmony interval."""
    # A slow scan suffices to test the pitch relationship of a whole phrase.
    def profile(stream):
        spectra = []
        for i in range(start, end, _BLOCK * FRAME):
            stop = min(end, i + _BLOCK * FRAME)
            frames = _read(stream, i - _N // 2, stop + _N // 2)
            spectra.append(_magnitude(_windows(frames, FRAME * 5)[:, :, :240]))
        return gaussian_filter1d(np.concatenate(spectra), .65, axis=1)

    a, b = profile(lead), profile(backing)

    def normalize(x):
        return x / np.sqrt(np.sum(x*x, axis=1, keepdims=True) + 1e-6)

    # Compare vocal partials between 125 Hz and 1.45 kHz, including octave
    # alternatives. Harmony-only passages often have correlated envelopes.
    indices = np.arange(10, 117)
    reference = normalize(a[:, indices])
    scores = {}
    for shift in range(-12, 13):
        freq = indices * 2 ** (shift / 12)
        i = freq.astype(int)
        interp = b[:, i] + (b[:, i+1] - b[:, i]) * (freq - i)
        scores[shift] = np.mean(np.sum(reference * normalize(interp), axis=1))
    same = scores[0]
    other = max(v for k, v in scores.items() if abs(k) >= 2)
    return same >= .20 and same >= .80 * other


def _mask(lead, backing):
    # A note may be slightly detuned or late. Give neighboring bins 40 ms of
    # tolerance, but keep the test relative to each backing note's own level.
    a, b = _magnitude(lead), _magnitude(backing)
    a[:, :5] = 0
    b[:, :5] = 0
    near = maximum_filter1d(maximum_filter1d(a, 3, axis=1), 5, axis=0)
    # A weak harmonic or FFT sidelobe is insufficient evidence on its own.
    threshold = .012 * b + .0018 * near.max(axis=1, keepdims=True) + .002
    support = near**2 / (near**2 + threshold**2)
    ea = np.sum(a*a, axis=1)
    eb = np.sum(b*b, axis=1)

    # A sustained note behind a changing lead can be a separate harmony.
    # Measure spectral stability over 420 ms. Keep its stereo image intact.
    average = uniform_filter1d(b, 21, axis=0)
    stability = average**2 / (uniform_filter1d(b**2, 21, axis=0) + 1e-6)
    weight = average / (average.max(axis=1, keepdims=True) + 1e-6)
    held = np.clip((stability - .88) / .075, 0, 1) * np.clip(weight / .25, 0, 1)
    support *= 1 - .95 * maximum_filter1d(held, 3, axis=1)

    # For nearly pure notes use a finer comparison. A broad tolerance would
    # swallow a nearby third or fifth even with a separate melody present.
    spread = np.sum(a, axis=1)**2 / (ea + 1e-6)
    tonal = np.clip((16 - uniform_filter1d(spread, 9)) / 9, 0, 1)[:, None]
    strict = a**2 / (a**2 + (.13*b + .016*a.max(axis=1, keepdims=True) + .002)**2)
    support = support * (1 - tonal) + strict * tonal
    support = gaussian_filter1d(support, .7, axis=1)
    support = gaussian_filter1d(support, .8, axis=0)

    # Test the syllable envelope and spectral similarity over a short context.
    cosine = np.sum(a*b, axis=1) / np.sqrt(ea*eb + 1e-10)
    together = np.clip((uniform_filter1d(cosine, 9) - .035) / .15, 0, 1)
    relative = 10 * np.log10((ea + 1e-7)/(eb + 1e-7))
    active = np.clip((maximum_filter1d(relative, 3) + 21) / 12, 0, 1)
    gate = gaussian_filter1d(active * together, .9, axis=0)
    return support * gate[:, None]


def _extract(lead, backing, size):
    a = _windows(lead)
    b = _windows(backing)
    # The squared sum of the four overlapping periodic Hann windows is 1.5.
    pieces = np.fft.irfft(b * _mask(a, b)[:, None, :], axis=-1) * (_WINDOW / 1.5)
    result = np.zeros_like(lead)
    for k in range(4):
        part = pieces[k::4].transpose(0, 2, 1).reshape(-1, 2)
        result[k*FRAME:k*FRAME+len(part)] += part
    left = _MARGIN * FRAME
    return result[left:left+size]


def _transfer(samples, proposal):
    # Allocate exact 24-bit values to both outputs. Constrain the transfer by
    # headroom in *both* stems so their sum remains exact at full scale.
    original = np.rint(samples.astype(np.float64) * _SCALE)
    if np.any(original < -_SCALE) or np.any(original >= _SCALE):
        raise ValueError("Backing stem exceeds 24-bit range")
    moved = np.clip(np.rint(proposal * _SCALE), -_SCALE, _SCALE-1)
    moved = np.clip(moved, original - (_SCALE-1), original + _SCALE)
    return (original - moved).astype(np.int32) << 8, moved.astype(np.int32) << 8


def split_doubles(lead: Path, backing: Path, output: Path) -> bool:
    """Write complementary backing and doubles FLACs in a separate directory.

    Return False without writing either file if evidence is insufficient. For
    PCM24 input, summing the decoded signals recovers each original sample.
    """
    output = Path(output)
    if any((output / name).resolve() in (Path(lead).resolve(), Path(backing).resolve())
           for name in ("backing.flac", "doubles.flac")):
        raise ValueError("Use a separate directory for the candidate stems")
    with sf.SoundFile(lead) as a, sf.SoundFile(backing) as b:
        if (a.frames != b.frames or any(f.samplerate != RATE or f.channels != 2 for f in (a, b))):
            raise ValueError("Expected synchronized 44.1 kHz stereo stems")
        ranges = [(i*FRAME, j*FRAME) for i, j in _candidates(a, b, 0, a.frames // FRAME)
                  if _unison(a, b, i*FRAME, j*FRAME)]
        if not ranges:
            return False
        output.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=output) as temp:
            names = ("backing.flac", "doubles.flac")
            paths = [Path(temp) / name for name in names]
            power = moved = 0.
            with (sf.SoundFile(paths[0], "w", RATE, 2, subtype="PCM_24") as residual,
                  sf.SoundFile(paths[1], "w", RATE, 2, subtype="PCM_24") as doubles):
                for i in range(0, a.frames, _BLOCK * FRAME):
                    j = min(a.frames, i + _BLOCK * FRAME)
                    samples = _read(b, i, j)
                    selected = [(s, e) for s, e in ranges if s < j and e > i]
                    if selected:
                        pad = _MARGIN * FRAME
                        track = _extract(_read(a, i-pad, j+pad), _read(b, i-pad, j+pad), j-i)
                        time = np.arange(i, j)
                        weight = np.zeros(j-i, np.float32)
                        for s, e in selected:
                            ramp = np.clip(np.minimum(time-s, e-time) / (.10*RATE), 0, 1)
                            weight = np.maximum(weight, .5 - .5*np.cos(np.pi*ramp))
                        track = track * weight[:, None]
                        power += np.sum(samples**2 * weight[:, None])
                        moved += np.sum(track**2)
                    else:
                        track = np.zeros_like(samples)
                    r, m = _transfer(samples, track)
                    residual.write(r)
                    doubles.write(m)
            if moved < .05 * power or moved < 1e-5:
                return False
            for path in paths:
                path.replace(output / path.name)
    return True
