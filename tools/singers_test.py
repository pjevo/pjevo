"""Offline regression tests for anonymous, per-recording lead parts."""

import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
import soundfile as sf

if __package__:
    from . import singers
else:
    import singers


def observations(roles, *, rest_after=None):
    """Make distinct but imperfect clusters with realistic observation spacing."""
    rng = np.random.default_rng(42)
    vectors = np.eye(32)[roles] + rng.normal(0, 0.018, (len(roles), 32))
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
    times = 1.5 + np.arange(len(roles)) * 1.25
    if rest_after is not None:
        times[rest_after:] += 9
    duration = times[-1] + 1.5
    energy = np.full(round(duration * 100), -20.0)
    return times, vectors, energy, duration


class EstimatedParts(unittest.TestCase):
    def timeline(self, data, expected):
        result = singers.estimate(*data)
        self.assertIsNotNone(result)
        self.assertEqual(set(result), {"count", "segments"})
        parts = result["segments"]
        self.assertEqual([p["singer"] for p in parts], expected)
        self.assertEqual(result["count"], len(set(expected)))
        self.assertLessEqual(result["count"], 6)
        ids = list(dict.fromkeys(p["singer"] for p in parts))
        self.assertEqual(ids, list(range(1, result["count"] + 1)))
        last = 0.0
        for part in parts:
            self.assertEqual(set(part), {"start", "end", "singer"})
            self.assertLessEqual(last, part["start"])
            self.assertGreater(part["end"], part["start"])
            self.assertLessEqual(part["end"], data[-1])
            last = part["end"]
        return parts

    def test_one_stable_lead_and_a_long_rest(self):
        self.timeline(observations([3] * 24), [1])
        self.timeline(observations([3] * 24, rest_after=12), [1, 1])

    def test_recurring_leads_ignore_brief_noise_and_keep_first_appearance_ids(self):
        # The second part is longer, but the first voice stays Part 1.
        # A two-window disturbance in the opening phrase should not split it.
        roles = [5] * 9 + [9] * 2 + [5] * 4 + [1] * 18 + [5] * 5 + [1] * 9
        parts = self.timeline(observations(roles), [1, 2, 1, 2])
        for before, after in zip(parts, parts[1:]):
            self.assertEqual(before["end"], after["start"])

    def test_uncertain_material_stays_unassigned(self):
        data = observations([0] * 10 + [2] * 5 + [1] * 10 + [0] * 2)
        one, two = self.timeline(data, [1, 2])
        # Five unrelated windows are too short to establish a third part.
        self.assertLess(one["end"], data[0][12])
        self.assertGreater(two["start"], data[0][12])
        # Even a close match to the first lead is too brief at the end.
        self.assertLess(two["end"], data[0][-1])

    def test_no_stable_turn(self):
        for roles, rest in [([0] * 7, None), ([0, 1] * 15, None), ([0] * 10, 5)]:
            with self.subTest(length=len(roles), rest=rest):
                self.assertIsNone(singers.estimate(*observations(roles, rest_after=rest)))

    def test_six_part_cap_prefers_longer_turns(self):
        roles = [r for r in range(8) for _ in range(8 + r)]
        data = observations(roles)
        parts = self.timeline(data, [1, 2, 3, 4, 5, 6])
        self.assertGreater(parts[0]["start"], data[0][15])
        self.assertGreater(parts[-1]["end"], data[0][-1])

    def test_turn_boundary_prefers_a_nearby_quiet_gap(self):
        data = observations([0] * 10 + [1] * 10)
        data[2][1370:1390] = -65
        one, two = self.timeline(data, [1, 2])
        self.assertEqual(one["end"], two["start"])
        self.assertAlmostEqual(one["end"], 13.8, delta=0.1)


