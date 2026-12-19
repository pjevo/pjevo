"""Model-free tests for the reusable parts worker and its CPU fallback."""

import io
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

if __package__:
    from . import singers, split_vocals
else:
    import singers
    import split_vocals


class SingerRuntime(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.model = self.root / "singer.onnx"
        self.model.write_bytes(b"test")
        self.stream = io.StringIO()
        self.enterContext(
            patch.object(
                singers, "sys", SimpleNamespace(platform="darwin", stderr=self.stream)
            )
        )
        self.enterContext(
            patch.object(singers.platform, "machine", return_value="arm64")
        )
        self.enterContext(
            patch.dict(
                os.environ, PJEVO_ACCELERATOR="auto", PJEVO_SINGER_DEVICE="auto"
            )
        )
        self.runtime = Mock()
        self.runtime.__version__ = "test"
        self.runtime.get_build_info.return_value = "build 1"
        self.runtime.get_available_providers.return_value = ["CoreMLExecutionProvider"]
        self.enterContext(patch.dict(sys.modules, onnxruntime=self.runtime))
        self.gpu, self.cpu = Mock(), Mock()
        self.gpu.get_providers.return_value = ["CoreMLExecutionProvider"]
        self.runtime.InferenceSession.side_effect = lambda path, opts, providers: (
            self.cpu if providers == ["CPUExecutionProvider"] else self.gpu
        )
        self.bank = (
            np.random.default_rng(42).standard_normal((3000, 80)).astype("float32")
        )
        self.cpu.run.side_effect = lambda _, inputs: [
            np.ones((len(inputs["feats"]), 256))
        ]
        singers._session.cache_clear()
        self.addCleanup(singers._session.cache_clear)

    def infer(self):
        return singers._embed(self.model, self.bank, range(0, 2700, 300))

    def test_graph_reuse_padding_trimming_and_replacement(self):
        self.gpu.run.return_value = [np.ones((8, 256))]
        self.assertEqual(self.infer().shape, (9, 256))
        last = self.gpu.run.call_args.args[1]["feats"]
        self.assertEqual(last.shape, (8, 300, 80))
        np.testing.assert_array_equal(last[0], last[-1])
        self.infer()
        self.runtime.InferenceSession.assert_called_once()
        self.assertEqual(self.gpu.run.call_count, 4)
        self.assertEqual(self.stream.getvalue().count("pjevo-device parts coreml"), 2)
        replacement = self.model.with_suffix(".tmp")
        replacement.write_bytes(b"next")
        replacement.replace(self.model)
        self.infer()
        self.assertEqual(self.runtime.InferenceSession.call_count, 2)
        self.assertEqual(singers._session.cache_info().currsize, 1)

    def test_fallback_restarts_from_first_batch(self):
        for failure in (
            RuntimeError("provider"),
            [np.full((8, 256), np.nan)],
            [np.zeros((8, 256))],
            [np.ones((1, 256))],
        ):
            with self.subTest(failure=type(failure)):
                self.cpu.run.reset_mock()
                # A partially successful pass must leave no vectors in the result.
                self.gpu.run.side_effect = [[-np.ones((8, 256))], failure]
                np.testing.assert_allclose(self.infer(), np.full((9, 256), 1 / 16))
                sizes = [
                    c.args[1]["feats"].shape[0] for c in self.cpu.run.call_args_list
                ]
                self.assertEqual(sizes, [8, 1])
                self.assertIn("pjevo-device parts cpu", self.stream.getvalue())

    def test_failure_during_initialization_or_silent_provider_fallback(self):
        self.runtime.InferenceSession.side_effect = [RuntimeError(), self.cpu]
        self.infer()
        self.gpu.get_providers.return_value = ["CPUExecutionProvider"]
        self.runtime.InferenceSession.side_effect = [self.gpu, self.cpu]
        self.infer()
        self.gpu.run.assert_not_called()
        self.assertEqual(self.cpu.run.call_count, 4)

    def test_cpu_switches_and_missing_provider(self):
        for option in ("PJEVO_ACCELERATOR", "PJEVO_SINGER_DEVICE"):
            with patch.dict(os.environ, {option: "cpu"}):
                self.infer()
        self.runtime.get_available_providers.return_value = ["CPUExecutionProvider"]
        self.infer()
        self.runtime.InferenceSession.assert_called_once()
        self.assertEqual(self.cpu.run.call_count, 6)
        self.gpu.run.assert_not_called()

    def test_output_must_be_valid_even_on_cpu(self):
        self.runtime.get_available_providers.return_value = []
        self.cpu.run.return_value = [np.zeros((8, 256))]
        self.cpu.run.side_effect = None
        with self.assertRaises(ValueError):
            self.infer()

    @unittest.skipUnless(os.name == "posix", "Core ML requires macOS")
    def test_compiled_cache_invalidation_locking_and_interruption(self):
        def cache():
            return singers._compiled_cache(self.model, self.runtime, {})

        with cache() as directory:
            compiled = Path(directory) / "compiled-graph"
            compiled.touch()
            with cache() as busy:
                self.assertIsNone(busy)
        with cache():
            self.assertTrue(compiled.exists())
        self.model.write_bytes(b"next")
        with cache():
            self.assertFalse(compiled.exists())
            compiled.touch()
        self.runtime.get_build_info.return_value = "build 2"
        with self.assertRaises(RuntimeError), cache():
            self.assertFalse(compiled.exists())
            compiled.touch()
            raise RuntimeError("interrupted")
        with cache():
            self.assertFalse(compiled.exists())
        with (
            patch.object(singers.os, "open", side_effect=PermissionError()),
            cache() as path,
        ):
            self.assertIsNone(path)


class ParallelAnalysis(unittest.TestCase):
    def test_wait_for_both_before_publication_and_surface_errors(self):
        opened, observed = threading.Event(), threading.Event()

        def doubles(*_):
            opened.set()
            self.assertTrue(observed.wait(timeout=3))
            raise ValueError("failed doubles")

        def analyze(*_):
            self.assertTrue(opened.wait(timeout=3))
            observed.set()
            return {"count": 1}

        with (
            tempfile.TemporaryDirectory() as output,
            patch.object(split_vocals, "split_doubles", doubles),
            patch.object(split_vocals, "analyze", analyze),
        ):
            with self.assertRaisesRegex(ValueError, "failed doubles"):
                split_vocals.main(None, None, Path(output))
            self.assertFalse((Path(output) / "singers.json").exists())


if __name__ == "__main__":
    unittest.main()
