"""Exercise the local provider protocol without credentials, network or models."""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from workers import acquisition


class AcquisitionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.request = dict(provider="studio", externalId="key", surface="music")
        self.progress = AsyncMock()
        self.target = self.root / "source"

    async def acquire(self, program):
        config = {"studio": [sys.executable, "-I", "-B", "-c", program]}
        return await acquisition.acquire(config, self.request, self.target, self.progress)

    def test_operator_only(self):
        path = self.root / "config"
        with patch.dict(os.environ, PJEVO_ACQUISITION_CONFIG=str(path)):
            self.assertEqual(acquisition.commands(), {})
            valid = {"studio": [sys.executable, "-I", "script"]}
            path.write_text(json.dumps(valid))
            path.chmod(0o644)
            with self.assertRaises(ValueError):
                acquisition.commands()
            path.chmod(0o600)
            self.assertEqual(acquisition.commands(), valid)
            path.write_text('{"studio":["relative"]}')
            with self.assertRaises(ValueError):
                acquisition.commands()

    async def test_metadata_only_search(self):
        program = '''
import json, sys, os
assert not os.getenv("PJEVO_WORKER_TOKEN_FILE")
assert os.path.samefile(os.environ["HOME"], os.getcwd())
assert json.load(sys.stdin) == dict(protocolVersion=1, surface="music", q="Glazba")
print('{"items":[{"externalId":"ok"}],"ignored":"private"}')
'''
        command = [sys.executable, "-I", "-B", "-c"]
        config = {"studio": [*command, program]}
        query = dict(q="Glazba", surface="music", provider="studio", command="ignored")
        with patch.dict(os.environ, PJEVO_WORKER_TOKEN_FILE="private"):
            result = await acquisition.search(config, query)
            self.assertEqual(result, {"items": [{"externalId": "ok"}]})
        for change in (dict(q="https://example.org"), dict(q="__pjevo_global_top__"),
                       dict(q="a\nb"), dict(provider="elsewhere"), dict(surface="audio")):
            with self.assertRaises(ValueError):
                await acquisition.search(config, query | change)
        config["studio"] = [*command, 'print(\'{"retryAfter":99}\')']
        self.assertEqual(await acquisition.search(config, query), {"retryAfter": 99})
        config["studio"] = [*command, 'print("x"*150000)']
        with self.assertRaises(ValueError):
            await acquisition.search(config, query)

    async def test_only_recording_fields_cross_boundary(self):
        self.request["command"] = "ignored"
        with patch.dict(os.environ, PJEVO_WORKER_TOKEN_FILE="private"):
            result = await self.acquire('''
import json, os, sys
assert not os.getenv("PJEVO_WORKER_TOKEN_FILE")
assert json.load(sys.stdin) == dict(protocolVersion=1, externalId="key", surface="music")
print('{"progress":25}')
print('{"externalId":"key","meta":{"vcodec":"none"},"size":4}')
sys.stdout.flush()
sys.stdout.buffer.write(b"data")
''')
        self.assertIsNone(result)
        self.assertEqual(self.target.read_bytes(), b"data")
        self.progress.assert_awaited_once_with(25)

    async def test_reject_bad_streams(self):
        frame = dict(externalId="key", meta={"vcodec": "none"}, size=4)
        for override in (dict(size=-1), dict(size=3), dict(size=True), dict(size=5),
                         dict(size=acquisition.MAX + 1), dict(externalId="other"),
                         dict(meta={"vcodec": "h264"})):
            with self.subTest(override=override), self.assertRaises((ValueError, asyncio.IncompleteReadError)):
                await self.acquire(f'print({json.dumps(frame | override)!r}); print("data",end="")')
            self.target.unlink(missing_ok=True)
        with self.assertRaises(ValueError):
            await self.acquire('print("x"*30000)')

    async def test_failures_are_bounded(self):
        result = await self.acquire('print(\'{"error":"rate_limited","retryAfter":999999,"secret":"no"}\')')
        self.assertEqual(result, {"error": "rate_limited", "retryAfter": 86400})
        self.assertFalse(self.target.exists())
        self.request["externalId"] = "../path"
        with self.assertRaises(ValueError):
            await self.acquire("raise AssertionError")
