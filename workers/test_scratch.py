"""Exercise the job boundary, including recovery after a real process exit."""

import asyncio
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch

from workers import backfill, native, scratch


class Scratch(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.object(tempfile, "tempdir", str(self.root)))
        self.attempt = native.Attempt(Mock(), {}, dict(id="1" * 32, attempt="2" * 32))

    async def test_success_and_failure_remove_nested_files(self):
        keep = self.root / "model"
        keep.write_bytes(b"keep")
        for fail in (False, True):
            async def process(folder):
                (folder / "source").write_bytes(b"audio")
                (folder / "result").mkdir()
                (folder / "result" / "link").symlink_to(keep)
                if fail:
                    raise ValueError("interrupted upload")

            self.attempt.process = process
            if fail:
                with self.assertRaises(ExceptionGroup) as error:
                    await self.attempt.run()
                self.assertIsInstance(error.exception.exceptions[0], ValueError)
            else:
                await self.attempt.run()
            self.assertEqual(list(self.root.iterdir()), [keep])
            self.assertEqual(keep.read_bytes(), b"keep")

    async def test_cancel_during_processing(self):
        started = asyncio.Event()

        async def process(folder):
            (folder / "lead.wav").touch()
            started.set()
            await asyncio.Future()

        self.attempt.process = process
        job = asyncio.create_task(self.attempt.run())
        await asyncio.wait_for(started.wait(), 2)
        job.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await job
        self.assertFalse(list(self.root.iterdir()))

    async def test_provider_retry_releases_partial_download(self):
        async def limited(providers, request, target, progress):
            target.write_bytes(b"partial")
            return {"error": "rate_limited", "retryAfter": 120}

        self.attempt.job.update(inputs={}, acquire={"provider": "studio"})
        self.attempt.client.post = AsyncMock()
        with patch.object(native.acquisition, "acquire", side_effect=limited):
            await self.attempt.run()
        self.attempt.client.post.assert_awaited_once_with(
            self.attempt.base + "acquisition-error", error="rate_limited", retryAfter=120)
        self.assertFalse(list(self.root.iterdir()))

    def test_crash_recovery_skips_live_jobs_and_foreign_paths(self):
        # A concurrent worker dies without running finally or Python's
        # temporary-file finalizers. Its OS lock must be released.
        with scratch.workspace() as first, scratch.workspace() as second:
            for folder in (first, second):
                (folder / "pack").touch()
                os.utime(folder.parent, (1, 1))
            unrelated = self.root / "pjevo-model-unmarked"
            unrelated.mkdir(mode=0o700)
            (unrelated / "work").mkdir()
            (self.root / "pjevo-model-alias").symlink_to(unrelated)
            (self.root / ".ses").touch()
            before = set(self.root.iterdir())
            program = """
import os
from workers import scratch
with scratch.workspace() as folder:
    (folder / 'original.wav').write_bytes(b'audio')
    scratch.recover()
    os._exit(17)
"""
            child = subprocess.run([sys.executable, "-B", "-c", program],
                                   env=dict(os.environ, TMPDIR=str(self.root)), timeout=10)
            self.assertEqual(child.returncode, 17)
            self.assertEqual(len(set(self.root.iterdir()) - before), 1)
            scratch.recover()
            self.assertEqual(set(self.root.iterdir()), before)
            self.assertTrue((unrelated / "work").is_dir())
            for folder in (first, second):
                self.assertTrue((folder / "pack").is_file())

    async def test_partial_cleanup_retried_before_low_space_check(self):
        self.attempt.process = AsyncMock()
        with patch.object(scratch.shutil, "rmtree", side_effect=PermissionError):
            await self.attempt.run()
        folder = self.attempt.process.await_args.args[0]
        self.assertTrue(folder.is_dir())
        client = Mock(post=AsyncMock(return_value={"idle": True}))

        def usage(_):
            return Mock(free=0 if folder.exists() else 6 * 1024**3)

        with patch.object(scratch.shutil, "disk_usage", side_effect=usage):
            await backfill.drain(client)
        client.post.assert_awaited_once()
        self.assertFalse(list(self.root.iterdir()))

    def test_reject_linked_or_invalid_markers(self):
        root = self.root / "pjevo-model-untrusted"
        root.mkdir(mode=0o700)
        (root / "work").mkdir()
        fake = self.root / "fake"
        fake.write_text(root.name)
        marker = root / scratch.LEASE
        marker.symlink_to(fake)
        scratch.recover()
        self.assertTrue(marker.is_symlink())
        marker.unlink()
        marker.write_text("invalid")
        scratch.recover()
        self.assertTrue((root / "work").is_dir())
