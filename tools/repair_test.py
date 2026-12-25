"""Synthetic regressions for conservative timing, gap and transcription repairs."""

import io
import os
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from repair import _collect_segments, estimate, progress, propose, repair


def line(i):
    start = 1.0 + i * 4.0
    tokens = [
        dict(text=f"word{i}-{k}", start=start + k * 0.5, end=start + (k + 1) * 0.5)
        for k in range(3)
    ]
    return dict(
        text=" ".join(w["text"] for w in tokens),
        start=start,
        end=start + 1.5,
        words=tokens,
    )


def fixture():
    rows = [line(i) for i in range(18)]
    obs = [dict(**w, confidence=0.95) for l in rows for w in l["words"]]
    return dict(duration=78, lyrics=rows), obs


class Repairs(unittest.TestCase):
    def test_language_override_replaces_the_whole_draft_without_wrong_hints(self):
        song, obs = fixture()
        song["lyricsDraft"] = True
        fresh = [line(i) for i in range(15)]
        with (
            TemporaryDirectory() as folder,
            patch("repair.inspect_vocals", return_value=(fresh, obs, "Speech")) as speech,
            patch("repair.for_repair") as catalog,
            patch("repair.review_words") as review,
        ):
            body = dict(song=song, reasons=["wrong_language"], targetLanguage="hr",
                        folder=folder, output=folder, position=27.26,
                        lyricContext={"context": "stale", "credit": "old"})
            result = repair(body)
            self.assertEqual(result["lyrics"], fresh)
            self.assertEqual(result["transcribedLanguage"], "hr")
            speech.assert_called_once_with(song, Path(folder), "", None, target_language="hr")
            catalog.assert_not_called()
            review.assert_not_called()
            desktop = {**body, "reasons": ["wrong_words"], "note": "[language=hr]"}
            del desktop["targetLanguage"]
            self.assertEqual(repair(desktop)["lyrics"], fresh)
            speech.return_value = ([line(1)], obs, "Speech")
            self.assertNotIn("lyrics", repair(body))
            for draft, edited in [(False, False), (True, True)]:
                speech.reset_mock()
                song.update(lyricsDraft=draft, lyricsEdited=edited)
                self.assertNotIn("lyrics", repair(body))
                self.assertNotIn("lyrics", repair({**body, "reasons": ["wrong_language", "early"]}))
                speech.assert_not_called()
            with self.assertRaises(ValueError):
                repair({**body, "targetLanguage": "invalid"})

    def test_instrumental_needs_explicit_lyric_feedback(self):
        with TemporaryDirectory() as folder, patch("repair.inspect_vocals") as speech:
            body = dict(song=dict(instrumental=True, lyrics=[], duration=30),
                        folder=folder, output=folder, reasons=["other"], note="Missing bass")
            self.assertNotIn("lyrics", repair(body))
            speech.assert_not_called()
            speech.return_value = ([line(0)], [], "Speech")
            with patch("repair.for_repair", return_value=(None, None)), patch.dict(os.environ, PJEVO_OFFLINE="1"):
                repair({**body, "reasons": ["missing_lyrics"]})
            speech.assert_called_once()

    def test_decoder_progress_is_opt_in_bounded_and_monotonic(self):
        samples = [0, 10, 5, float("nan"), *range(101), 1000]
        segments = [SimpleNamespace(end=t, text="private") for t in samples]
        for enabled in ("", "0", "1"):
            log = io.StringIO()
            with (
                patch.dict(os.environ, PJEVO_REPAIR_PROGRESS=enabled),
                redirect_stderr(log),
            ):
                result = _collect_segments(iter(segments), 100, progress("lyrics"))
            self.assertEqual(result, segments)
            if enabled != "1":
                self.assertEqual(log.getvalue(), "")
                continue
            lines = log.getvalue().splitlines()
            for entry in lines:
                self.assertRegex(entry, r"^pjevo-repair lyrics \d+ transcribe$")
            values = [int(entry.split()[2]) for entry in lines]
            self.assertEqual(values, sorted(set(values)))
            self.assertEqual((values[0], values[-1]), (20, 80))
            self.assertLessEqual(len(values), 31)

    def test_combined_progress_never_includes_private_fields(self):
        song, obs = fixture()
        song.update(lyricsDraft=True, externalId="private")
        log = io.StringIO()
        with (
            TemporaryDirectory() as folder,
            patch.dict(
                os.environ,
                PJEVO_REPAIR_PROGRESS="1",
                PJEVO_OFFLINE="0",
                PJEVO_ASTRA="codex",
            ),
            patch("repair_parts.repair_parts", return_value=(None, "Checked.")),
            patch("repair.for_repair", return_value=(None, None)),
            patch(
                "repair.inspect_vocals",
                return_value=(song["lyrics"], obs, "Whisper test"),
            ),
            patch("repair.review_words", return_value=(song["lyrics"], 0)),
            patch("repair_audio.repair_audio", return_value={"summary": "Checked."}),
            redirect_stderr(log),
        ):
            repair(
                {
                    "song": song,
                    "folder": folder,
                    "output": folder,
                    "reasons": ["wrong_words", "artifacts", "wrong_part"],
                    "partPositions": [3],
                    "allowLookup": True,
                    "note": "private",
                }
            )
        self.assertEqual(
            log.getvalue().splitlines(),
            [
                "pjevo-repair parts 0 read",
                "pjevo-repair parts 100 done",
                "pjevo-repair lyrics 0 catalog",
                "pjevo-repair lyrics 84 compare",
                "pjevo-repair lyrics 90 review",
                "pjevo-repair lyrics 100 done",
                "pjevo-repair audio 0 read",
                "pjevo-repair audio 100 done",
            ],
        )

    def test_part_report_only_rechecks_singers_using_aligned_words(self):
        song, _ = fixture()
        aligned = [line(4)]
        proposal = {"count": 2, "segments": []}
        with (
            TemporaryDirectory() as folder,
            patch("repair.inspect_vocals") as transcription,
            patch("repair.for_repair") as catalog,
            patch("repair.review_words") as online,
            patch(
                "repair_parts.repair_parts", return_value=(proposal, "Adjusted.")
            ) as check,
        ):
            result = repair(
                dict(
                    song=song,
                    folder=folder,
                    output=folder,
                    reasons=["wrong_part"],
                    partLyrics=aligned,
                    partPositions=[0, 27.42],
                )
            )
            check.assert_called_once_with(
                {**song, "lyrics": aligned}, Path(folder), [0, 27.42]
            )
            self.assertEqual(result, {"singers": proposal, "summary": "Adjusted."})
            self.assertEqual(song["lyrics"][0], line(0))
            for other in (transcription, catalog, online):
                other.assert_not_called()

    def test_drift_ignores_outliers_and_preserves_original(self):
        song, obs = fixture()
        for w in obs:
            w["start"] = 1.015 * w["start"] + 0.06
        for w in obs[9:12]:
            w["start"] -= 2
        updated, _ = propose(song, {"drift"}, song["lyrics"], obs)
        self.assertAlmostEqual(updated[-1]["start"], 70.102, delta=0.03)
        self.assertEqual(song["lyrics"][-1]["start"], 69.0)
        self.assertEqual(updated[6]["text"], song["lyrics"][6]["text"])

    def test_avoid_accidental_drift(self):
        song, obs = fixture()
        self.assertIsNone(propose(song, {"drift"}, song["lyrics"], obs)[0])
        self.assertIsNone(estimate([(1, 4), (2, 2)], 100))
        self.assertIsNone(estimate([(t, t * 0.5) for t in range(70)], 100))

    def test_offset_direction(self):
        song, obs = fixture()
        for w in obs:
            w["start"] += 0.32
        self.assertIsNone(propose(song, {"late"}, song["lyrics"], obs)[0])
        self.assertAlmostEqual(
            propose(song, {"early"}, song["lyrics"], obs)[0][0]["start"], 1.32
        )

    def test_word_substitution_uses_confident_neighbors(self):
        song, obs = fixture()
        obs[7]["text"] = "corrected"
        fixed, _ = propose(song, {"wrong_words"}, song["lyrics"], obs)
        self.assertEqual(fixed[2]["words"][1]["text"], "corrected")
        obs[7]["confidence"] = 0.25
        self.assertIsNone(propose(song, {"wrong_words"}, song["lyrics"], obs)[0])

    def test_insert_only_in_real_gap(self):
        song, obs = fixture()
        draft = list(song["lyrics"])
        song["lyrics"].pop(7)
        updated, _ = propose(song, {"missing_lyrics"}, draft, obs)
        self.assertEqual(updated, draft)
        self.assertIsNone(propose(song, {"missing_lyrics"}, [], [])[0])


if __name__ == "__main__":
    unittest.main()
