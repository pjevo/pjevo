"""Prepare seekable MP3 fallback audio and prove which native FLACs can be rebuilt."""
import asyncio
import hashlib
import os
from pathlib import Path
from tempfile import TemporaryDirectory

import soundfile as sf

from workers.transfer import check

STEMS = ("original", "lead", "backing", "instrumental")
SPLIT = ("harmony", "doubles")
RATE = 48_000
FRAME = 1152
FRAME_BYTES = 384
BLOCK = 8 * 1024**2


def _names(slots):
    names = tuple(slots)
    check(names and len(set(names)) == len(names) and set(names) <= set(STEMS + SPLIT))
    return names


def digests(path):
    """Same boundaries as processor/v2 multipart uploads, including a short final chunk."""
    check(path.is_file() and not path.is_symlink())
    with path.open("rb") as file:
        result = [hashlib.sha256(chunk).hexdigest() for chunk in iter(lambda: file.read(BLOCK), b"")]
    check(result)
    return result


def _verify_mp3(path, report, frames):
    # LAME writes one extra frame for delay (1105 samples) and final padding.
    count = (frames + FRAME - 1) // FRAME + 1
    check(path.stat().st_size == count * FRAME_BYTES)
    with path.open("rb") as file:
        for _ in range(count):
            data = file.read(FRAME_BYTES)
            # MPEG-1 Layer III, 128k, 48 kHz, no CRC or frame padding,
            # stereo or joint stereo. No references to a prior bit reservoir.
            check(len(data) == FRAME_BYTES and data[:3] == b"\xff\xfb\x94" and data[3] < 128)
            check(data[4] == 0 and data[5] < 128)
    # Decode independently with FFmpeg. Count actual PCM samples without
    # retaining hundreds of megabytes of decoded stereo audio.
    with report.open() as file:
        samples = sum(int(row.split(",")[3]) for row in file if not row.startswith("#"))
    check(samples == count * FRAME)


async def encode(folder, slots, codec):
    """Write one independently range-decodable <slot>.mp3 per FLAC. Return unpadded frames."""
    names = _names(slots)
    lengths = set()
    for name in names:
        path = folder / (name + ".flac")
        check(path.is_file() and not path.is_symlink())
        audio = sf.info(path)
        check(audio.format == "FLAC" and audio.channels == 2 and 0 < audio.duration <= 1200)
        lengths.add((audio.frames, audio.samplerate))
    check(len(lengths) == 1)
    samples, rate = lengths.pop()
    frames = (samples * RATE + rate // 2) // rate
    check(frames > 0)
    limit = asyncio.Semaphore(3)

    async def render(name):
        async with limit:
            target = name + ".mp3"
            report = name + ".crc"
            await codec(work, "-xerror", "-format_whitelist", "flac", "-i", "../" + name + ".flac",
                        "-map", "0:a:0", "-map_metadata", "-1",
                        "-af", f"aresample={RATE},apad=pad_len=1,atrim=end_sample={frames}",
                        "-ac", "2", "-ar", str(RATE), "-c:a", "libmp3lame", "-b:a", "128k",
                        "-reservoir", "0", "-write_xing", "0", "-id3v2_version", "0",
                        "-write_id3v1", "0", "-f", "mp3", target)
            await codec(work, "-xerror", "-format_whitelist", "mp3", "-i", target,
                        "-map", "0:a:0", "-f", "framecrc", report)
            await asyncio.to_thread(_verify_mp3, work / target, work / report, frames)

    with TemporaryDirectory(dir=folder) as root:
        work = Path(root)
        async with asyncio.TaskGroup() as group:
            for name in names:
                group.create_task(render(name))
        for name in names:
            os.link(work / (name + ".mp3"), folder / (name + ".mp3"))
    return frames


async def decode_source(folder, codec, formats):
    await codec(folder, "-format_whitelist", formats, "-threads", "1", "-i", "source",
                "-t", "1201", "-vn", "-map", "0:a:0", "-map_metadata", "-1", "-ac", "2",
                "-ar", "44100", "-c:a", "pcm_f32le", "original.wav")
    duration = sf.info(folder / "original.wav").duration
    check(0 < duration <= 1200)
    return duration


async def encode_stem(folder, name, codec):
    check(name in STEMS)
    await codec(folder, "-i", name + ".wav", "-filter:a", "volume=0.70",
                "-c:a", "flac", "-sample_fmt", "s32", "-compression_level", "3",
                name + ".flac")
    return folder / (name + ".flac")


async def rebuild(attempt, folder, slots, expected=None):
    """Recreate native, unrepaired outputs from a retained source in isolation.

    When checking an archive, pass the exact chunk lists. A differing model,
    encoder or repaired version must never be treated as an equivalent copy.
    """
    from workers import native

    names = _names(slots)
    source = folder / "source"
    check(source.is_file() and not source.is_symlink())
    split = bool(set(names).intersection(SPLIT))
    with TemporaryDirectory(dir=folder) as root:
        work = Path(root)
        os.link(source, work / "source")
        await decode_source(work, native.codec, native.FORMATS)
        if set(names) != {"original"}:
            await attempt.infer("split", work, work, {}, ["original.wav"])
        paths = {}
        for name in STEMS:
            if name in names or (split and name in ("lead", "backing")):
                paths[name] = await encode_stem(work, name, native.codec)
            (work / (name + ".wav")).unlink(missing_ok=True)
        if split:
            out = work / "result"
            out.mkdir()
            await attempt.infer("parts", work, out, {"task": "parts"}, ["lead.flac", "backing.flac"])
            paths.update(harmony=out / "backing.flac", doubles=out / "doubles.flac")
            if expected is None:
                # Detection can change with the model. Omit absent candidates
                # from the proof so the lease fetches and retains their FLACs.
                names = tuple(k for k in names if k not in SPLIT or paths[k].is_file())
        hashes = {name: await asyncio.to_thread(digests, paths[name]) for name in names}
        check(expected is None or hashes == expected)
        for name in names:
            os.link(paths[name], folder / (name + ".flac"))
        return hashes
