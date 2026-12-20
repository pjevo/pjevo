"""Use the processor's real codecs and an in-memory lease, without touching the service."""

import io
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, Mock, patch

import numpy as np
import soundfile as sf

from workers import backfill, native, opus


class OpusDelivery(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.client = Mock(post=AsyncMock())
        self.job = dict(id="1" * 32, attempt="2" * 32, opus=1, inputs={"original": 10})
        self.attempt = native.Attempt(self.client, {}, self.job)

    async def test_background_drains_only_opus_claims(self):
        self.client.post.side_effect = [self.job, {"idle": True}, {"id": "1" * 32}]
        with patch.object(native.Attempt, "run", new_callable=AsyncMock) as run:
            await backfill.drain(self.client)
            run.assert_awaited_once()
            with self.assertRaises(ValueError):
                await backfill.drain(self.client)
            run.assert_awaited_once()
        self.client.post.assert_called_with("opus/claim", opus=1, opusRecovery=1, historical=False)
        self.client.post.side_effect = [{"idle": True}]
        await backfill.drain(self.client, historical=True)
        self.client.post.assert_called_with("opus/claim", opus=1, opusRecovery=1, historical=True)

    async def test_unavailable_service_during_failure_does_not_cancel_sibling(self):
        outage = RuntimeError("Processor HTTP 500")
        self.client.post.side_effect = [self.job, outage, outage, {"idle": True}]
        with patch.object(native.Attempt, "run", side_effect=outage), patch.object(
                backfill.asyncio, "sleep", new_callable=AsyncMock) as sleep:
            await backfill.drain(self.client)
        self.assertEqual(sleep.await_count, 2)
        self.assertEqual(self.client.post.await_count, 4)

    async def test_invalid_claim_never_opens_paths(self):
        for invalid in (dict(opus=2), dict(opus=True), dict(checkInstrumental=True),
                        dict(inputs={"../original": 2}), dict(inputs={"original": -1}),
                        dict(inputs={"lead": 1, "backing": 1}),
                        dict(inputs={s: 1 for s in (*opus.MIX, "harmony")})):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                attempt = native.Attempt(self.client, {}, self.job | invalid)
                await attempt.process(self.root)
        self.client.read.assert_not_called()
        self.client.post.assert_not_awaited()

    async def test_unaligned_flac_not_published(self):
        self.job["inputs"] = dict.fromkeys(opus.MIX, 10)
        for name in opus.MIX:
            sf.write(self.root / f"{name}.flac", np.zeros(44100 + (name == "lead")), 44100)
        with self.assertRaises(ValueError):
            await self.attempt.process(self.root)
        self.client.write.assert_not_called()
        self.client.post.assert_not_awaited()

    @unittest.skipUnless(shutil.which("ffmpeg"), "Requires ffmpeg with libopus")
    async def test_single_track_silent_tail_one_frame_past_boundary(self):
        sf.write(self.root / "original.flac", np.zeros(72001), 48000)
        manifest = await opus.encode(self.root, self.job["inputs"], native.codec)
        self.assertEqual(manifest["frames"], 72001)
        for tier in ("low", "high"):
            self.assertEqual(list(manifest[tier]), ["original"])
            data = (self.root / tier).read_bytes()
            first, last = manifest[tier]["original"]["sizes"]
            self.assertEqual(first + last, len(data))
            for section, frames in ((data[:first], 72001), (data[first:], 3841)):
                y, rate = sf.read(io.BytesIO(section))
                self.assertEqual(rate, 48000)
                self.assertEqual(y.shape, (frames, 2))

    @unittest.skipUnless(shutil.which("ffmpeg"), "Requires ffmpeg with libopus")
    async def test_split_lease_packs_and_decodes_every_section(self):
        # Distinct tones expose incorrect gains, offsets, resampling, swaps
        # between backing and harmony, or reuse of the archived original.
        self.job["inputs"] = dict.fromkeys(opus.MIX + opus.EXTRAS, 10)

        def stems(samples, rate):
            t = np.arange(samples) * (2 * np.pi / rate)

            def tone(hz):
                return .08 * np.column_stack((np.sin(t * hz), np.cos(t * hz)))

            harmony, doubles = tone(421), tone(652)
            return dict(instrumental=tone(233), lead=tone(865), backing=harmony + doubles,
                        harmony=harmony, doubles=doubles)

        source = stems(254123, 44100)

        def read(path, dest, size):
            self.assertEqual(path, self.attempt.base + "input/" + dest.stem)
            sf.write(dest, source[dest.stem], 44100, subtype="PCM_24")

        def write(path, file):
            self.assertEqual(path, self.attempt.base + "output/" + file.name)
            self.assertFalse(any(self.root.glob("*.flac")))
            return file.stat().st_size

        self.client.read.side_effect = read
        self.client.write.side_effect = write
        await self.attempt.process(self.root)
        self.assertEqual(self.client.read.call_count, 5)
        self.assertEqual(self.client.write.call_count, 2)
        self.client.post.assert_awaited_once()
        self.assertEqual(self.client.post.await_args.args, (self.attempt.base + "finish",))
        posted = self.client.post.await_args.kwargs
        manifest = posted["opus"]
        self.assertEqual(manifest["v"], 1)
        frames = round(254123 * 48000 / 44100)
        self.assertEqual(manifest["frames"], frames)
        expected = stems(frames, 48000)
        karaoke = expected["instrumental"] + expected["backing"]
        expected.update(karaoke=karaoke, guide=karaoke + .25 * expected["lead"],
                        original=karaoke + expected["lead"])
        for tier in ("low", "high"):
            self.assertEqual(set(manifest[tier]), set(expected))
            pack = (self.root / tier).read_bytes()
            self.assertEqual(posted["files"][tier], len(pack))
            offset = 0
            for name, layout in manifest[tier].items():
                with self.subTest(tier=tier, name=name):
                    self.assertEqual(layout["offset"], offset)
                    self.assertEqual(len(layout["sizes"]), 3)
                    for start, stop, size in zip((0, 72000, 264000), (72000, 264000, frames), layout["sizes"]):
                        y, rate = sf.read(io.BytesIO(pack[offset:offset + size]))
                        offset += size
                        begin = max(0, start - 3840)
                        self.assertEqual(y.shape, (min(frames, stop + 960) - begin, 2))
                        self.assertEqual(rate, 48000)
                        error = y[start - begin:stop - begin] - expected[name][start:stop]
                        self.assertLess(np.sqrt(np.mean(error**2)), .015)
            self.assertEqual(offset, len(pack))
        self.assertLess(posted["files"]["low"], posted["files"]["high"])
