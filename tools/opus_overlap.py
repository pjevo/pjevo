"""Offline storage experiment. Nothing here is loaded by the player or processor.

From the repo root, with the processor Python environment and FFmpeg on PATH:
  python -B -m tools.opus_overlap                           # 180 s split + edge cases
  python -B -m tools.opus_overlap --browser chromium        # also compare PCM + latency
  python -B -m tools.opus_overlap --seconds 12 --unsplit   # fast smoke check

Override FFmpeg with --ffmpeg PATH. Node is required. The optional browser
run uses a local Playwright install in web/ or PLAYWRIGHT (an absolute path
to its JS entry point). All samples and packs live in a temporary directory.
"""
import argparse
import base64
import gzip
import io
import json
from pathlib import Path
import platform
import struct
import subprocess
from tempfile import TemporaryDirectory
import time

from mutagen.ogg import OggPage
import numpy as np
import soundfile as sf

from workers import opus


def synthesize(directory, names, samples, rate):
    """Repeatable pitched phrases, stereo detail, sparse backing and rests."""
    rng = np.random.default_rng(42)
    scale = np.array([0, 3, 5, 7, 10, 7, 5, 3, 0, 5, 2, 9])
    files = {name: sf.SoundFile(directory / (name + ".flac"), "w", rate, 2, subtype="PCM_24")
             for name in names}
    try:
        for i in range(0, samples, rate):
            t = np.arange(i, min(samples, i + rate)) / rate
            beat = t * 2.2
            envelope = np.sin(np.pi * (beat % 1)) ** .5
            note = 220 * 2 ** (scale[np.floor(beat).astype(int) % len(scale)] / 12)
            phase = np.pi * 2 * ((beat % 1) / 2.2 * note + .07 * np.sin(31 * t))
            noise = rng.normal(0, 1, (len(t), 2))
            lead = (.19 * np.sin(phase) + .05 * np.sin(phase * 2)) * envelope * (t % 9 < 7)
            harmony = .11 * np.sin(phase * 1.5) * envelope * (t % 13 > 5)
            doubles = .08 * np.sin(phase * 1.002) * envelope * (t % 11 > 7)
            bass = .15 * np.sin(phase / 2) * envelope + .18 * np.sin(330 * t) * np.exp(-9 * (beat % 1))
            instrumental = bass[:, None] + noise * (.006 + .12 * np.exp(-12 * ((2 * beat) % 1)))[:, None]
            channels = {"instrumental": instrumental}
            for k, signal in [("lead", lead), ("harmony", harmony), ("doubles", doubles)]:
                channels[k] = signal[:, None] * [1, .95] + noise * (signal != 0)[:, None] * .001
            channels["backing"] = channels["harmony"] + channels["doubles"]
            for name, file in files.items():
                file.write(channels[name])
    finally:
        for file in files.values():
            file.close()


