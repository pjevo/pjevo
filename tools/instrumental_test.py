"""Offline tests for the pre-transcription instrumental check."""

from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

import numpy as np
import soundfile as sf

if __package__:
    from .instrumental import is_instrumental
else:
    from instrumental import is_instrumental


RATE = 16000


class InstrumentalTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        t = np.arange(12 * RATE + RATE // 4) / RATE
        self.mix = np.repeat((0.2 * np.sin(2 * np.pi * 440 * t))[:, None], 2, axis=1)
        self.quiet = np.zeros_like(self.mix)

    def store(self, original, lead, backing, suffix="wav"):
        subtype = "FLOAT" if suffix == "wav" else "PCM_24"
        for name, audio in zip(("original", "lead", "backing"), (original, lead, backing)):
            sf.write(self.root / f"{name}.{suffix}", audio, RATE, subtype=subtype)

    def test_isolated_music_with_normal_separation_residue(self):
        for suffix in ("flac", "wav"):
            self.store(self.mix, self.mix * 0.001, self.mix * 0.003, suffix)
            self.assertTrue(is_instrumental(self.root))

    def test_brief_response_after_long_intro_in_either_stem(self):
        burst = self.quiet.copy()
        burst[-RATE // 10:] = self.mix[-RATE // 10:] * [0.05, -0.05]
        for lead, backing in [(burst, self.quiet), (self.quiet, burst)]:
            self.store(self.mix, lead, backing)
            self.assertFalse(is_instrumental(self.root))

    def test_quiet_song_with_voice_below_absolute_noise_gate(self):
        burst = self.quiet.copy()
        burst[:RATE // 10] = self.mix[:RATE // 10] * 0.0025
        self.store(self.mix * 0.05, burst, self.quiet)
        self.assertFalse(is_instrumental(self.root))

    def test_persistent_low_vocals_cannot_cancel_out(self):
        self.store(self.mix, self.mix * 0.008, self.mix * -0.008)
        self.assertFalse(is_instrumental(self.root))

    def test_silence_and_insufficient_music_are_inconclusive(self):
        for mix in (self.quiet, self.mix * 0.0001, self.mix[:2 * RATE]):
            self.store(mix, self.quiet[:len(mix)], self.quiet[:len(mix)])
            self.assertFalse(is_instrumental(self.root))

    def test_incomplete_inconsistent_and_invalid_stems_are_inconclusive(self):
        self.assertFalse(is_instrumental(self.root))
        for lead in (self.quiet[:-1], self.quiet[:, 0]):
            self.store(self.mix, lead, self.quiet)
            self.assertFalse(is_instrumental(self.root))
        self.mix[-1] = np.nan
        self.store(self.mix, self.quiet, self.quiet)
        self.assertFalse(is_instrumental(self.root))
        (self.root / "backing.wav").write_bytes(b"bad")
        self.assertFalse(is_instrumental(self.root))

    def test_cli_prints_a_json_boolean(self):
        command = [sys.executable, "-B", Path(__file__).with_name("instrumental.py"), self.root]
        self.assertEqual(subprocess.check_output(command).strip(), b"false")
        self.store(self.mix, self.quiet, self.quiet)
        self.assertEqual(subprocess.check_output(command).strip(), b"true")


if __name__ == "__main__":
    unittest.main()
