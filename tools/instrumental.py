"""Conservative instrumental detection from the existing vocal separation."""

import json
from pathlib import Path
import sys

import numpy as np
import soundfile as sf


def _power(track, frames, window):
    samples = track.read(frames, dtype="float32", always_2d=True)
    if len(samples) != frames:
        raise ValueError("Truncated stem")
    # Sum channel energies separately so opposite phases cannot cancel.
    np.square(samples, out=samples)
    step = window * track.channels
    power = np.add.reduceat(samples.ravel(), np.arange(0, samples.size, step), dtype="float64")
    if not np.isfinite(power).all():
        raise ValueError("Invalid stem data")
    return power / step


def _detect(mix, lead, backing):
    rate = mix.samplerate
    if mix.channels not in (1, 2) or not 8000 <= rate <= 96000:
        return False
    if any(
        f.samplerate != rate or f.frames != mix.frames or f.channels != mix.channels
        for f in (lead, backing)
    ):
        return False

    window = rate // 10
    active = 0
    music = vocals = peak = 0.0
    for offset in range(0, mix.frames, window * 40):
        frames = min(window * 40, mix.frames - offset)
        original = _power(mix, frames, window)
        voices = _power(lead, frames, window) + _power(backing, frames, window)
        # A single 100 ms response anywhere can disqualify the recording.
        # Ignore separation noise below -60 dBFS in pauses.
        if np.any(voices >= np.maximum(original * 1e-3, 1e-6)):
            return False
        active += np.count_nonzero(original >= 1e-5)
        music += original.sum()
        vocals += voices.sum()
        peak = max(peak, voices.max())

    # Require five audible seconds, less than -40 dB of total vocal energy
    # and no vocal burst within 30 dB of the recording's mean power.
    return bool(
        active >= 50
        and vocals < music * 1e-4
        and peak < music * window / mix.frames * 1e-3
    )


def is_instrumental(folder: Path) -> bool:
    """Return true only for strong evidence. Otherwise keep normal processing."""
    suffix = "wav" if (folder / "original.wav").exists() else "flac"
    try:
        with (
            sf.SoundFile(folder / f"original.{suffix}") as mix,
            sf.SoundFile(folder / f"lead.{suffix}") as lead,
            sf.SoundFile(folder / f"backing.{suffix}") as backing,
        ):
            return _detect(mix, lead, backing)
    except (OSError, ValueError, sf.SoundFileError):
        return False


if __name__ == "__main__":
    print(json.dumps(is_instrumental(Path(sys.argv[1]))))