def overlapping(path, output, frames):
    """Store each Opus packet once, preceded by its Ogg lacing bytes.

    sizes[i] runs to the next start, including that next section's preroll
    in the next block. tail[i] extends this read through its own lookahead.
    The original two metadata pages travel once in the track manifest.
    """
    data = path.read_bytes()
    with io.BytesIO(data) as stream:
        head, tags = OggPage(stream), OggPage(stream)
        if hasattr(opus, "_parse"):
            # Charge both layouts for the same input integrity checks.
            head, packets = opus._parse(data, frames)
        else:
            pages = [OggPage(stream)]
            while not pages[-1].last:
                pages.append(OggPage(stream))
            packets = OggPage.to_packets(pages, strict=True)
    skip, = struct.unpack_from("<H", head.packets[0], 10)
    offsets = [output.tell()]
    for packet in packets:
        count, rest = divmod(len(packet), 255)
        output.write(b"\xff" * count + bytes([rest]) + packet)
        offsets.append(output.tell())
    starts, ends, payload, legacy = [], [], 0, 0
    legacy_header = len(head.write() + tags.write())
    start = 0
    while start < frames:
        stop = min(frames, start + (opus.SECTION if start else opus.FIRST))
        first = max(0, start // opus.PACKET - 4)
        limit = (min(frames, stop + opus.PACKET) + skip + opus.PACKET - 1) // opus.PACKET
        starts.append(offsets[first])
        ends.append(offsets[limit])
        payload += sum(map(len, packets[first:limit]))
        # Deployed e9a216b used original metadata + 40 packets per page.
        legacy += legacy_header + 27 * ((limit - first + 39) // 40) + offsets[limit] - offsets[first]
        start = stop
    starts.append(offsets[-1])
    if hasattr(opus, "TAGS"):
        tags.packets = [opus.TAGS]
    entry = {
        "offset": starts[0],
        "header": base64.b64encode(head.write() + tags.write()).decode(),
        "sizes": [b - a for a, b in zip(starts, starts[1:])],
        "tail": [end - following for end, following in zip(ends, starts[1:])],
    }
    assert entry["tail"][-1] == 0 and min(entry["tail"]) >= 0
    return entry, payload - sum(map(len, packets)), legacy


def fixture(directory, ffmpeg, inputs):
    frames = opus.frame_count(directory, inputs)
    names = opus.slots(inputs)
    baseline = dict(v=1, frames=frames)
    candidate = dict(v=2, frames=frames)
    for name in names:
        subprocess.run([ffmpeg, "-nostdin", "-loglevel", "error", *opus.arguments(name, len(names) == 1, frames)],
                       cwd=directory, check=True)
    redundant = legacy_total = 0
    timings = {"v1": 0.0, "candidate": 0.0}
    for tier in opus.TIERS:
        baseline[tier], candidate[tier] = {}, {}
        old, new = io.BytesIO(), io.BytesIO()
        for name in names:
            path = directory / f"{name}.{tier}.ogg"
            t = time.perf_counter()
            baseline[tier][name] = opus.pack(path, old, frames)
            timings["v1"] += time.perf_counter() - t
            t = time.perf_counter()
            candidate[tier][name], duplicate, legacy = overlapping(path, new, frames)
            timings["candidate"] += time.perf_counter() - t
            redundant += duplicate
            legacy_total += legacy
        (directory / (tier + ".v1")).write_bytes(old.getbuffer())
        (directory / (tier + ".candidate")).write_bytes(new.getbuffer())
    for name, data in [("v1", baseline), ("candidate", candidate)]:
        (directory / (name + ".json")).write_text(json.dumps(data, separators=(",", ":")))
    return baseline, candidate, redundant, timings, legacy_total


def metrics(root, old, new, duplicate, timings, legacy):
    def measure(a, b):
        stored = sum(a["sizes"])
        unique = sum(b["sizes"])
        independent = unique + sum(b["tail"])
        return dict(v1=stored, candidate=unique, independentRanges=independent,
                    savedPct=round(100 * (stored - unique) / stored, 3),
                    independentSavedPct=round(100 * (stored - independent) / stored, 3),
                    openingV1=a["sizes"][0], openingCandidate=b["sizes"][0] + b["tail"][0])

    def aggregate(index):
        return {key: [n for tier in opus.TIERS for x in index[tier].values() for n in x.get(key, [])]
                for key in ["sizes", "tail"]}

    def index_bytes(kind):
        data = (root / (kind + ".json")).read_bytes()
        return dict(raw=len(data), gzip=len(gzip.compress(data, mtime=0)))

    manifest = {k: index_bytes(k) for k in ["v1", "candidate"]}
    extra = manifest["candidate"]["gzip"] - manifest["v1"]["gzip"]

    def playback(a, b):
        # A cold track pays for the whole manifest. Positive means fewer
        # bytes transferred. Three whole windows span up to 9.5 seconds.
        budgets = {}
        for label, count in (("opening", 1), ("firstThree", 3), ("entire", len(a["sizes"]))):
            v1 = sum(a["sizes"][:count])
            body = sum(b["sizes"][:count])
            tail = b["tail"][:count]
            budgets[label] = dict(independent=v1 - body - sum(tail) - extra,
                                  sequential=v1 - body - tail[-1] - extra)
        return {**measure(a, b), "savedBytesIncludingGzipIndex": budgets}

    total = measure(aggregate(old), aggregate(new))
    total.pop("openingV1")
    total.pop("openingCandidate")
    total.update(legacy40PacketBytes=legacy, savedVsLegacyPct=round(100 * (1 - total["candidate"] / legacy), 3))
    return dict(seconds=old["frames"] / opus.RATE, total=total, duplicateOpusBytes=duplicate,
                packingMs={k: round(v * 1000, 1) for k, v in timings.items()},
                manifest=manifest,
                karaoke={tier: playback(old[tier]["karaoke"], new[tier]["karaoke"]) for tier in opus.TIERS})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--seconds", type=float, default=180.013)
    parser.add_argument("--unsplit", action="store_true")
    parser.add_argument("--browser", choices=["chromium", "webkit", "firefox"])
    options = parser.parse_args()
    if not 6 <= options.seconds <= 1200:
        parser.error("--seconds must be in [6, 1200]")
    version = subprocess.check_output([options.ffmpeg, "-version"], text=True).splitlines()[0]
    with TemporaryDirectory(prefix="opus-overlap-") as work:
        root = Path(work)
        song = root / "song"
        song.mkdir()
        names = opus.MIX if options.unsplit else opus.MIX + opus.EXTRAS
        synthesize(song, names, round(options.seconds * 44100), 44100)
        report = metrics(song, *fixture(song, options.ffmpeg, names))
        # One-packet tails, an exact boundary, a final range entirely in the
        # previous lookahead and silence with tiny packet lengths.
        for samples in (960, opus.FIRST, opus.FIRST + 1, opus.FIRST + opus.SECTION + 1):
            case = root / str(samples)
            case.mkdir()
            sf.write(case / "original.flac", np.zeros((samples, 2)), opus.RATE, subtype="PCM_24")
            fixture(case, options.ffmpeg, ("original",))
        result = subprocess.check_output(
            ["node", str(Path(__file__).with_suffix(".mjs")), work, options.browser or ""], text=True)
        print(json.dumps({"ffmpeg": version, "python": platform.python_version(),
                          "slots": len(opus.slots(names)), **report, **json.loads(result)}, indent=2))


if __name__ == "__main__":
    main()
