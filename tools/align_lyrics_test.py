"""Offline regression checks for local catalog word timing, with no model downloads."""

import copy
import itertools
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

import numpy as np
import soundfile as sf
from align_lyrics import RATE, active_region, align, intervals, locate, vocals


class CatalogTiming(unittest.TestCase):
    def test_phrase_separated_from_next_pickup(self):
        levels = np.full(600, -80.0)
        levels[25:332] = -14
        levels[570:] = -19
        start, stop = active_region(levels, 0, 6, 6, -52)
        self.assertAlmostEqual(start, 0.21, places=2)
        self.assertAlmostEqual(stop, 3.39, places=2)
        self.assertGreater(6 - stop, 2)

    def test_sustained_second_phrase_is_not_an_outro(self):
        # Two phrases from the same catalog line, followed by a rest.
        levels = np.full(1000, -80.0)
        levels[42:314] = -15
        levels[502:835] = -17
        start, stop = active_region(levels, 0.15, 9.97, 8, -54)
        self.assertAlmostEqual(start, 0.38, places=2)
        self.assertAlmostEqual(stop, 8.42, places=2)
        spans = intervals(start, stop, [0.4, 0.86, 1.08, 2.68, 4.96, 5.26, 6.14], levels)
        self.assertEqual(len(spans), 8)
        self.assertAlmostEqual(spans[3][1], 3.21, places=2)
        self.assertAlmostEqual(spans[4][0], 4.98, places=2)
        self.assertEqual(spans[-1][1], stop)

    def test_multiple_reentries_and_held_syllables(self):
        db = np.full(800, -70.0)
        db[0:300] = db[470:600] = db[680:] = -13
        db[110:140] = -70  # A brief dip inside a word.
        spans = intervals(0, 8, [0.6, 2.62, 5.57, 7.3], db)
        self.assertEqual(spans[1], (0.6, 3.07))
        self.assertEqual(spans[2], (4.66, 6.07))
        self.assertEqual(spans[3], (6.76, 7.3))
        self.assertTrue(all(a[1] <= b[0] for a, b in itertools.pairwise(spans)))
        self.assertEqual(intervals(0, 3, [], db), [(0.0, 3.0)])

    def test_long_instrumental_and_trailing_noise_stay_out(self):
        levels = np.full(4000, -80.0)
        levels[25:255] = -14
        levels[630:649] = -18
        levels[2200:2480] = -16
        self.assertEqual(active_region(levels, 0, 40, 4, -52), (0.21, 2.62))

    def test_quiet_and_overlong_phrases_are_unassigned(self):
        self.assertIsNone(active_region(np.full(380, -80.0), 0, 3.8, 4, -56))
        self.assertIsNone(active_region(np.full(4200, -15.0), 0, 42, 10, -56))
        self.assertIsNone(active_region(np.full(240, -15.0), 0, 0.12, 8, -56))

    def test_subword_jumps_must_be_ordered(self):
        db = np.full(400, -10.0)
        self.assertIsNone(intervals(0, 2, [0.64, 0.3], db))
        self.assertIsNone(intervals(0, 2, [float("nan")], db))
        self.assertIsNone(intervals(0, 2, [0.9, 0.9, 0.9, 0.9], db))
        spans = intervals(1, 2, [0.11, 0.11, 0.73], db)
        self.assertEqual(len(spans), 4)
        self.assertTrue(all(1 <= a < b <= 2 for a, b in spans))
        self.assertTrue(all(a[1] <= b[0] for a, b in itertools.pairwise(spans)))

    def test_secondary_window_resolves_bunched_tokens(self):
        with patch(
            "align_lyrics.alignment",
            side_effect=[np.array([0.5, 0.5]), np.array([0.39, 0.7])],
        ) as aligner:
            marks = locate(None, None, np.zeros(2 * RATE), ["go", "and", "go"], 0, 1.3)
        self.assertEqual(aligner.call_count, 2)
        np.testing.assert_array_equal(marks, [0.39, 0.7])

    def test_text_punctuation_notes_and_existing_word_data_are_preserved(self):
        lines = [
            {"text": "♪", "start": 0.0, "end": 1.0},
            {"text": "Čuj,  moj glas!", "start": 1.0, "end": 3.0},
            {
                "text": "Oh",
                "start": 3.0,
                "end": 4.0,
                "words": [{"text": "Oh", "start": 3.0, "end": 3.9}],
            },
            {"text": "Leave intact", "start": 4.0, "end": 5.0},
        ]
        before = copy.deepcopy(lines)
        with (
            patch("align_lyrics.locate", side_effect=[np.array([0.42, 1.38]), None]),
            patch("faster_whisper.tokenizer.Tokenizer"),
            patch("align_lyrics.language_for", return_value="hr"),
        ):
            result = align(
                {"lyrics": lines, "duration": 5.0}, np.full(5 * RATE, 0.35), Mock()
            )
        self.assertEqual(lines, before)
        self.assertEqual([r["text"] for r in result], [r["text"] for r in before])
        self.assertEqual(
            [w["text"] for w in result[1]["words"]], ["Čuj,", "moj", "glas!"]
        )
        self.assertEqual([w["start"] for w in result[1]["words"]], [1.0, 1.42, 2.38])
        self.assertEqual(result[0], before[0])
        self.assertEqual(result[2:], before[2:])

    def test_stereo_inputs_must_match(self):
        with TemporaryDirectory() as root:
            a, b = (Path(root) / f"{k}.flac" for k in ("lead", "backing"))
            sf.write(a, np.zeros((44100, 2)), 44100)
            sf.write(b, np.zeros((44000, 2)), 44100)
            with self.assertRaises(ValueError):
                vocals(a, b, 1)
            sf.write(b, np.ones((44100, 2)) * 0.5, 44100)
            wave = vocals(a, b, 1)
            self.assertEqual(len(wave), RATE)
            self.assertAlmostEqual(float(np.mean(wave)), 0.275, places=3)


if __name__ == "__main__":
    unittest.main()
