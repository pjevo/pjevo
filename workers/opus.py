"""Build seekable, sample-aligned Opus renditions of a published FLAC version."""

import asyncio
import io
import os
import struct
from tempfile import NamedTemporaryFile

from mutagen.ogg import OggPage, error as OggError
import soundfile as sf

from workers.transfer import check

RATE = 48_000
FIRST = 72_000
SECTION = 192_000
PACKET = 960  # libopus 20 ms frames
TIERS = ("low", "high")
MIX = ("instrumental", "backing", "lead")
EXTRAS = ("harmony", "doubles")
TAGS = b"OpusTags" + bytes(8)  # Empty vendor and zero comments.
# Samples per frame for the 32 Opus TOC configurations at the 48 kHz clock.
FRAME_SAMPLES = (480, 960, 1920, 2880) * 3 + (480, 960) * 2 + (120, 240, 480, 960) * 4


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


def _windows(frames):
    """First packet and decoded sample count including history and crossfade."""
    check(type(frames) is int and 0 < frames <= RATE * 1200)
    start = 0
    while start < frames:
        stop = min(frames, start + SECTION if start else FIRST)
        begin = max(0, start - 4 * PACKET)
        end = min(frames, stop + PACKET)
        yield begin // PACKET, end - begin
        start = stop


def _skip(head):
    check(len(head.packets) == 1)
    header = head.packets[0]
    check(len(header) == 19 and header.startswith(b"OpusHead\x01\x02") and header[18] == 0)
    skip, = struct.unpack_from("<H", header, 10)
    check(skip < PACKET)
    return skip


def _check_tags(tags):
    # These packs were generated with metadata disabled. Strip only the
    # encoder label. Never discard unknown comments such as a gain adjustment.
    check(len(tags) >= 16 and tags.startswith(b"OpusTags"))
    vendor, = struct.unpack_from("<I", tags, 8)
    count, = struct.unpack_from("<I", tags, 12 + vendor)
    pos = 16 + vendor
    for _ in range(count):
        length, = struct.unpack_from("<I", tags, pos)
        pos += 4
        check(tags[pos:pos + length].lower().startswith(b"encoder="))
        pos += length
    check(pos == len(tags))


def _packet_samples(packet):
    check(0 < len(packet) <= 1275)
    toc = packet[0]
    code = toc & 3
    check(code < 2 or len(packet) >= 2)
    count = 1 if code == 0 else 2 if code < 3 else packet[1] & 63
    return FRAME_SAMPLES[toc >> 3] * count


def _parse(data, frames):
    """Validate one complete, unchained stereo stream from this encoder."""
    stream = io.BytesIO(data)

    def read(seq):
        page = OggPage(stream)
        # Mutagen parses lacing but doesn't check the Ogg checksum.
        flags = 2 if seq == 0 else 4 if seq >= 2 and page.last else 0
        check(page.complete and page.packets and page.sequence == seq
              and data[page.offset + 5] == flags and page.write() == data[page.offset:stream.tell()])
        return page

    try:
        head, tags = read(0), read(1)
        check(head.position == tags.position == 0 and tags.serial == head.serial and len(tags.packets) == 1)
        final = frames + _skip(head)
        _check_tags(tags.packets[0])
        packets = []
        seq = 2
        while True:
            page = read(seq)
            check(page.serial == head.serial and all(_packet_samples(p) == PACKET for p in page.packets))
            packets.extend(page.packets)
            if page.last:
                check(stream.tell() == len(data) and page.position == final
                      and (len(packets) - 1) * PACKET < final <= len(packets) * PACKET)
                return head, packets
            check(page.position == len(packets) * PACKET < final)
            seq += 1
    except (OggError, EOFError, struct.error) as error:
        raise ValueError("Invalid Opus stream") from error


