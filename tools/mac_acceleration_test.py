"""Check the LaunchAgent migration without contacting launchd or the live processor."""

from pathlib import Path
import plistlib
from tempfile import TemporaryDirectory
import unittest

from infra.mac_acceleration import configure


class MacAcceleration(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "com.pjevo.processor.plist"
        self.config = {
            "Label": "com.pjevo.processor",
            "ProcessType": "Background",
            "KeepAlive": True,
            "ProgramArguments": ["python", "-m", "workers.native"],
            "EnvironmentVariables": {
                "PJEVO_ACCELERATOR": "cpu",
                "PJEVO_SINGER_DEVICE": "cpu",
                "PJEVO_WHISPER_DEVICE": "cpu",
                "PJEVO_OFFLINE": "1",
                "PJEVO_WORKER_TOKEN_FILE": "/private/processor.token",
            },
        }

    def test_only_device_settings_change_once(self):
        self.path.write_bytes(plistlib.dumps(self.config))
        self.assertTrue(configure(self.path))
        self.config["EnvironmentVariables"].update(
            PJEVO_ACCELERATOR="auto", PJEVO_SINGER_DEVICE="auto", PJEVO_WHISPER_DEVICE="auto"
        )
        self.assertEqual(plistlib.loads(self.path.read_bytes()), self.config)
        self.assertEqual(self.path.stat().st_mode & 0o077, 0)
        self.assertFalse(configure(self.path))

    def test_refuse_other_services_and_priorities(self):
        for change in ({"Label": "other"}, {"ProcessType": "Interactive"}):
            with self.subTest(change=change):
                original = plistlib.dumps({**self.config, **change})
                self.path.write_bytes(original)
                with self.assertRaises(ValueError):
                    configure(self.path)
                self.assertEqual(self.path.read_bytes(), original)
