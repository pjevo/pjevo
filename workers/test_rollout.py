"""Use a private installation fixture, never the active processor or registry."""

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch

from workers import acquisition, native, rollout


OLD, NEW, STAGED = ("a" * 40, "b" * 40, "c" * 40)


class RolloutTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.revision = self.root / "REVISION"
        self.revision.write_text(NEW)
        (self.root / "workers").mkdir()
        (self.root / "workers/native.py").touch()
        self.backups = self.root / "backups"
        self.backups.mkdir(mode=0o700)
        self.config = self.root / "commands.json"
        self.enterContext(patch.dict(os.environ, PJEVO_ACQUISITION_CONFIG=str(self.config)))
        self.base = self.root / "providers" / "studio"

    def start(self):
        agent = rollout.Rollout(self.root)
        self.addCleanup(agent.lock.close)
        return agent

    def backup(self, target=NEW, prior=OLD, label=""):
        path = self.backups / ("before-" + label + target[:12])
        path.mkdir(mode=0o700)
        (path / "REVISION").write_text(prior)
        (path / "workers").mkdir()
        (path / "workers/native.py").touch()
        return path

    def version(self, rev):
        folder = self.base / rev
        folder.mkdir(parents=True, mode=0o700)
        self.base.chmod(0o700)
        (folder / "env/bin").mkdir(parents=True)
        (folder / "env/bin/python").symlink_to(sys.executable)
        (folder / "worker").mkdir()
        script = folder / "worker/acquire.py"
        script.touch()
        return [str(folder / "env/bin/python"), "-B", str(script)]

    def configure(self, **commands):
        self.config.write_text(json.dumps(commands))
        self.config.chmod(0o600)

    def test_only_on_success_and_only_proven_ancestors(self):
        before = self.backup()
        failed = self.backup(OLD, "d" * 40, "opus-")
        pending = self.backup(STAGED, NEW)
        unknown = self.backup(label="custom-")
        (unknown / "user-data").touch()
        no_revision = self.backup(label="instrumental-")
        (no_revision / "REVISION").unlink()
        (no_revision / "REVISION").symlink_to(self.revision)
        target = self.root / "models"
        target.mkdir()
        (target / "weights").touch()
        alias = self.backup(label="opus-")
        (alias / "workers/model.py").symlink_to(target)
        agent = self.start()
        later = self.backups / ("before-" + NEW[:16])
        later.mkdir(mode=0o700)
        (later / "REVISION").write_text("e" * 40)
        (later / "native.py").touch()
        self.assertTrue(before.exists() and failed.exists())
        agent.published()
        self.assertEqual(set(self.backups.iterdir()), {unknown, no_revision, alias, pending, later})
        self.assertTrue((target / "weights").exists())
        self.assertIsNone(rollout.installed())  # Source checkouts never prune.

    def test_busy_agent_changed_install_and_retry_after_io_error(self):
        before = self.backup()
        agent = self.start()
        other = self.start()
        agent.published()
        self.assertTrue(before.exists())
        other.lock.close()
        self.revision.write_text(STAGED)
        agent.published()
        self.assertTrue(before.exists())
        self.revision.write_text(NEW)
        self.configure(studio=self.version(NEW))
        agent.published()
        self.assertTrue(before.exists())
        self.config.unlink()
        with patch.object(rollout.shutil, "rmtree", side_effect=PermissionError):
            agent.published()
        self.assertTrue(before.exists())
        agent.published()
        self.assertFalse(before.exists())

    def test_provider_needs_its_own_success_and_leaves_staged_version_alone(self):
        old, new = self.version(OLD), self.version(NEW)
        self.version(STAGED)
        self.configure(studio=new)
        before = self.backups / ("before-provider-" + NEW[:12])
        before.mkdir(mode=0o700)
        (before / "acquisition.json").write_text(json.dumps({"studio": old}))
        agent = self.start()
        agent.published()
        agent.published("other")
        self.assertTrue(before.exists() and (self.base / OLD).exists())
        agent.published("studio")
        self.assertFalse(before.exists() or (self.base / OLD).exists())
        self.assertTrue((self.base / NEW).is_dir() and (self.base / STAGED).is_dir())
        record = self.base / ".last-good"
        self.assertEqual(record.read_text().strip(), NEW)
        agent.lock.close()
        self.configure(studio=self.version("d" * 40))
        self.start().published("studio")
        self.assertFalse((self.base / NEW).exists())
        self.assertTrue((self.base / STAGED).is_dir())

    def test_other_provider_pins_version_even_with_shared_interpreter(self):
        old, new = self.version(OLD), self.version(NEW)
        record = self.base / ".last-good"
        record.write_text(OLD)
        self.configure(studio=new, other=[old[0]])
        self.start().published("studio")
        self.assertTrue((self.base / OLD).is_dir())
        self.assertEqual(record.read_text(), OLD)

    def test_intermediate_provider_never_succeeded(self):
        first, failed, latest = self.version(OLD), self.version(NEW), self.version(STAGED)
        self.configure(studio=latest)
        (self.base / ".last-good").write_text(OLD)
        for revision, previous in ((NEW, first), (STAGED, failed)):
            path = self.backups / ("before-provider-" + revision[:10])
            path.mkdir(mode=0o700)
            (path / "acquisition.json").write_text(json.dumps({"studio": previous}))
        corrupt = self.backups / ("before-provider-" + STAGED[:12])
        corrupt.mkdir(mode=0o700)
        (corrupt / "acquisition.json").write_text("{")
        self.start().published("studio")
        self.assertEqual(set(self.backups.iterdir()), {corrupt})
        self.assertEqual(set(p.name for p in self.base.iterdir()), {STAGED, ".last-good"})

    def test_symlink_and_non_code_backup_are_preserved(self):
        self.configure(studio=self.version(NEW))
        (self.base / ".last-good").write_text(OLD)
        (self.base / OLD).symlink_to(self.root)
        backup = self.backup()
        (backup / "config").touch()
        self.start().published("studio")
        self.assertTrue((self.base / OLD).is_symlink())
        self.assertTrue((backup / "config").is_file())


class PublicationTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_accepted_finish_reports_success(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(tempfile, "tempdir", str(Path(folder).resolve())))
        client = Mock(post=AsyncMock())
        job = dict(id="1" * 32, attempt="2" * 32, inputs={}, acquire={"provider": "studio"})
        attempt = native.Attempt(client, {}, job)
        with patch.object(acquisition, "acquire", return_value={"error": "failed"}):
            self.assertFalse(await attempt.run())
        del job["acquire"]
        job.update(inputs={"source": 1})
        client.post.return_value = {"deferred": True}
        with patch.object(native, "codec", new_callable=AsyncMock), patch.object(
                native, "recording_tags", new_callable=AsyncMock), patch.object(
                native.sf, "info", return_value=Mock(duration=90)):
            self.assertFalse(await attempt.run())
        job.update(checkInstrumental=True, inputs=dict.fromkeys(native.STEMS[:3], 1))
        with patch.object(native, "is_instrumental", return_value=True):
            client.post.side_effect = RuntimeError("finish rejected")
            with self.assertRaises(ExceptionGroup):
                await attempt.run()
            client.post.side_effect = None
            client.post.return_value = {}
            self.assertTrue(await attempt.run())
            client.post.assert_awaited_with(attempt.base + "finish", instrumental=True)
