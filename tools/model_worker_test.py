"""In-process protocol and model lifetime tests. No weights or recordings required."""

from contextlib import redirect_stderr
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch

import model_worker
import whisper_runtime


class WorkerTests(unittest.TestCase):
    def setUp(self):
        reuse = whisper_runtime.reuse_model
        self.addCleanup(setattr, whisper_runtime, "reuse_model", reuse)
        self.addCleanup(whisper_runtime._cached.cache_clear)
        whisper_runtime._cached.cache_clear()

    def serve(self, role, *requests):
        data = (json.dumps(request) + "\n" for request in requests)
        replies = []
        with redirect_stderr(io.StringIO()):
            model_worker.serve(role, data, replies.append)
        return replies

    def test_speech_reuses_model_without_reusing_lyrics(self):
        def transcribe(lead, context):
            return whisper_runtime.run_whisper(
                "test", lambda model: [{"text": str(lead) + context}]
            )

        with (
            patch("transcribe.transcribe", side_effect=transcribe),
            patch.object(whisper_runtime, "_cached", return_value=object()) as get_model,
            patch.object(whisper_runtime, "metal_available", return_value=True),
        ):
            replies = self.serve(
                "speech",
                {"task": "transcribe", "lead": "a", "input": {"context": "first"}},
                {"task": "transcribe", "lead": "b"},
            )
            self.assertEqual(get_model.call_count, 2)
        self.assertEqual(replies[0], "pjevo-ready")
        self.assertEqual(replies[1::2], ["pjevo-device whisper mps"] * 2)
        texts = [
            json.loads(row.removeprefix("pjevo-done "))["lyrics"][0]["text"]
            for row in replies[2::2]
        ]
        self.assertEqual(texts, ["afirst", "b"])

    def test_cached_load_and_gpu_failure_clear_session(self):
        whisper_runtime.reuse_model = True
        with (
            patch("faster_whisper.WhisperModel", side_effect=["first", "cpu", "new"]) as load,
            patch.object(whisper_runtime, "metal_available", return_value=True),
            redirect_stderr(io.StringIO()),
        ):
            def op(model):
                if model == "first":
                    raise RuntimeError("model error")
                return model

            self.assertEqual(whisper_runtime.run_whisper("local", str), "first")
            self.assertEqual(whisper_runtime.run_whisper("local", str), "first")
            self.assertEqual(load.call_count, 1)
            self.assertEqual(whisper_runtime.run_whisper("local", op), "cpu")
            self.assertEqual(whisper_runtime.run_whisper("local", op), "new")
            self.assertEqual([x.kwargs["device"] for x in load.call_args_list],
                             ["mps", "cpu", "mps"])

    def test_parts_inputs_are_isolated_and_failures_retire_worker(self):
        first = {"task": "parts", "lead": "a", "backing": "b", "out": "c"}
        with patch("split_vocals.main", side_effect=[None, RuntimeError("private")]) as run:
            replies = self.serve("parts", first, first, first)
            self.assertEqual(run.call_count, 2)
            self.assertEqual(run.call_args.args, (Path("a"), Path("b"), Path("c")))
            self.assertEqual(replies, ["pjevo-ready", "pjevo-done", "pjevo-failed"])
        self.assertEqual(self.serve("speech", first), ["pjevo-ready", "pjevo-failed"])

    def test_alignment_preserves_catalog_context(self):
        with (
            patch("transcribe.require_turbo", return_value="turbo"),
            patch("align_lyrics.vocals", return_value="audio"),
            patch("align_lyrics.align", return_value=[{"text": "a"}]) as align,
            patch("whisper_runtime.run_whisper", side_effect=lambda path, f: f("model")),
        ):
            body = {"lyrics": [{"text": "a"}], "duration": 12}
            replies = self.serve(
                "speech", {"task": "align", "lead": "l", "backing": "b", "input": body}
            )
            align.assert_called_once_with(body, "audio", "model")
            result = json.loads(replies[-1].removeprefix("pjevo-done "))
            self.assertEqual(result["lyrics"], body["lyrics"])
