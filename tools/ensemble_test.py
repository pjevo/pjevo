"""Synthetic co-vocal phrase tests, using neither raw recordings nor voiceprints."""

import unittest
from unittest.mock import patch

import numpy as np

if __package__:
    from . import singers as sg
else:
    import singers as sg


class CoVocals(unittest.TestCase):
    def setUp(self):
        self.lead = np.full(10000, -20.0)
        self.lead[6000:8500] = -75
        self.backing = np.full_like(self.lead, -75)
        for a, b in [(1200, 2200), (4200, 5200), (6700, 8100)]:
            self.backing[a:b] = -21
        self.times = np.r_[np.arange(1, 60, 1.25), np.arange(86, 99, 1.25)]
        self.leads = np.eye(4)[(self.times >= 86).astype(int)]
        self.base = {
            "count": 2,
            "segments": [
                {"start": 0, "end": 60, "singer": 1},
                {"start": 85, "end": 100, "singer": 2},
            ],
        }

    def run_candidate(self, group=2, different=False):
        def embed(model, bank, positions):
            labels = np.full(len(positions), group)
            if different:
                labels[positions > 6000] = 3
            return np.eye(4)[labels]

        with (
            patch.object(sg, "_features", return_value=np.zeros((10000, 4))),
            patch.object(sg, "_embed", side_effect=embed),
        ):
            return sg._ensemble(
                self.base, self.times, self.leads, self.lead, None, self.backing, None
            )

    def test_recurring_co_vocals_are_flagged_and_numbered_in_order(self):
        result = self.run_candidate()
        self.assertEqual(result["count"], 3)
        self.assertEqual(
            [s["singer"] for s in result["segments"]], [1, 2, 1, 2, 1, 2, 3]
        )
        for s in result["segments"]:
            if s["singer"] == 2:
                self.assertIs(s["ensemble"], True)
            else:
                self.assertNotIn("ensemble", s)
        for first, second in zip(result["segments"], result["segments"][1:]):
            self.assertLessEqual(first["end"], second["start"])
        self.assertEqual(self.base["count"], 2)
        self.assertEqual(len(self.base["segments"]), 2)

    def test_reject_doubles_or_unrelated_response(self):
        self.assertIs(self.run_candidate(group=0), self.base)
        self.assertIs(self.run_candidate(group=1), self.base)
        self.assertIs(self.run_candidate(different=True), self.base)

    def test_sparse_weak_or_unexposed_backing_skips_inference(self):
        initial = self.backing.copy()
        for a, b, db in [
            (1200, 2200, -75),
            (4200, 5200, -31),
            (6700, 8100, -75),
            (6700, 7600, -75),
        ]:
            self.backing = initial.copy()
            self.backing[a:b] = db
            with (
                self.subTest(a=a, b=b, db=db),
                patch.object(sg, "_features") as features,
            ):
                result = sg._ensemble(
                    self.base,
                    self.times,
                    self.leads,
                    self.lead,
                    None,
                    self.backing,
                    None,
                )
                self.assertIs(result, self.base)
                features.assert_not_called()

    def test_optional_analysis_failure_preserves_full_lead_result(self):
        recording = (None, self.lead, 100)
        with (
            patch.object(sg.Path, "is_file", return_value=True),
            patch.object(sg, "_read_stem", return_value=recording),
            patch.object(sg, "_features", return_value=np.zeros((10000, 4))),
            patch.object(sg, "_embed"),
            patch.object(sg, "estimate", return_value=self.base),
            patch.object(sg, "_ensemble", side_effect=RuntimeError("inference failed")),
        ):
            self.assertIs(sg.analyze("lead", "backing"), self.base)


if __name__ == "__main__":
    unittest.main()
