"""Exercise the hosted processor boundary without models or external requests."""
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, Mock, patch

import numpy as np
import soundfile as sf

from workers import native


class InstrumentalProcessing(unittest.IsolatedAsyncioTestCase):
    async def process(self, *, sheet=None, vocal=False, scan=False):
        with TemporaryDirectory() as root:
            path = Path(root)
            rate = 16000
            mix = 0.1 * np.sin(2 * np.pi * 440 * np.arange(6 * rate) / rate)
            lead = mix * (0.25 if vocal else 0.001)
            backing = mix * 0.002
            job = dict(id="1" * 32, attempt="2" * 32, duration=6, sheet=sheet,
                       inputs={"source": 10}, checkInstrumental=scan)
            if scan:
                job["inputs"] = dict(original=10, lead=10, backing=10)

            def read(_, target, size):
                if scan:
                    track = {"original": mix, "lead": lead, "backing": backing}[target.stem]
                    sf.write(target, track, rate)
                else:
                    target.write_bytes(b"source")

            async def infer(role, *args):
                if role == "split":
                    self.assertFalse((path / "source").exists())
                    sf.write(path / "lead.wav", lead, rate)
                    sf.write(path / "backing.wav", backing, rate)
                return {}

            def write(*args):
                self.assertFalse(any(path.glob("*.wav")))
                return 10

            client = Mock(read=read, post=AsyncMock(), write=Mock(side_effect=write))
            attempt = native.Attempt(client, {}, job)
            attempt.infer = AsyncMock(side_effect=infer)
            if not scan:
                sf.write(path / "original.wav", mix, rate)
            with (patch.dict(os.environ, PJEVO_TRANSCRIBE="1"), patch.object(native, "codec"),
                  patch.object(native, "recording_tags", return_value={})):
                await attempt.process(path)
            self.assertEqual(client.post.await_args.args, (attempt.base + "finish",))
            self.assertEqual(client.write.call_count, 0 if scan else 4)
            return [call.args[0] for call in attempt.infer.await_args_list], client.post.await_args.kwargs

    async def test_skip_only_with_silent_stems_and_no_text(self):
        roles, result = await self.process()
        self.assertEqual(roles, ["split"])
        self.assertTrue(result["instrumental"])
        self.assertEqual(set(result["files"]), set(native.STEMS))
        for case in (dict(vocal=True), dict(sheet={"context": "Words"}),
                     dict(sheet={"lyrics": [{"start": 1, "end": 2, "text": "Words"}]})):
            roles, result = await self.process(**case)
            self.assertCountEqual(roles, ["split", "parts", "speech"])
            self.assertFalse(result["instrumental"])

    async def test_background_scan_reads_existing_stems_only(self):
        for vocal in (False, True):
            roles, result = await self.process(scan=True, vocal=vocal)
            self.assertEqual(roles, [])
            self.assertEqual(result, {"instrumental": not vocal})
