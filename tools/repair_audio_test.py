"""Offline regression tests. Run python tools/repair_audio_test.py from Pjevo."""

import io
import os
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import numpy as np
import soundfile as sf
from repair_audio import RATE, STEMS, repair_audio


class RepairTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.output = self.folder / "candidate"
        self.song = {"audio": {}}
        time = np.arange(2 * RATE + 137) / RATE
        self.center = np.sin(time[:, None] * 2 * np.pi * 370) * [[1, 1]]
        self.wide = np.sin(time[:, None] * 2 * np.pi * 810) * [[1, -1]]

    def store(self, stem, audio):
        path = self.folder / (stem + "-v2.flac")
        sf.write(path, audio, RATE, subtype="PCM_24")
        self.song["audio"][stem] = "/media/test/" + path.name + "?v=3"

    def prepare(self, lead, backing, music):
        self.store("original", lead + backing + music)
        for key, x in zip(STEMS, (lead, backing, music)):
            self.store(key, x)

    def candidate(self, *reasons, position=None):
        answer = repair_audio(self.song, reasons, self.folder, self.output, position)
        self.assertEqual(answer["audio"], {key: key + ".flac" for key in STEMS})
        self.assertEqual(
            set(answer["audio"].values()), {f.name for f in self.output.iterdir()}
        )
        stems = []
        for key in STEMS:
            path = self.output / answer["audio"][key]
            self.assertEqual(sf.info(path).subtype, "PCM_24")
            samples, rate = sf.read(path)
            self.assertEqual(rate, RATE)
            self.assertEqual(samples.shape[1], 2)
            self.assertLess(np.max(np.abs(samples)), 1.0)
            stems.append(samples)
        original = sf.read(self.folder / "original-v2.flac")[0]
        np.testing.assert_array_equal(sum(stems), original)
        return stems

    def test_center_bleed_moved_and_stereo_preserved(self):
        self.prepare(
            0.35 * self.center,
            0.12 * self.center + 0.08 * self.wide,
            0.05 * self.center,
        )
        lead, backing, music = self.candidate("lead_bleed")
        self.assertLess(np.max(np.abs(backing[1024:-1024].mean(axis=1))), 0.07)
        self.assertLess(np.max(np.abs(music[1024:-1024])), 0.04)
        self.assertGreater(np.max(np.abs(lead)), 0.40)
        np.testing.assert_allclose(
            np.diff(backing, axis=1), 0.08 * np.diff(self.wide, axis=1), atol=3e-7
        )

    def test_move_wide_notes_without_moving_center(self):
        self.prepare(
            0.30 * self.center + 0.14 * self.wide, 0.04 * self.wide, 0.02 * self.center
        )
        lead, backing, _ = self.candidate("backing")
        self.assertGreater(np.max(np.abs(backing)), 0.10)
        self.assertLess(np.max(np.abs(np.diff(lead[1024:-1024], axis=1))), 0.18)
        np.testing.assert_allclose(
            lead.mean(axis=1), 0.30 * self.center[:, 0], atol=0.004
        )

    def test_position_zero_is_local_and_no_drift_after_fade(self):
        center = np.tile(self.center, (6, 1))
        self.prepare(0.4 * center, 0.12 * center, 0 * center)
        lead, _, _ = self.candidate("lead_bleed", position=0)
        unchanged = sf.read(self.folder / "lead-v2.flac")[0]
        self.assertGreater(np.max(np.abs(lead[:RATE] - unchanged[:RATE])), 0.05)
        np.testing.assert_array_equal(lead[10 * RATE :], unchanged[10 * RATE :])

    def test_phase_and_time_undo_without_second_import_gain(self):
        def fake_split(args, **kwargs):
            self.assertLessEqual(int(kwargs["env"]["PJEVO_THREADS"]), 4)
            x, rate = sf.read(args[1])
            self.assertTrue(np.all(x[:5000] == 0))
            for key, scale in zip(STEMS, (0.6, 0.2, 0.2)):
                sf.write(args[2] / (key + ".wav"), x * scale, rate, subtype="FLOAT")

        self.prepare(0.10 * self.center, 0.15 * self.center, 0.25 * self.center)
        with patch("repair_audio.subprocess.run", side_effect=fake_split) as split:
            lead, backing, _ = self.candidate("artifacts")
            split.assert_called_once()
        np.testing.assert_allclose(
            lead, (0.55 * 0.1 + 0.45 * 0.3) * self.center, atol=4e-7
        )
        np.testing.assert_allclose(
            backing, (0.55 * 0.15 + 0.45 * 0.1) * self.center, atol=4e-7
        )

    def test_progress_parses_only_valid_counters_and_tracks_written_blocks(self):
        def fake_split(args, **kwargs):
            kwargs["stderr"].write(
                b"voc 1/2\nvoc 2/2\nprivate diagnostic\nkara 8/0\n"
                b"kara 1/2\nvoc 1/2\nkara 2/2\n"
            )
            samples, rate = sf.read(args[1])
            for key, scale in zip(STEMS, (0.6, 0.2, 0.2)):
                sf.write(
                    args[2] / (key + ".wav"), samples * scale, rate, subtype="FLOAT"
                )

        self.prepare(0.10 * self.center, 0.15 * self.center, 0.25 * self.center)
        log = io.StringIO()
        with (
            patch.dict(os.environ, PJEVO_REPAIR_PROGRESS="1"),
            patch("repair_audio.subprocess.run", side_effect=fake_split),
            redirect_stderr(log),
        ):
            self.candidate("artifacts")
        lines = log.getvalue().splitlines()
        for entry in lines:
            self.assertRegex(
                entry, r"^pjevo-repair audio \d+ (read|separate|remix|save)$"
            )
        values = [int(entry.split()[2]) for entry in lines]
        self.assertEqual(values, sorted(set(values)))
        self.assertEqual(
            [int(row.split()[2]) for row in lines if row.endswith(" separate")],
            [6, 27, 48, 69, 90],
        )
        self.assertEqual(sum(row.endswith(" remix") for row in lines), 2)
        self.assertTrue(lines[-1].endswith(" save"))

    def test_artifact_pass_seeks_into_longer_recording(self):
        time = np.arange(38 * RATE) / RATE
        local = np.sin(time[:, None] * 2 * np.pi * 131.7) * [[1, 0.6]]
        self.prepare(0.1 * local, 0.15 * local, 0.25 * local)

        def fake_split(args, **kwargs):
            x, rate = sf.read(args[1])
            self.assertLess(len(x), len(local))
            for key, scale in zip(STEMS, (0.6, 0.2, 0.2)):
                sf.write(args[2] / (key + ".wav"), x * scale, rate, subtype="FLOAT")

        with patch("repair_audio.subprocess.run", side_effect=fake_split):
            lead, _, _ = self.candidate("artifacts", position=19)
        np.testing.assert_allclose(
            lead[11 * RATE : 27 * RATE], 0.19 * local[11 * RATE : 27 * RATE], atol=4e-7
        )
        np.testing.assert_allclose(lead[: 9 * RATE], 0.1 * local[: 9 * RATE], atol=2e-7)
        np.testing.assert_allclose(
            lead[29 * RATE :], 0.1 * local[29 * RATE :], atol=2e-7
        )

    def test_headroom_and_exact_sum_on_cancelling_stems(self):
        self.prepare(0.91 * self.center, 0.38 * self.center, -0.4 * self.center)
        lead, _, _ = self.candidate("lead_bleed")
        self.assertGreater(np.max(lead), 0.999)

    def test_silence_is_noop_and_truncation_rejected(self):
        self.prepare(*[0 * self.center] * 3)
        info = repair_audio(
            self.song, ["lead_bleed", "backing"], self.folder, self.output
        )
        self.assertNotIn("audio", info)
        self.assertEqual(list(self.output.iterdir()), [])
        self.store("lead", self.center[:-1])
        with self.assertRaises(ValueError):
            repair_audio(self.song, ["backing"], self.folder, self.output)
        self.assertEqual(list(self.output.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
