"""Offline stereo doubles detection, splitting and optional repair tests."""

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np
import soundfile as sf

from repair_audio import repair_audio
from vocal_doubles import detect, reroute, split_doubles, RATE


class StereoDoubles(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.audio = {
            name: name + ".flac"
            for name in ("original", "lead", "backing", "instrumental")
        }
        t = np.arange(RATE * 19) / RATE
        # A changing tone and a similarly timed stereo double, with an
        # unrelated backing response in the 1.5 s gap between phrases.
        env = 0.12 + 0.08 * np.sin(t * 2 * np.pi * 3.1)
        pitch = 170 + 70 * np.floor(t * 4.3 % 5)
        phase = np.cumsum(pitch) * 2 * np.pi / RATE
        self.lead = np.tile((env * np.sin(phase))[:, None], (1, 2))
        self.wide = env[:, None] * np.sin(phase[:, None] + [[0.2, 1.8]])
        self.wide[((t < 2) | (t > 7)) & ((t < 8.5) | (t > 14))] = 0
        self.wide[(t > 7.5) & (t < 8)] = 0.15
        self.lead[(t > 7) & (t < 8.5)] = 0
        self.music = np.tile((0.15 * np.sin(t * 2 * np.pi * 65))[:, None], (1, 2))

    def store(self, backing):
        for name, x in zip(
            self.audio,
            (self.lead + backing + self.music, self.lead, backing, self.music),
        ):
            sf.write(self.root / self.audio[name], x, RATE, subtype="PCM_24")

    def hits(self, position):
        with (
            sf.SoundFile(self.root / "lead.flac") as a,
            sf.SoundFile(self.root / "backing.flac") as b,
        ):
            return detect(a, b, position)

    def test_phrase_pair_keeps_backing_response_instrumental_and_full_mix(self):
        self.store(self.wide)
        self.assertEqual(len(self.hits(4)), 2)
        self.assertFalse(self.hits(18))
        result = repair_audio(
            {"audio": self.audio}, ["lead_bleed"], self.root, self.root / "out", 4
        )
        self.assertIn("doubles", result["summary"])

        def stems(root):
            return [
                sf.read(root / self.audio[k])[0]
                for k in ("lead", "backing", "instrumental")
            ]

        a, b, c = stems(self.root)
        x, y, z = stems(self.root / "out")
        np.testing.assert_array_equal(x + y, a + b)
        np.testing.assert_array_equal(z, c)
        for t in (0, 7.5, 16):
            p = slice(int(t * RATE), int((t + 0.45) * RATE))
            np.testing.assert_array_equal(y[p], b[p])
        for t in (4, 11):
            p = slice(t * RATE, (t + 1) * RATE)
            np.testing.assert_allclose(y[p], b[p] * 0.1, atol=2e-7)

    def test_independent_notes_and_narrow_center_do_not_trigger_wide_pass(self):
        t = np.arange(len(self.wide)) / RATE
        self.store(self.lead)
        self.assertFalse(self.hits(5))
        self.store(
            (0.16 + 0.1 * np.sin(2 * np.pi * 3.1 * t))[:, None]
            * np.sin(t[:, None] * 2 * np.pi * 890 + [[0, 1.8]])
        )
        self.assertFalse(self.hits(5))

    def _split(self, destination):
        return split_doubles(self.root / "lead.flac", self.root / "backing.flac", destination)

    def test_separate_doubles_preserves_adlib_and_sum(self):
        # The response between phrases and a simultaneous, unrelated high note
        # inside the first phrase should both stay with the backing fader.
        t = np.arange(len(self.wide)) / RATE
        adlib = .12 * np.sin(t[:, None] * 2*np.pi*890 + [[0, 1.8]])
        adlib[(t < 3.8) | (t > 5.2)] = 0
        self.store(self.wide + adlib)
        output = self.root / "stems"
        self.assertTrue(self._split(output))
        self.assertEqual({p.name for p in output.iterdir()}, {"doubles.flac", "backing.flac"})
        for name in ("backing", "doubles"):
            info = sf.info(output / (name + ".flac"))
            self.assertEqual((info.samplerate, info.channels, info.frames, info.subtype),
                             (RATE, 2, len(self.wide), "PCM_24"))
        original = sf.read(self.root / "backing.flac")[0]
        backing = sf.read(output / "backing.flac")[0]
        doubles = sf.read(output / "doubles.flac")[0]
        np.testing.assert_array_equal(backing + doubles, original)
        gap = (t > 7.3) & (t < 8.2)
        np.testing.assert_array_equal(backing[gap], original[gap])
        for start, end in ((4, 5), (10, 12)):
            region = (t > start) & (t < end)
            error = doubles[region] - self.wide[region]
            self.assertLess(np.mean(error**2), .02*np.mean(self.wide[region]**2))
        projection = np.sum(backing * adlib) / np.sum(adlib**2)
        self.assertAlmostEqual(projection, 1, delta=.04)

    def test_pitch_shifted_harmony_alone_does_not_make_stems(self):
        t = np.arange(len(self.wide)) / RATE
        phase = np.cumsum(170 + 70 * np.floor(t * 4.3 % 5)) * 2*np.pi/RATE
        env = .12 + .08*np.sin(t * 2*np.pi*3.1)
        for shift in (4, 7, 12):
            with self.subTest(semitones=shift):
                harmony = env[:, None] * np.sin(2**(shift/12)*phase[:, None] + [[0, 1.8]])
                harmony[self.wide[:, 0] == 0] = 0
                self.store(harmony)
                output = self.root / "reject"
                self.assertFalse(self._split(output))
                self.assertFalse(list(output.glob("*.flac")))

    def test_simultaneous_third_is_mostly_preserved(self):
        t = np.arange(len(self.wide)) / RATE
        phase = np.cumsum(170 + 70 * np.floor(t * 4.3 % 5)) * 2*np.pi/RATE
        env = .12 + .08*np.sin(t * 2*np.pi*3.1)
        harmony = env[:, None] * np.sin(2**(4/12)*phase[:, None] + [[0, 1.8]])
        harmony[self.wide[:, 0] == 0] = 0
        self.store(self.wide + harmony)
        output = self.root / "mixture"
        self.assertTrue(self._split(output))
        backing = sf.read(output / "backing.flac")[0]
        doubles = sf.read(output / "doubles.flac")[0]
        core = (t > 2.25) & (t < 6.75)
        for stem, target in ((backing, harmony), (doubles, self.wide)):
            ratio = np.sum(stem[core] * target[core]) / np.sum(target[core]**2)
            self.assertGreater(ratio, .80)

    def test_silence_rejected_and_no_source_overwrite(self):
        self.store(np.zeros_like(self.wide))
        output = self.root / "empty"
        self.assertFalse(self._split(output))
        self.assertFalse(list(output.glob("*.flac")))
        with self.assertRaises(ValueError):
            self._split(self.root)
        self.assertFalse((self.root / "doubles.flac").exists())

    def test_transfer_saturates_safely(self):
        lead = np.array([[0.9375, -0.9375]])
        wide = np.array([[0.375, -0.375]])
        a, b = reroute(lead, wide, RATE, [(0, 2 * RATE)])
        self.assertTrue(np.all(a < 1) and np.all(a >= -1))
        np.testing.assert_array_equal(a + b, lead + wide)


if __name__ == "__main__":
    unittest.main()
