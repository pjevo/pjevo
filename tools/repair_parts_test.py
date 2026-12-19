"""Offline regression tests for local corrections to an existing vocal timeline."""

import io
import os
import unittest
from contextlib import redirect_stderr
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import numpy as np
import singers
from repair_parts import repair_parts


class PartRepairTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, PJEVO_MODELS=str(self.folder)))
        (self.folder / "singer.onnx").touch()
        self.lead = self.folder / "repair-abc-lead.flac"
        self.lead.touch()
        self.song = {
            "duration": 140,
            "audio": {"lead": "/audio/song/" + self.lead.name + "?v=3"},
            "singers": {
                "count": 3,
                "segments": [
                    {"start": 0, "end": 32, "singer": 1},
                    {"start": 34, "end": 70, "singer": 2},
                    {"start": 70, "end": 80, "singer": 3, "ensemble": True},
                    {"start": 80, "end": 140, "singer": 1},
                ],
            },
        }
        self.energy = np.full(14000, -18.0)
        for t in (2935, 9335, 9665):
            self.energy[t - 5 : t + 6] = -60
        self.read = self.enterContext(
            patch.object(
                singers, "_read_stem", return_value=(np.zeros(1), self.energy, 140.0)
            )
        )
        self.enterContext(patch.object(singers, "_features", return_value=None))
        # Simulated normalized embeddings: a handoff, then a short return.
        self.voice = lambda t: (
            [0.0, 1.0] if 30 <= t < 70 or 94 <= t <= 96 else [1.0, 0.0]
        )
        self.embed = self.enterContext(
            patch.object(
                singers,
                "_embed",
                side_effect=lambda model, bank, positions: np.stack(
                    [self.voice((p + 150) / 100) for p in positions]
                ),
            )
        )

    def test_move_late_change_and_preserve_unreported_return(self):
        original = deepcopy(self.song)
        proposal, summary = repair_parts(self.song, self.folder, [30])
        self.assertEqual(self.song, original)
        self.read.assert_called_once_with(self.lead)
        self.assertNotRegex(summary, r"[/\\]")
        self.assertEqual(proposal["count"], 3)
        a, b, *rest = proposal["segments"]
        self.assertEqual(a["end"], 29.35)
        self.assertEqual(b["start"], a["end"])
        self.assertEqual(rest, original["singers"]["segments"][2:])

    def test_missed_return_and_boundary_in_one_batch(self):
        reports = [94, 30, 30.05, 30, 94.12]
        proposal, summary = repair_parts(self.song, self.folder, reports)
        self.embed.assert_called_once()
        self.assertIn("2 vocal changes", summary)
        turns = proposal["segments"]
        self.assertEqual([x["singer"] for x in turns], [1, 2, 3, 1, 2, 1])
        self.assertEqual(turns[2], self.song["singers"]["segments"][2])
        self.assertEqual(turns[4], {"start": 93.35, "end": 96.65, "singer": 2})
        self.assertEqual(turns[3]["end"], 93.35)
        self.assertEqual(turns[5]["start"], 96.65)
        self.song["singers"] = proposal
        self.unchanged(reports)

    def test_move_early_change_and_respect_word_onset(self):
        self.voice = lambda t: [0.0, 1.0] if 36.25 <= t < 70 else [1.0, 0.0]
        self.energy[3660:3671] = -60
        self.song["lyrics"] = [{"start": 35, "words": [{"start": 36.60}]}]
        proposal, _ = repair_parts(self.song, self.folder, [36])
        self.assertEqual(proposal["segments"][0]["end"], 36.58)
        self.assertEqual(proposal["segments"][1]["start"], 36.58)

    def unchanged(self, positions):
        proposal, summary = repair_parts(self.song, self.folder, positions)
        self.assertIsNone(proposal)
        self.assertNotRegex(summary, r"[/\\]")

    def test_uncertain_or_brief_matches(self):
        for other in ([0.70, 0.71], [0.99, 0.01]):
            self.voice = lambda t, other=other: (
                other
                if 30 <= t <= 32
                else [0.0, 1.0]
                if 32 < t < 70 or t == 94
                else [1.0, 0.0]
            )
            self.unchanged([30, 94, 94.01, 94.02, 94.03, 94.04])
        self.voice = lambda t: [1.0, 0.0]
        self.unchanged([30])

    def test_no_evidence_or_no_safe_cut(self):
        self.unchanged([50])
        self.unchanged([75])
        self.energy[:] = -18
        self.unchanged([30, 94])
        self.energy[:] = -60
        self.unchanged([30])

    def test_missing_reference_or_position(self):
        self.unchanged([float("nan"), -1, 200, True])
        for segment in self.song["singers"]["segments"]:
            segment["ensemble"] = True
        self.unchanged([30])
        self.song["singers"] = None
        self.unchanged([30])
        self.read.assert_not_called()

    def hidden_guest(self, gap=False):
        lead = {"start": 0, "end": 140, "singer": 1}
        segments = [dict(lead, end=39), dict(lead, start=49)] if gap else [lead]
        self.song["singers"] = {"count": 1, "segments": segments}
        self.voice = lambda t: [0.0, 1.0] if 40 <= t <= 48 else [1.0, 0.0]
        for t in (3900, 4900):
            self.energy[t - 5 : t + 6] = -60

    def test_discovers_a_second_lead_inside_one_turn_and_in_a_gap(self):
        for gap in (False, True):
            self.hidden_guest(gap)
            original = deepcopy(self.song)
            result, summary = repair_parts(self.song, self.folder, [41.09])
            self.assertEqual(self.song, original)
            self.assertEqual(result["count"], 2)
            self.assertIn("Part 2", summary)
            a, guest, b = result["segments"]
            self.assertEqual(guest["singer"], 2)
            self.assertAlmostEqual(guest["start"], 39, delta=0.05)
            self.assertAlmostEqual(guest["end"], 49, delta=0.05)
            self.assertEqual(a, {"start": 0, "end": guest["start"], "singer": 1})
            self.assertEqual(b, {"start": guest["end"], "end": 140, "singer": 1})
            self.song["singers"] = result
            self.unchanged([41.09])

    def test_progress_observes_real_batches_without_repeating_inference(self):
        self.hidden_guest()

        def batched(model, bank, positions):
            rows = []
            for i in range(0, len(positions), 8):
                rows.extend(self.voice((p + 150) / 100) for p in positions[i : i + 8])
            return np.stack(rows)

        self.embed.side_effect = batched
        log = io.StringIO()
        with patch.dict(os.environ, PJEVO_REPAIR_PROGRESS="1"), redirect_stderr(log):
            proposal, _ = repair_parts(self.song, self.folder, [44])
        self.embed.assert_called_once()
        self.assertEqual(proposal["count"], 2)
        lines = log.getvalue().splitlines()
        self.assertGreater(sum(row.endswith(" analyze") for row in lines), 2)
        self.assertTrue(lines[-1].endswith(" discover"))
        values = [int(entry.split()[2]) for entry in lines]
        self.assertEqual(values, sorted(set(values)))
        for entry in lines:
            self.assertRegex(
                entry, r"^pjevo-repair parts \d+ (read|sample|analyze|match|discover)$"
            )

    def test_discovery_preserves_backing_and_existing_role_numbers(self):
        self.hidden_guest()
        self.song["singers"] = {
            "count": 3,
            "segments": [
                {"start": 0, "end": 70, "singer": 1},
                {"start": 70, "end": 80, "singer": 2, "ensemble": True},
                {"start": 80, "end": 140, "singer": 3},
            ],
        }
        self.voice = lambda t: (
            [0, 0, 1.0] if t > 80 else [0, 1.0, 0] if 40 <= t <= 48 else [1.0, 0, 0]
        )
        result, _ = repair_parts(self.song, self.folder, [44])
        self.assertEqual(result["count"], 4)
        self.assertEqual(result["segments"][1]["singer"], 4)
        self.assertEqual(result["segments"][-2:], self.song["singers"]["segments"][-2:])

    def test_discovery_requires_a_nearby_mark_clear_lead_and_reliable_edges(self):
        self.hidden_guest()
        self.unchanged([53])
        self.unchanged([10])
        self.energy[:] = -18
        self.unchanged([42])
        self.hidden_guest()
        for guest in ([1.0, 0.0], [0.68, 0.73]):
            self.voice = lambda t, z=guest: z if 40 <= t <= 48 else [1.0, 0.0]
            self.unchanged([44])
        # A brief interjection and two mismatched sounds do not establish a singer.
        self.voice = lambda t: [0.0, 1.0] if 41 <= t < 43 else [1.0, 0.0]
        self.unchanged([42])
        self.voice = lambda t: (
            [0, 1.0, 0]
            if 40 <= t < 44
            else [0, 0, 1.0]
            if 44 <= t <= 48
            else [1.0, 0, 0]
        )
        self.unchanged([44])

    def test_unavailable_lead(self):
        self.lead.unlink()
        self.unchanged([30])
        self.lead.symlink_to(self.folder / "singer.onnx")
        self.unchanged([30])
        self.read.assert_not_called()


if __name__ == "__main__":
    unittest.main()