class ShortReplies(unittest.TestCase):
    def phrase(self, gap=1):
        # A sustained voice, two strong matches to a different voice, then
        # a noisy pause before that voice resumes. Preserve chronological IDs.
        scores = np.array(
            [[0.35, 0.7]] * 9
            + [[0.72, 0.45], [0.68, 0.49]]
            + [[0.50, 0.73]] * gap
            + [[0.7, 0.35]] * 9
        )
        times = np.arange(len(scores)) * 1.25 + 96.5
        energy = np.full(14000, -18.0)
        energy[10630:10650] = -60
        energy[10995 : 11050 + (gap - 1) * 125] = -45
        return times, scores, energy

    def test_strong_reply_uses_the_breath_before_the_phrase(self):
        for gap in (1, 2):
            times, scores, energy = self.phrase(gap)
            if gap == 1:
                times[12:] += 1.25  # a skipped silent observation
            result = singers._timeline(times, scores, energy, 140)
            one, two = result["segments"]
            self.assertEqual((one["singer"], two["singer"]), (1, 2))
            self.assertEqual(one["end"], two["start"])
            self.assertAlmostEqual(two["start"], 106.44, delta=0.1)

    def test_ambiguous_window_can_interrupt_an_outgoing_phrase_too(self):
        times, scores, energy = self.phrase()
        scores[11] = [0.51, 0.52]
        energy[10995:11050] = -18
        one, two = singers._timeline(
            140 - times[::-1], scores[::-1], energy[::-1], 140
        )["segments"]
        self.assertAlmostEqual(one["end"], 140 - 106.44, delta=0.1)
        self.assertEqual(one["end"], two["start"])

    def test_require_two_clear_voiced_matches_and_nearby_support(self):
        for reason in ("weak", "close", "quiet", "contradiction", "long rest", "sparse", "third"):
            with self.subTest(reason=reason):
                times, scores, energy = self.phrase()
                if reason == "weak":
                    scores[9] = [0.41, 0.05]
                elif reason == "close":
                    scores[9] = [0.72, 0.69]
                elif reason == "quiet":
                    energy[10740:10810] = -65
                elif reason == "contradiction":
                    energy[10995:11050] = -18
                elif reason == "long rest":
                    times[12:] += 5
                elif reason == "sparse":
                    times[10:] += 1.25
                else:
                    scores = np.pad(scores, ((0, 0), (0, 1)))
                    scores[9:11] = [0.2, 0.3, 0.75]
                result = singers._timeline(times, scores, energy, 140)
                self.assertEqual(result["count"], 2)
                self.assertGreater(result["segments"][1]["start"], times[10])


class InsufficientAudio(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.lead = self.root / "lead.flac"
        self.model = self.root / "singer.onnx"
        self.model.touch()
        env = patch.dict(os.environ, PJEVO_MODELS=str(self.root))
        env.start()
        self.addCleanup(env.stop)
        self.rate = 44100
        self.t = np.arange(12 * self.rate) / self.rate

    def write(self, signal):
        sf.write(self.lead, np.column_stack((signal, signal)), self.rate, subtype="PCM_24")

    def test_missing_model(self):
        self.model.unlink()
        self.assertIsNone(singers.analyze(self.lead))

    def test_silent_recording_skips_features_and_inference(self):
        self.write(np.zeros_like(self.t))
        with (
            patch.object(singers, "_features") as features,
            patch.object(singers, "_embed") as embed,
        ):
            self.assertIsNone(singers.analyze(self.lead))
            features.assert_not_called()
            embed.assert_not_called()

    def test_no_active_windows_and_too_few_windows_skip_inference(self):
        tone = 0.2 * np.sin(2 * np.pi * 220 * self.t)
        # Sparse pulses exceed the recording-level energy threshold, but never
        # fill enough of a three-second window to warrant running the model.
        for mode, signal in [
            ("sparse", tone * (self.t % 1 < 0.2)),
            ("short", tone[: round(11.5 * self.rate)]),
        ]:
            with self.subTest(mode=mode):
                self.write(signal)
                frames = len(signal) // (self.rate // 100)
                bank = np.zeros((frames, 80), dtype=np.float32)
                with (
                    patch.object(singers, "_features", return_value=bank) as features,
                    patch.object(singers, "_embed") as embed,
                ):
                    self.assertIsNone(singers.analyze(self.lead))
                    features.assert_called_once()
                    embed.assert_not_called()


if __name__ == "__main__":
    unittest.main()
