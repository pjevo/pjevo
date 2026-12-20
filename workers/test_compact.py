"""Verify MP3 range boundaries and offline FLAC reconstruction with real codecs."""
import hashlib
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, Mock

import numpy as np
import soundfile as sf

from workers import compact, native


class Compact(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.folder = Path(root.name)
        self.original = self.folder / "original.flac"
        self.source = self.folder / "source"
        self.attempt = native.Attempt(Mock(), {}, dict(id="1" * 32, attempt="2" * 32))
        self.attempt.infer = AsyncMock(side_effect=self.separate)

    @staticmethod
    async def separate(role, folder, out, body, names):
        # Stand in for model inference only. Exercise native PCM decoding,
        # stem normalization, both backing outputs and the entire hash path.
        if role == "split":
            y, rate = sf.read(folder / "original.wav")
            for name, gain in (("lead", .125), ("backing", .25), ("instrumental", .625)):
                sf.write(out / (name + ".wav"), y * gain, rate, subtype="FLOAT")
        elif role == "parts":
            y, rate = sf.read(folder / "backing.flac")
            sf.write(out / "backing.flac", y * .75, rate, subtype="PCM_24")
            sf.write(out / "doubles.flac", y * .25, rate, subtype="PCM_24")
        else:
            raise AssertionError("Unexpected model")

    def test_hashes_follow_upload_boundaries(self):
        self.assertEqual(native.BLOCK, 8 * 1024**2)
        block = bytes(native.BLOCK)
        self.source.write_bytes(block + b"tail")
        self.assertEqual(compact.digests(self.source),
                         [hashlib.sha256(data).hexdigest() for data in (block, b"tail")])
        self.source.write_bytes(block)
        self.assertEqual(compact.digests(self.source), [hashlib.sha256(block).hexdigest()])
        self.source.write_bytes(b"")
        with self.assertRaises(ValueError):
            compact.digests(self.source)

    async def test_invalid_claims_and_misaligned_inputs(self):
        self.source.write_bytes(b"source")
        sf.write(self.original, np.zeros((5000, 2)), 44100)
        sf.write(self.folder / "lead.flac", np.zeros((4999, 2)), 44100)
        (self.folder / "backing.flac").symlink_to(self.original)
        for invalid in ([], ["../lead"], ["source"], ["original", "original"]):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                await compact.rebuild(self.attempt, self.folder, invalid)
        codec = AsyncMock()
        for invalid in (["../lead"], ["original", "lead"], ["backing"]):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                await compact.encode(self.folder, invalid, codec)
        codec.assert_not_awaited()
        self.attempt.infer.assert_not_awaited()

    def test_rejects_reservoir_and_missing_decoded_samples(self):
        target = self.folder / "track.mp3"
        report = self.folder / "track.crc"
        frame = b"\xff\xfb\x94\x44" + bytes(380)
        target.write_bytes(frame * 2)
        report.write_text("0,0,0,1152,4608,0\n")
        with self.assertRaises(ValueError):
            compact._verify_mp3(target, report, 1152)
        report.write_text(report.read_text() * 2)
        compact._verify_mp3(target, report, 1152)
        target.write_bytes(frame + frame[:5] + b"\x80" + frame[6:])
        with self.assertRaises(ValueError):
            compact._verify_mp3(target, report, 1152)

    @unittest.skipUnless(shutil.which("ffmpeg"), "Requires ffmpeg with libmp3lame")
    async def test_mp3_padding_exact_frame_edges(self):
        for n in (1151, 1152, 1153):
            sf.write(self.original, np.zeros((n, 2)), 48000, subtype="PCM_24")
            frames = await compact.encode(self.folder, ["original"], native.codec)
            self.assertEqual(frames, n)
            target = self.folder / "original.mp3"
            self.assertEqual(target.stat().st_size, 768 if n <= 1152 else 1152)
            target.unlink()

    @unittest.skipUnless(shutil.which("ffmpeg"), "Requires ffmpeg")
    async def test_rebuild_original_only_never_overwrites_or_publishes_mismatch(self):
        sf.write(self.source, np.ones((44100, 2)) * .5, 44100, format="WAV")
        source_hash = compact.digests(self.source)
        hashes = await compact.rebuild(self.attempt, self.folder, ["original"])
        self.assertEqual(hashes, {"original": compact.digests(self.original)})
        samples, rate = sf.read(self.original)
        self.assertEqual(rate, 44100)
        np.testing.assert_allclose(samples, .35, atol=2e-7)
        self.original.unlink()
        with self.assertRaises(ValueError):
            await compact.rebuild(self.attempt, self.folder, ["original"], {"original": ["0" * 64]})
        self.assertEqual(list(self.folder.iterdir()), [self.source])
        self.original.write_bytes(b"archive")
        with self.assertRaises(FileExistsError):
            await compact.rebuild(self.attempt, self.folder, ["original"], hashes)
        self.assertEqual(self.original.read_bytes(), b"archive")
        self.assertEqual(compact.digests(self.source), source_hash)
        self.attempt.infer.assert_not_awaited()

    @unittest.skipUnless(shutil.which("ffmpeg"), "Requires ffmpeg with libmp3lame")
    async def test_rebuild_split_and_decode_seeking_into_fallback(self):
        t = 2 * np.pi * 233 * np.arange(112001) / 44100
        sf.write(self.source, .25 * np.column_stack((np.sin(t), np.cos(t))),
                 44100, format="FLAC", subtype="PCM_24")
        slots = compact.STEMS + compact.SPLIT
        hashes = await compact.rebuild(self.attempt, self.folder, slots)
        self.assertEqual(set(hashes), set(slots))
        self.assertEqual(len({h[0] for h in hashes.values()}), len(slots))
        self.assertEqual([call.args[0] for call in self.attempt.infer.await_args_list],
                         ["split", "parts"])
        with TemporaryDirectory() as tmp:
            check = Path(tmp)
            shutil.copyfile(self.source, check / "source")
            reproduced = await compact.rebuild(self.attempt, check, slots, expected=hashes)
            self.assertEqual(reproduced, hashes)
            self.assertEqual({name: compact.digests(check / (name + ".flac")) for name in slots}, hashes)
        frames = await compact.encode(self.folder, slots, native.codec)
        self.assertEqual(frames, round(len(t) * 48000 / 44100))
        for name in slots:
            size = (self.folder / (name + ".mp3")).stat().st_size
            self.assertEqual(size, ((frames + 1151) // 1152 + 1) * 384)
        data = (self.folder / "original.mp3").read_bytes()
        # A late range needs synthesis history but no earlier compressed bytes.
        raw = subprocess.check_output(
            ["ffmpeg", "-v", "error", "-xerror", "-f", "mp3", "-i", "-", "-f", "f32le", "-"],
            input=data[40 * 384:70 * 384],
        )
        y = np.frombuffer(raw, "<f4").reshape(-1, 2)
        self.assertEqual(y.shape, (30 * 1152, 2))
        times = (np.arange(2 * 1152, len(y)) + 40 * 1152 - 1105) * 2 * np.pi * 233 / 48000
        signal = np.column_stack((np.sin(times), np.cos(times)))
        self.assertGreater(np.corrcoef(y[2 * 1152:].ravel(), signal.ravel())[0, 1], .998)

    @unittest.skipUnless(shutil.which("ffmpeg"), "Requires ffmpeg")
    async def test_missing_doubles_omitted_from_proof_but_required_for_checked_restore(self):
        async def no_doubles(role, *args):
            if role == "split":
                await self.separate(role, *args)

        self.attempt.infer.side_effect = no_doubles
        sf.write(self.source, np.zeros((44100, 2)), 44100, format="WAV")
        slots = compact.STEMS + compact.SPLIT
        with self.assertRaises(ValueError):
            await compact.rebuild(self.attempt, self.folder, slots, expected=dict.fromkeys(slots, ["0" * 64]))
        self.assertEqual(list(self.folder.iterdir()), [self.source])
        hashes = await compact.rebuild(self.attempt, self.folder, slots)
        self.assertEqual(set(hashes), set(compact.STEMS))
        self.assertEqual(set(p.stem for p in self.folder.glob("*.flac")), set(compact.STEMS))
