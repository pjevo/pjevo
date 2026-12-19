"""Whisper device and retry checks without loading weights."""

import io
import os
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import Mock, patch

import numpy as np
from faster_whisper.transcribe import Segment, Word

import whisper_runtime as runtime


def segment(start, end, text, logprob=-0.3):
    return Segment(
        id=1,
        seek=0,
        start=start,
        end=end,
        text=text,
        tokens=[],
        avg_logprob=logprob,
        compression_ratio=1.1,
        no_speech_prob=0.1,
        words=[Word(start, end, text, 0.9)],
        temperature=0,
    )


class WhisperRuntimeTest(unittest.TestCase):
    def test_device_policy(self):
        with (
            patch.dict(
                os.environ,
                {"PJEVO_ACCELERATOR": "auto", "PJEVO_WHISPER_DEVICE": "auto"},
            ),
            patch("sys.platform", "darwin"),
            patch("platform.machine", return_value="arm64"),
            patch(
                "ctranslate2.get_mps_device_count", create=True, return_value=1
            ) as count,
            patch("ctranslate2.get_supported_compute_types", return_value={"float16"}),
        ):
            self.assertTrue(runtime.metal_available())
            with patch.dict(os.environ, {"PJEVO_ACCELERATOR": "cpu"}):
                self.assertFalse(runtime.metal_available())
            with patch.dict(os.environ, {"PJEVO_WHISPER_DEVICE": "cpu"}):
                self.assertFalse(runtime.metal_available())
            with patch("platform.machine", return_value="x86_64"):
                self.assertFalse(runtime.metal_available())
            count.return_value = 0
            self.assertFalse(runtime.metal_available())
            count.side_effect = RuntimeError("unavailable")
            self.assertFalse(runtime.metal_available())

    def test_retry_after_lazy_decode_discards_partial_output(self):
        def generate(device):
            yield segment(0, 1, device)
            if device == "mps":
                raise RuntimeError("private text")

        log = io.StringIO()
        with (
            patch.object(runtime, "metal_available", return_value=True),
            patch(
                "faster_whisper.WhisperModel",
                side_effect=lambda path, **kw: kw["device"],
            ) as loader,
            redirect_stderr(log),
        ):
            result = runtime.run_whisper(
                "turbo", lambda net: list(runtime.checked_segments(generate(net)))
            )
        self.assertEqual([x.text for x in result], ["cpu"])
        self.assertNotIn("private text", log.getvalue())
        self.assertEqual(
            [s for s in log.getvalue().splitlines() if s.startswith("pjevo-device")],
            ["pjevo-device whisper mps", "pjevo-device whisper cpu"],
        )
        self.assertEqual(
            [x.kwargs["compute_type"] for x in loader.call_args_list],
            ["float16", "int8"],
        )
        self.assertTrue(
            all(x.kwargs["local_files_only"] for x in loader.call_args_list)
        )

    def test_device_is_flushed_before_each_load_and_stdout_is_untouched(self):
        for metal, expected in ((False, ["cpu"]), (True, ["mps", "cpu"])):
            log, output = io.StringIO(), io.StringIO()
            reported = []

            def load(path, **kw):
                reported.append((log.getvalue().splitlines()[-1], flush.call_count))
                if kw["device"] == "mps":
                    raise RuntimeError(path)
                return kw["device"]

            with (
                self.subTest(metal=metal),
                patch.object(runtime, "metal_available", return_value=metal),
                patch("faster_whisper.WhisperModel", side_effect=load),
                patch.object(log, "flush", wraps=log.flush) as flush,
                redirect_stderr(log),
                redirect_stdout(output),
            ):
                self.assertEqual(runtime.run_whisper("/private/model", str), "cpu")
                self.assertEqual(
                    reported,
                    [
                        (f"pjevo-device whisper {d}", i)
                        for i, d in enumerate(expected, 1)
                    ],
                )
                self.assertNotIn("/private/model", log.getvalue())
                self.assertEqual(output.getvalue(), "")

    def test_retry_loading_error_once(self):
        with (
            patch.object(runtime, "metal_available", return_value=True),
            patch(
                "faster_whisper.WhisperModel",
                side_effect=[RuntimeError("MPS"), ValueError("CPU")],
            ) as loader,
            redirect_stderr(io.StringIO()),
        ):
            with self.assertRaisesRegex(ValueError, "CPU"):
                runtime.run_whisper("turbo", lambda net: [])
        self.assertEqual(loader.call_count, 2)

    def test_nonfinite_predictions_rejected(self):
        with self.assertRaises(ValueError):
            list(runtime.checked_segments([segment(0, float("nan"), "x")]))

    def test_retry_only_dense_unrecognized_regions(self):
        model = Mock()
        model.transcribe.side_effect = [
            (iter([segment(0, 2, "left"), segment(10, 12, "right")]), None),
            (
                iter(
                    [
                        segment(0.25, 2, "middle"),
                        segment(3, 4, "uncertain", -1.1),
                        segment(7, 9, "outside"),
                    ]
                ),
                None,
            ),
        ]
        wave = np.ones(24 * 16000, np.float32) * 0.05
        wave[12 * 16000 :] = 0
        result = runtime.decode_vocals(
            model, wave, language="hr", hints={"hotwords": "abc"}, vad=True
        )
        self.assertEqual([s.text for s in result], ["left", "middle", "right"])
        self.assertEqual((result[1].words[0].start, result[1].words[0].end), (2.25, 4))
        retry = model.transcribe.call_args_list[-1]
        self.assertEqual(len(retry.args[0]), 8 * 16000)
        self.assertFalse(retry.kwargs["vad_filter"])
        self.assertEqual(retry.kwargs["language"], "hr")
        self.assertEqual(retry.kwargs["hotwords"], "abc")

    def test_retry_cost_is_bounded_even_on_long_songs(self):
        segments = [segment(t, t + 1, "word") for t in (0, 10, 20, 30, 40)]
        wave = np.ones(52 * 16000, np.float32) * 0.05
        self.assertEqual(len(runtime.missed_passages(wave, segments)), 2)
        self.assertEqual(runtime.missed_passages(wave * 0, segments), [])
        self.assertEqual(runtime.missed_passages(wave, []), [])


if __name__ == "__main__":
    unittest.main()
