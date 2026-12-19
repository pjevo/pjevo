"""Offline rate-limit tests at the transport, catalog and repair boundaries."""

import os
import unittest
from email.utils import formatdate
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError

from lyric_context import saved_sheet
from rate_limits import RateLimited, retry_after
from repair import repair
from repair_words_test import line, setup
from review import _check_cli_limit, codex_edits


class TransportLimitTests(unittest.TestCase):
    @patch("rate_limits.time.time", return_value=1700000000.2)
    def test_retry_after(self, _clock):
        self.assertEqual(retry_after(" 125 "), 125)
        self.assertEqual(retry_after(formatdate(1700000123, usegmt=True)), 123)
        self.assertEqual(retry_after(formatdate(1600000000, usegmt=True)), 0)
        for value in (None, "-12", "invalid", "0.1"):
            self.assertIsNone(retry_after(value))


@patch.dict(os.environ, {"PJEVO_OFFLINE": "0", "PJEVO_ASTRA": "codex"})
class RepairLimitTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.body = setup(temp.name)

    @patch("repair_audio.repair_audio")
    @patch(
        "repair_parts.repair_parts",
        return_value=({"count": 2, "segments": []}, "Checked parts."),
    )
    @patch("repair.inspect_vocals")
    def test_defer_whole_job_including_partial_success(
        self, inspect, parts, audio
    ):
        self.body.update(
            partPositions=[0],
            reasons=["wrong_part", "wrong_words", "artifacts"],
            lyricContext={"context": "Cached words", "credit": "Example"},
            cooldowns={"music": 15},
        )
        limits = [
            {"provider": "lrclib", "retryAfter": 30},
            {"provider": "music", "retryAfter": 15, "known": True},
        ]
        self.body["catalogSheet"] = {"rateLimit": limits[0], "rateLimits": limits}
        self.assertEqual(repair(self.body), self.body["catalogSheet"])
        parts.assert_called_once()
        inspect.assert_not_called()
        audio.assert_not_called()

    @patch("repair.review_words")
    @patch("repair.inspect_vocals", return_value=([], [], "Whisper test"))
    def test_verified_alternative_works_and_limit_is_not_cached(
        self, _inspect, review
    ):
        self.body["cooldowns"] = {"astra": 60}
        sheet = {
            "lyrics": [line("The blue boat")],
            "credit": "Music catalog · LyricFind",
        }
        limit = {"provider": "lrclib", "retryAfter": 20}
        self.body["catalogSheet"] = dict(sheet, rateLimit=limit)
        result = repair(self.body)
        self.assertTrue(result["catalogVerified"])
        self.assertEqual(result["lyrics"], sheet["lyrics"])
        self.assertEqual(result["rateLimit"], limit)
        self.assertEqual(saved_sheet(self.body), sheet)
        self.assertNotIn("rateLimit", repair(self.body))
        review.assert_not_called()

    @patch("repair.inspect_vocals", side_effect=ValueError)
    def test_analysis_failure_cannot_mask_active_limit(self, _inspect):
        limit = {"provider": "lrclib", "retryAfter": 20}
        self.body["catalogSheet"] = {
            "lyrics": [line("The blue boat")],
            "credit": "Music catalog · LyricFind",
            "rateLimit": limit,
        }
        self.assertEqual(repair(self.body), {"rateLimit": limit})

    @patch("repair.inspect_vocals", return_value=([], [], "Whisper test"))
    def test_known_astra_limit_skips_expensive_work_but_not_offline(self, inspect):
        self.body.update(allowLookup=False, cooldowns={"astra": 60})
        expected = {"provider": "astra", "retryAfter": 60, "known": True}
        self.assertEqual(repair(self.body), {"rateLimit": expected})
        inspect.assert_not_called()
        with patch.dict(os.environ, {"PJEVO_OFFLINE": "1"}):
            self.assertNotIn("rateLimit", repair(self.body))
        inspect.assert_called_once()

    @patch.dict(os.environ, {"PJEVO_ASTRA": "api", "OPENAI_API_KEY": "fake"})
    @patch("review.urlopen")
    @patch("repair.inspect_vocals")
    def test_astra_api_waits_instead_of_using_local_draft(self, inspect, send):
        self.body["allowLookup"] = False
        self.body.pop("position")
        draft = [line("The blue boat")]
        heard = [dict(w, confidence=0.98) for w in draft[0]["words"]]
        inspect.return_value = (draft, heard, "Whisper test")
        send.side_effect = HTTPError(
            "https://example.invalid",
            429,
            "Too Many Requests",
            {"Retry-After": "45"},
            None,
        )
        self.assertEqual(
            repair(self.body), {"rateLimit": {"provider": "astra", "retryAfter": 45}}
        )
        send.assert_called_once()

    @patch("review.shutil.which", return_value="/fake")
    @patch("review.subprocess.run")
    def test_codex_cli_only_recognizes_service_limits(self, run, _tool):
        run.side_effect = [
            SimpleNamespace(returncode=0, stdout=b"ChatGPT", stderr=b""),
            SimpleNamespace(
                returncode=1,
                stdout="",
                stderr="ERROR: status 429 Too Many Requests\nRetry-After: 30",
            ),
        ]
        with self.assertRaises(RateLimited) as caught:
            codex_edits("fixture", {})
        self.assertEqual(
            caught.exception.limit, {"provider": "astra", "retryAfter": 30}
        )
        for diagnostic, wait in [
            ("You've hit your usage limit.", None),
            ('{"code":"usage_limit_reached","resets_in_seconds":90}', 90),
            (b"Rate limit exceeded. Try again in 1.25s", 2),
        ]:
            with self.assertRaises(RateLimited) as caught:
                _check_cli_limit(diagnostic)
            self.assertEqual(caught.exception.limit["retryAfter"], wait)
        prompt = 'fixture\n{"lines":[[1,"HTTP 429"]]}'
        _check_cli_limit(prompt + "\nERROR: login failed", prompt)


if __name__ == "__main__":
    unittest.main()
