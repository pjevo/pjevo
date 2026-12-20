"""Build seekable, sample-aligned Opus renditions of a published FLAC version."""

import asyncio
import struct

from mutagen.ogg import OggPage
import soundfile as sf

from workers.transfer import check

RATE = 48_000
FIRST = 72_000
SECTION = 192_000
PACKET = 960  # libopus 20 ms frames
TIERS = ("low", "high")
MIX = ("instrumental", "backing", "lead")
EXTRAS = ("harmony", "doubles")


def slots(inputs):
    if set(inputs) == {"original"}:
        return ("original",)
    split = "harmony" in inputs
    check(set(inputs) == set(MIX + EXTRAS if split else MIX))
    return ("original", "karaoke", "guide", "instrumental", "lead", "backing") + (EXTRAS if split else ())


def arguments(slot, single, frames, *, high_only=False):
    # Render Original from the published stems, including any repairs.
    sources = (slot,) if single or slot in MIX + EXTRAS else MIX[:2] if slot == "karaoke" else MIX
    args = ["-xerror"]
    for name in sources:
        args.extend(("-protocol_whitelist", "file", "-format_whitelist", "flac",
                     "-threads", "1", "-i", name + ".flac"))
    graph = "".join(f"[{i}:a:0]" for i in range(len(sources)))
    if len(sources) > 1:
        weights = "1 1 0.25" if slot == "guide" else " ".join(["1"] * len(sources))
        graph += f"amix=inputs={len(sources)}:normalize=0:weights={weights},"
    graph += f"aresample={RATE},apad=pad_len=1,atrim=end_sample={frames}"
    graph += "[high]" if high_only else ",asplit=2[low][high]"
    args.extend(("-filter_complex", graph))
    vocal = slot in ("lead", "backing", *EXTRAS)
    for tier, bitrate in zip(TIERS, (48, 64) if vocal else (96, 128)):
        if high_only and tier == "low":
            continue
        args.extend(("-map", f"[{tier}]", "-map_metadata", "-1", "-ac", "2",
                     "-c:a", "libopus", "-frame_duration", "20", "-vbr", "constrained",
                     "-b:a", f"{bitrate}k", "-f", "ogg", f"{slot}.{tier}.ogg"))
    return args


def pack(source, output, frames):
    """Repage a continuous encode without re-encoding overlapping packets."""
    with source.open("rb") as stream:
        head, tags = OggPage(stream), OggPage(stream)
        check(head.packets[0].startswith(b"OpusHead\x01\x02") and tags.packets[0].startswith(b"OpusTags"))
        skip, = struct.unpack_from("<H", head.packets[0], 10)
        pages = [OggPage(stream)]
        while not pages[-1].last:
            pages.append(OggPage(stream))
        check(pages[-1].position == frames + skip)
        packets = OggPage.to_packets(pages, strict=True)
        check(len(packets) == (frames + skip + PACKET - 1) // PACKET)

    sizes = []
    offset = output.tell()
    start = 0
    while start < frames:
        stop = min(frames, start + SECTION if start else FIRST)
        # All starts (including decoder history) are packet-aligned. Keep
        # OpusHead's encoder delay and trim the last page to the exact sample.
        begin = max(0, start - 4 * PACKET)
        end = min(frames, stop + PACKET)
        first = begin // PACKET
        limit = (end + skip + PACKET - 1) // PACKET
        before = output.tell()
        output.write(head.write())
        output.write(tags.write())
        # 40 packets fit in one page even at Opus's 1275 byte maximum.
        for seq, i in enumerate(range(first, limit, 40), 2):
            page = OggPage()
            page.serial, page.sequence = head.serial, seq
            j = min(limit, i + 40)
            page.packets = packets[i:j]
            page.last = j == limit
            page.position = end - begin + skip if page.last else (j - first) * PACKET
            output.write(page.write())
        sizes.append(output.tell() - before)
        start = stop
    return dict(offset=offset, sizes=sizes)


def frame_count(folder, inputs):
    lengths = set()
    for name in inputs:
        path = folder / (name + ".flac")
        check(path.is_file() and not path.is_symlink())
        audio = sf.info(path)
        check(audio.format == "FLAC" and 0 < audio.duration <= 1200 and audio.channels in (1, 2))
        lengths.add((audio.frames, audio.samplerate))
    check(len(lengths) == 1)
    samples, rate = lengths.pop()
    frames = (samples * RATE + rate // 2) // rate
    check(frames > 0)
    return frames


async def recording(folder, codec):
    """Unmodified review recording, distinct from the repaired three-way mix."""
    frames = frame_count(folder, ("original",))
    await codec(folder, *arguments("original", True, frames, high_only=True))
    source = folder / "original.high.ogg"
    with (folder / "recording").open("xb") as output:
        index = await asyncio.to_thread(pack, source, output, frames)
    source.unlink()
    return frames, index


async def encode(folder, inputs, codec):
    names = slots(inputs)
    frames = frame_count(folder, inputs)
    # Bound parallel encoders and keep raw PCM out of Python's heap.
    workers = asyncio.Semaphore(3)

    async def render(slot):
        async with workers:
            await codec(folder, *arguments(slot, len(names) == 1, frames))

    async with asyncio.TaskGroup() as group:
        for name in names:
            group.create_task(render(name))

    manifest = dict(v=1, frames=frames)
    for tier in TIERS:
        manifest[tier] = {}
        with (folder / tier).open("xb") as output:
            for name in names:
                source = folder / f"{name}.{tier}.ogg"
                manifest[tier][name] = await asyncio.to_thread(pack, source, output, frames)
                source.unlink()
    return manifest
