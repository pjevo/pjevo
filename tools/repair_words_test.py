"""Offline smoke tests for the text-only online review boundary and lyric sources."""

import copy
import io
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from lyric_context import for_repair, hints, restore_spelling
from repair import repair
from repair_words import review_words
from review import request_edits


def line(text, start=1):
    tokens = [
        {"text": token, "start": start + i / 4, "end": start + (i + 1) / 4}
        for i, token in enumerate(text.split())
    ]
    return {"start": start, "end": tokens[-1]["end"], "text": text, "words": tokens}


def setup(root):
    folder = Path(root)
    out = folder / ".repair-test"
    out.mkdir()
    return dict(
        song=dict(
            id="id",
            artist="artist",
            externalId="abcdefghijk",
            duration=50,
            title="song",
            album="album",
            lyricsDraft=True,
            lyrics=[line("The blue bote")],
        ),
        reasons=["wrong_words"],
        output=str(out),
        folder=str(folder),
        allowLookup=True,
        note="private note",
        position=0,
    )


@patch.dict(os.environ, {"PJEVO_OFFLINE": "0", "PJEVO_ASTRA": "codex"})
class TextReview(unittest.TestCase):
    def test_confirmed_word_and_timing_preservation(self):
        rows = [line("The blue bote"), line("A private phrase", 35)]
        observed = [{"text": "boat", "start": 1.5, "confidence": 0.95}]
        edits = [
            dict(line=0, text="The blue boat"),
            dict(line=1, text="An entirely new line"),
        ]
        with patch("repair_words.request_edits", return_value=edits) as call:
            edited, n = review_words(rows, observed, 0)
            self.assertNotIn("private", json.dumps(call.call_args.args))
        self.assertEqual(n, 1)
        self.assertEqual(edited[0], line("The blue boat"))
        self.assertEqual(rows[0], line("The blue bote"))
        self.assertEqual(edited[1], rows[1])

    def test_rejects_rewrites_newlines_and_changed_token_count(self):
        rows = [line("The blue bote")]
        for text in ["A pirate attack", "The blue boat today", "The blue\nboat"]:
            with patch(
                "repair_words.request_edits", return_value=[dict(line=0, text=text)]
            ):
                self.assertEqual(review_words(rows, []), (rows, 0))

    def test_offline_never_touches_remote_or_credentials(self):
        with (
            patch.dict(os.environ, {"PJEVO_OFFLINE": "1"}),
            patch("review.codex_edits") as cli,
            patch("review.api_edits") as api,
        ):
            self.assertEqual(review_words([], []), ([], None))
            with self.assertRaises(RuntimeError):
                request_edits("check", [], "api")
            cli.assert_not_called()
            api.assert_not_called()

    def test_responses_api_explicit_only(self):
        data = {
            "status": "completed",
            "output": [
                {
                    "type": "message",
                    "content": [{"type": "output_text", "text": '{"edits":[]}'}],
                }
            ],
        }
        with (
            patch.dict(os.environ, {"OPENAI_API_KEY": "fake"}),
            patch(
                "review.urlopen", return_value=io.BytesIO(json.dumps(data).encode())
            ) as send,
            patch("review.codex_edits", return_value=[]) as cli,
        ):
            self.assertEqual(request_edits("check", []), [])
            send.assert_not_called()
            self.assertEqual(request_edits("check", [], "api"), [])
            cli.assert_called_once()
            req = send.call_args.args[0]
            self.assertEqual(req.full_url, "https://api.openai.com/v1/responses")
            body = json.loads(req.data)
            self.assertEqual(body["model"], "gpt-6.3-astra")
            self.assertFalse(body["store"])
            self.assertEqual(body["text"]["format"]["type"], "json_schema")

    def test_review_failure_keeps_local_proposal(self):
        with TemporaryDirectory() as root:
            data = setup(root)
            data["allowLookup"] = False
            data.pop("position")
            draft = [line("The blue boat")]
            heard = [dict(w, confidence=0.98) for w in draft[0]["words"]]
            with (
                patch(
                    "repair.inspect_vocals",
                    return_value=(draft, heard, "Whisper large-v3 turbo"),
                ),
                patch(
                    "repair_words.request_edits", side_effect=SystemExit("unavailable")
                ) as cmd,
            ):
                result = repair(data)
                self.assertNotIn("private note", str(cmd.call_args))
                self.assertNotIn(root, str(cmd.call_args))
            self.assertEqual(result["lyrics"], draft)
            self.assertIn("unavailable", result["summary"])
            self.assertNotIn("GPT", result["repairCredit"])

    def test_prioritize_verified_catalog_and_reuse_private_cache(self):
        with TemporaryDirectory() as root:
            data = setup(root)
            old = copy.deepcopy(data["song"])
            hit = {
                "lyrics": [line("The blue boat")],
                "credit": "Music catalog · LyricFind",
            }
            data["catalogSheet"] = hit
            with (
                patch.dict(os.environ, {"PJEVO_OFFLINE": "1"}),
                patch(
                    "repair.inspect_vocals",
                    return_value=([], [], "Whisper large-v3 turbo"),
                ),
                patch("review.codex_edits") as cli,
            ):
                result = repair(data)
                self.assertEqual(result["lyrics"], hit["lyrics"])
                self.assertTrue(result["catalogVerified"])
                self.assertEqual(data["song"], old)
                data.pop("catalogSheet", None)
                data["allowLookup"] = False
                data["lyricContext"] = result["lyricContext"]
                self.assertEqual(for_repair(data)[1], hit)
                data["song"]["title"] = "Other version"
                self.assertIsNone(for_repair(data)[1])
                cli.assert_not_called()

    def test_no_lookup_for_import_or_offline(self):
        with TemporaryDirectory() as root:
            data = setup(root)
            with patch.dict(os.environ, {"PJEVO_OFFLINE": "1"}):
                self.assertEqual(for_repair(data), (None, None))
            data["allowLookup"] = False
            self.assertEqual(for_repair(data), (None, None))

    def test_synced_sheet_beats_turbo_and_plain_cache_on_timing_report(self):
        with TemporaryDirectory() as root:
            data = setup(root)
            data["reasons"] = ["drift"]
            data["song"]["transcriptionModel"] = "Whisper large-v3 turbo"
            data["allowCatalog"] = True
            data["lyricContext"] = {
                "context": "old words",
                "credit": "Plain lyrics · Music catalog",
            }
            hit = {
                "lyrics": [line("The blue boat")],
                "credit": "Line timing · LRCLIB #42",
            }
            data["catalogSheet"] = hit
            with (
                patch.dict(os.environ, {"PJEVO_OFFLINE": "1"}),
                patch(
                    "repair.inspect_vocals",
                    return_value=([], [], "Whisper large-v3 turbo"),
                ),
                patch("repair.review_words") as cli,
            ):
                result = repair(data)
                self.assertEqual(result["lyrics"], hit["lyrics"])
                self.assertTrue(result["catalogVerified"])
                data.pop("lyricContext")
                data.pop("catalogSheet", None)
                data["allowLookup"] = False
                self.assertEqual(for_repair(data), (None, hit))
                data["allowCatalog"] = False
                self.assertEqual(for_repair(data), (None, None))
                cli.assert_not_called()

    def test_provider_failure_preserves_cached_plain_reference(self):
        with TemporaryDirectory() as root:
            data = setup(root)
            ref = {"context": "The blue boat", "credit": "Plain lyrics · Music catalog"}
            data["lyricContext"] = ref
            self.assertEqual(for_repair(data), (ref, None))
            data["allowLookup"] = False
            self.assertEqual(for_repair(data), (ref, None))

    def test_never_generate_replacement_text_for_catalog_or_manually_saved_words(self):
        with TemporaryDirectory() as root:
            data = setup(root)
            for draft, edited in [(False, False), (True, True)]:
                data["song"].update(lyricsDraft=draft, lyricsEdited=edited)
                data["catalogSheet"] = {"lyrics": [line("Ignore me")], "credit": "Music catalog · Test"}
                with patch("repair.inspect_vocals") as inspect:
                    self.assertNotIn("lyrics", repair(data))
                    inspect.assert_not_called()

    def test_hints_and_anchored_spelling(self):
        rows = [line("Vidim tri sume")]
        restore_spelling(rows, "Vidim tri šume")
        self.assertEqual(rows, [line("Vidim tri šume")])
        restore_spelling(rows, "These are unrelated words")
        self.assertEqual(rows, [line("Vidim tri šume")])
        self.assertIn("šume", hints("Vidim tri šume")["hotwords"])
        self.assertEqual(hints(""), {})
        self.assertLessEqual(len(hints("Long " * 10000)["hotwords"]), 320)


if __name__ == "__main__":
    unittest.main()
