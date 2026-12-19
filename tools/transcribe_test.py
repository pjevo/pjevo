"""Run from the project directory with python tools/transcribe_test.py."""

from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import transcribe
from transcribe import lines_from_segments


def segment(*words, probability=-0.2):
    return SimpleNamespace(
        avg_logprob=probability,
        compression_ratio=1.1,
        words=[SimpleNamespace(start=a, end=b, word=t) for a, b, t in words],
    )


class TranscriptTest(unittest.TestCase):
    def test_requires_complete_turbo_even_with_base_present(self):
        self.assertEqual(transcribe.TURBO_MODEL.name, "whisper-turbo")
        with TemporaryDirectory() as root:
            base, turbo = Path(root) / "whisper-base", Path(root) / "whisper-turbo"
            base.mkdir()
            turbo.mkdir()
            for name in ("config.json", "model.bin", "vocabulary.txt", "tokenizer.json"):
                (base / name).write_bytes(b"fixture")
            with patch.object(transcribe, "TURBO_MODEL", turbo):
                with self.assertRaisesRegex(ValueError, "Whisper large-v3 turbo"):
                    transcribe.transcribe(base / "model.bin")
                for name in transcribe.TURBO_FILES:
                    (turbo / name).write_bytes(b"fixture")
                self.assertEqual(transcribe.require_turbo(), turbo)
                for name in transcribe.TURBO_FILES:
                    with self.subTest(name=name):
                        (turbo / name).write_bytes(b"")
                        with self.assertRaisesRegex(ValueError, name):
                            transcribe.require_turbo()
                        (turbo / name).write_bytes(b"fixture")

    def test_output_format_and_attribution(self):
        lines = lines_from_segments([segment((0, 0.6, " A"))], 1)
        obj = {"lyrics": lines, "model": "Whisper large-v3 turbo"}
        for args, expected in (
            (["lead.wav"], lines),
            (["lead.wav", "--json-object"], obj),
            (["--json-object", "lead.wav"], obj),
        ):
            with self.subTest(args=args), patch.object(
                transcribe, "transcribe", return_value=lines
            ), redirect_stdout(StringIO()) as output:
                transcribe.main(args)
                self.assertEqual(json.loads(output.getvalue()), expected)

    def test_phrase_boundary_and_clamping(self):
        result = lines_from_segments(
            [
                segment((0, 0.4, " A"), (0.32, 0.8, " B"), (2.0, 2.45, " C")),
            ],
            2.25,
        )
        self.assertEqual([line["text"] for line in result], ["A B", "C"])
        self.assertEqual(result[0]["words"][1]["start"], 0.4)
        self.assertEqual(result[1]["end"], 2.25)

    def test_discard_unusable_segments(self):
        result = lines_from_segments(
            [
                segment((0, 1, "guess"), probability=-2.0),
                segment((0, float("nan"), "invalid"), (1, 1, "empty"), (2, 3, "  ")),
            ],
            3.0,
        )
        self.assertEqual(result, [])

    def test_long_lines_split(self):
        result = lines_from_segments(
            [
                segment(*[(i / 10, (i + 1) / 10, "word") for i in range(20)]),
            ],
            2.0,
        )
        self.assertEqual([len(line["words"]) for line in result], [9, 9, 2])


if __name__ == "__main__":
    unittest.main()