def _section(head, packets, frames):
    """Preserve whole Opus packets and trim only the final granule."""
    final = frames + _skip(head)
    check((len(packets) - 1) * PACKET < final <= len(packets) * PACKET)
    page = OggPage()
    page.serial, page.sequence, page.packets = head.serial, 1, [TAGS]
    data = [head.write(), page.write()]
    start = 0
    while start < len(packets):
        end = start
        segments = 0
        while end < len(packets):
            # A multiple of 255 bytes still needs a terminating zero lace.
            segments += len(packets[end]) // 255 + 1
            if segments > 255:
                break
            end += 1
        check(end > start)
        # Give the software decoder a prior granule to distinguish pre-skip
        # from final padding, even on a short or silent last section.
        if not start and end == len(packets) and end > 1:
            end //= 2
        page.sequence += 1
        page.packets = packets[start:end]
        page.last = end == len(packets)
        page.position = final if page.last else end * PACKET
        data.append(page.write())
        start = end
    return b"".join(data)


def pack(source, output, frames):
    """Repage a continuous encode without re-encoding overlapping packets."""
    check(source.is_file() and not source.is_symlink() and source.stat().st_size <= 32 * 1024**2)
    head, packets = _parse(source.read_bytes(), frames)
    skip = _skip(head)
    sizes = []
    offset = output.tell()
    for first, length in _windows(frames):
        count = (length + skip + PACKET - 1) // PACKET
        sizes.append(output.write(_section(head, packets[first:first + count], length)))
    return dict(offset=offset, sizes=sizes)


def _layout(path, index, frames):
    """Validate a whole tier before opening any output or trusting byte ranges."""
    windows = list(_windows(frames))
    check(path.is_file() and not path.is_symlink() and type(index) is dict)
    check(set(index) in ({"original"}, set(slots(MIX)), set(slots(MIX + EXTRAS))))
    for entry in index.values():
        check(type(entry) is dict and set(entry) == {"offset", "sizes"}
              and type(entry["offset"]) is int and type(entry["sizes"]) is list
              and len(entry["sizes"]) == len(windows)
              and all(type(n) is int and 0 < n <= 512 * 1024 for n in entry["sizes"]))
    order = sorted(index, key=lambda name: index[name]["offset"])
    size = 0
    for name in order:
        check(index[name]["offset"] == size)
        size += sum(index[name]["sizes"])
    check(size == path.stat().st_size)
    return order, windows


def _sections(stream, entry, windows):
    stream.seek(entry["offset"])
    previous = None
    for (first, length), size in zip(windows, entry["sizes"], strict=True):
        data = stream.read(size)
        check(len(data) == size)
        head, packets = _parse(data, length)
        if previous is not None:
            prior, header, prior_packets = previous
            overlap = prior_packets[first - prior:]
            check(header == head.packets and overlap and overlap == packets[:len(overlap)])
        previous = first, head.packets, packets
        yield head, packets, length


def repack(source, target, index, frames):
    """Stage a lossless V1 tier. Return its index, or None without creating a larger/equal target."""
    order, windows = _layout(source, index, frames)
    result = {}
    with source.open("rb") as stream, NamedTemporaryFile(dir=target.parent) as output:
        for name in order:
            sizes = []
            result[name] = dict(offset=output.tell(), sizes=sizes)
            for head, packets, length in _sections(stream, index[name], windows):
                sizes.append(output.write(_section(head, packets, length)))
        if output.tell() >= source.stat().st_size:
            return None
        output.flush()
        os.link(output.name, target)  # Publish only a complete file and never clobber an existing tier.
    return result


def same_audio(first, second, first_index, second_index, frames):
    """Compare every named section's OpusHead, exact timing and encoded packets."""
    order, windows = _layout(first, first_index, frames)
    _layout(second, second_index, frames)
    if first_index.keys() != second_index.keys():
        return False
    with first.open("rb") as left, second.open("rb") as right:
        for name in order:
            a = _sections(left, first_index[name], windows)
            b = _sections(right, second_index[name], windows)
            for (head, packets, _), (other, audio, _) in zip(a, b, strict=True):
                if head.packets != other.packets or packets != audio:
                    return False
    return True


def verify_repack(source, target, before, after, frames):
    """Independently verify the newly stored bytes, including overlap and final trimming."""
    check(target.stat().st_size < source.stat().st_size)
    check(same_audio(source, target, before, after, frames))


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
