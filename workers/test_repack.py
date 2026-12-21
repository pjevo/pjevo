"""Verify packet identity independently of Ogg page boundaries and serial numbers."""

import io
from pathlib import Path
import shutil
import struct
from tempfile import TemporaryDirectory
import unittest

from mutagen.ogg import OggPage
import numpy as np
import soundfile as sf

from workers import native, opus


def pages(data):
    reader = io.BytesIO(data)
    result = []
    while reader.tell() < len(data):
        result.append(OggPage(reader))
    return result


def rendered(stream):
    return b"".join(page.write() for page in stream)


def header():
    page = OggPage()
    page.first = True
    page.packets = [b"OpusHead\x01\x02" + struct.pack("<HIhB", 312, 48000, 0, 0)]
    return page


def silence(length=3):
    if length == 3:
        return b"\xfc\xff\xfe"
    # One padded 20 ms frame with an exact multiple-of-255 payload.
    extra = length // 255 - 1
    return b"\xff\x41" + b"\xff" * extra + b"\xfa\xff\xfe" + bytes(250 + extra * 254)


def legacy(head, tags, packets, frames):
    # Original 40-packet pages, including tails with only one audio page.
    parts = []
    for start, stop in ((0, 72000), (72000, 264000), (264000, frames)):
        if start >= frames:
            break
        begin = max(0, start - 3840)
        end = min(frames, stop + 960)
        group = packets[begin // 960:(end + 312 + 959) // 960]
        stream = [head, tags]
        for i in range(0, len(group), 40):
            page = OggPage()
            page.sequence, page.serial = len(stream), head.serial
            page.packets = group[i:i + 40]
            page.last = i + 40 >= len(group)
            page.position = end - begin + 312 if page.last else (i + 40) * 960
            stream.append(page)
        parts.append(rendered(stream))
    return parts


def tier(path, tracks):
    index = {}
    with path.open("wb") as stream:
        for name, sections in tracks.items():
            index[name] = dict(offset=stream.tell(), sizes=[stream.write(data) for data in sections])
    return index


class Repack(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.source = self.root / "source"
        self.target = self.root / "target"
        self.tags = OggPage()
        self.tags.sequence = 1
        self.tags.packets = [b"OpusTags" + struct.pack("<I", 40) + b"x" * 40 + bytes(4)]
        self.old = legacy(header(), self.tags, [silence()] * 276, 264001)

    @unittest.skipUnless(shutil.which("ffmpeg"), "Requires ffmpeg with libopus")
    async def test_real_legacy_packets_pcm_and_new_encode_match(self):
        frames = 264001  # Last section has one audible sample plus 80 ms of history.
        t = 2 * np.pi * 317 * np.arange(frames) / 48000
        sf.write(self.root / "original.flac", .1 * np.column_stack((np.sin(t), np.cos(t))),
                 48000, subtype="PCM_24")
        await native.codec(self.root, *opus.arguments("original", True, frames))
        for quality in opus.TIERS:
            path = self.root / f"original.{quality}.ogg"
            head, tags, *audio = pages(path.read_bytes())
            old = legacy(head, tags, OggPage.to_packets(audio, strict=True), frames)
            before = tier(self.source, {"original": old})
            dest = self.root / quality
            after = opus.repack(self.source, dest, before, frames)
            self.assertLess(dest.stat().st_size, self.source.stat().st_size)
            opus.verify_repack(self.source, dest, before, after, frames)
            encoded = io.BytesIO()
            self.assertEqual(opus.pack(path, encoded, frames), after["original"])
            self.assertEqual(encoded.getvalue(), dest.read_bytes())
            stream = io.BytesIO(encoded.getvalue())
            for prior, size, samples in zip(old, after["original"]["sizes"], (72960, 195841, 3841), strict=True):
                compact = stream.read(size)
                new = pages(compact)
                self.assertEqual(new[0].write(), head.write())
                self.assertEqual(new[1].packets, [b"OpusTags" + bytes(8)])
                self.assertEqual(len(new), 4)
                self.assertEqual(new[-1].position, samples + 312)
                self.assertEqual(OggPage.to_packets(pages(prior)[2:], strict=True),
                                 OggPage.to_packets(new[2:], strict=True))
                y, rate = sf.read(io.BytesIO(compact))
                self.assertEqual((rate, y.shape), (48000, (samples, 2)))
                np.testing.assert_array_equal(y, sf.read(io.BytesIO(prior))[0])
            self.assertIsNone(opus.repack(dest, self.target, after, frames))
            self.assertFalse(self.target.exists())

    def test_exact_lacing_limits_and_short_final_packets(self):
        for packets, frames, sizes in [
                ([silence()], 1, [1]),
                ([silence()] * 2, 649, [1, 1]),
                ([silence(255)] * 127 + [silence()] * 79, 196800, [128, 78]),
                ([silence(255)] * 50 + [silence()] * 156, 196800, [205, 1]),
                ([silence(1275)] * 206, 196800, [42, 42, 42, 42, 38])]:
            with self.subTest(sizes=sizes):
                data = opus._section(header(), packets, frames)
                audio = pages(data)[2:]
                self.assertEqual([len(page.packets) for page in audio], sizes)
                self.assertTrue(all(page.complete and not page.continued for page in audio))
                self.assertEqual(OggPage.to_packets(audio, strict=True), packets)
                self.assertEqual(audio[-1].position, frames + 312)
                self.assertEqual(sf.read(io.BytesIO(data))[0].shape, (frames, 2))

    def test_named_slots_and_metadata_across_versions(self):
        for inputs in (opus.MIX, opus.MIX + opus.EXTRAS):
            tracks = dict.fromkeys(opus.slots(inputs), self.old)
            tracks["lead"] = legacy(header(), self.tags, [silence(255)] * 276, 264001)
            before = tier(self.source, tracks)
            other = {}
            for key, sections in reversed(tracks.items()):
                other[key] = []
                for data in sections:
                    stream = pages(data)
                    for page in stream:
                        page.serial = 93
                    stream[1].packets = [opus.TAGS]
                    other[key].append(rendered(stream))
            after = tier(self.target, other)
            self.assertTrue(opus.same_audio(self.source, self.target, before, after, 264001))
            after["lead"], after["backing"] = after["backing"], after["lead"]
            self.assertFalse(opus.same_audio(self.source, self.target, before, after, 264001))
            with self.assertRaises(ValueError):
                opus.verify_repack(self.source, self.target, before, after, 264001)

    def test_correct_checksums_do_not_hide_different_packets_or_header_gain(self):
        before = tier(self.source, {"original": self.old})
        after = opus.repack(self.source, self.target, before, 264001)
        first = after["original"]["sizes"][0]
        data = self.target.read_bytes()
        for field in ("gain", "packet"):
            stream = pages(data[:first])
            if field == "gain":
                # Change output gain identically across all three sections.
                offset, parts = 0, []
                for size in after["original"]["sizes"]:
                    section = pages(data[offset:offset + size])
                    section[0].packets[0] = section[0].packets[0][:16] + b"\x01\0\0"
                    parts.append(rendered(section))
                    offset += size
                changed = b"".join(parts)
            else:
                # A valid mono silence packet instead of stereo. Same length and duration.
                stream[2].packets[2] = b"\xf8\xff\xfe"
                changed = rendered(stream) + data[first:]
            self.target.write_bytes(changed)
            self.assertFalse(opus.same_audio(self.source, self.target, before, after, 264001))
            with self.assertRaises(ValueError):
                opus.verify_repack(self.source, self.target, before, after, 264001)

    def test_corruption_and_wrong_granules_are_rejected_before_publication(self):
        for bad in ("crc", "trailing", "truncated", "sequence", "time", "trim", "serial",
                    "flags", "duration", "tags", "gain", "overlap"):
            sections = list(self.old)
            stream = pages(sections[-1])
            if bad == "crc":
                sections[-1] = sections[-1][:-1] + b"\0"
            elif bad == "trailing":
                sections[-1] += b"\0"
            elif bad == "truncated":
                sections[-1] = sections[-1][:-1]
            elif bad == "time":
                first = pages(sections[0])
                first[2].position += 1
                sections[0] = rendered(first)
            else:
                if bad == "sequence":
                    stream[-1].sequence += 1
                elif bad == "trim":
                    stream[-1].position -= 1
                elif bad == "serial":
                    stream[-1].serial += 1
                elif bad == "flags":
                    stream[-1].last = False
                elif bad == "duration":
                    stream[-1].packets[-1] = b"\xf4\xff\xfe"  # 10 ms
                elif bad == "tags":
                    stream[1].packets = [b"OpusTags" + bytes(4) + b"\xff" * 4]
                elif bad == "gain":
                    tag = b"R128_TRACK_GAIN=200"
                    stream[1].packets = [b"OpusTags" + struct.pack("<III", 0, 1, len(tag)) + tag]
                elif bad == "overlap":
                    stream[-1].packets[0] = silence(255)
                sections[-1] = rendered(stream)
            before = tier(self.source, {"original": sections})
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                opus.repack(self.source, self.target, before, 264001)
            self.assertEqual(list(self.root.iterdir()), [self.source])

    def test_invalid_layout_and_no_clobber(self):
        before = tier(self.source, {"original": self.old})
        sizes = before["original"]["sizes"]
        for entry in (None, {}, dict(offset=False, sizes=sizes), dict(offset=0, sizes=sizes[:-1]),
                      dict(offset=0, sizes=[True, *sizes[1:]]), dict(offset=1, sizes=sizes),
                      dict(offset=0, sizes=[sizes[0] + 1, sizes[1] - 1, sizes[2]])):
            with self.subTest(entry=entry), self.assertRaises(ValueError):
                opus.repack(self.source, self.target, {"original": entry}, 264001)
            self.assertFalse(self.target.exists())
        self.target.write_bytes(b"existing")
        with self.assertRaises(FileExistsError):
            opus.repack(self.source, self.target, before, 264001)
        self.assertEqual(self.target.read_bytes(), b"existing")
