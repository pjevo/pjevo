"""Exercise the hosted compaction and repair leases without network or model weights."""

import hashlib
import io
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
import soundfile as sf

from workers import compact, native


def hashes(data):
    return [hashlib.sha256(data[i:i + native.BLOCK]).hexdigest()
            for i in range(0, len(data), native.BLOCK)]


class Lease:
    """Keep archived originals separate from staged uploads and the verified result."""

    def __init__(self, archived, corrupt=None):
        self.archived = archived
        self.corrupt = corrupt
        self.reads = []
        self.uploads = {}
        self.proof = self.finished = None

    def read(self, path, target, size):
        op, name = path.removeprefix(self.base).split("/")
        self.reads.append((op, name))
        data = {"input": self.archived, "verify": self.uploads}[op][name]
        assert size == len(data)
        if self.corrupt == (op, name):
            data = bytes([data[0] ^ 1]) + data[1:]
        with target.open("xb") as file:
            file.write(data)

    def write(self, path, source):
        name = path.removeprefix(self.base + "output/")
        self.uploads[name] = source.read_bytes()
        return len(self.uploads[name])

    async def post(self, path, **fields):
        if path == self.base + "progress":
            return {}
        if path == self.base + "prove":
            assert fields["source"] == hashes(self.archived["source"])
            self.proof = fields["files"]
            self.keep = {
                name: dict(size=len(data), digests=hashes(data))
                for name, data in self.archived.items()
                if name != "source" and self.proof.get(name) != hashes(data)
            }
            return dict(keep=self.keep)
        assert path == self.base + "finish"
        self.finished = fields
        if self.proof is not None:
            return dict(recovered=sorted(set(self.uploads) - set(self.keep)), retained=sorted(self.keep))
        return {}


@unittest.skipUnless(shutil.which("ffmpeg"), "Requires ffmpeg with libmp3lame")
class Retention(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.roles = []
        self.doubles = True
        # Publish a small synthetic song through the regular ingest path.
        t = 2 * np.pi * 311 * np.arange(44100) / 44100
        source = io.BytesIO()
        sf.write(source, .25 * np.column_stack((np.sin(t), np.cos(t))),
                 44100, format="WAV", subtype="PCM_24")
        self.archive = {"source": source.getvalue()}
        client = Lease(self.archive)
        with patch.dict(os.environ, PJEVO_TRANSCRIBE="0"):
            await self.run_job(client, "ingest", ["source"], duration=1, sheet={"context": "vocals"})
        self.assertEqual(set(client.uploads), set(native.STEMS + compact.SPLIT))
        self.archive.update(client.uploads)
        self.roles.clear()

    async def infer(self, role, folder, out, body, names):
        self.roles.append(role)
        if role == "split":
            y, rate = sf.read(folder / "original.wav")
            for name, gain in (("lead", .5), ("backing", .125), ("instrumental", .375)):
                sf.write(out / (name + ".wav"), gain * y, rate, subtype="FLOAT")
        elif role == "parts":
            if self.doubles:
                y, rate = sf.read(folder / "backing.flac")
                sf.write(out / "backing.flac", .75 * y, rate, subtype="PCM_24")
                sf.write(out / "doubles.flac", .25 * y, rate, subtype="PCM_24")
        elif role == "repair":
            self.assertFalse((folder / "source").exists())
            self.assertEqual(set(names), {name + ".flac" for name in native.STEMS})
            for name in native.STEMS:
                self.assertEqual((folder / (name + ".flac")).read_bytes(), self.archive[name])
            return {"summary": "All inputs match"}
        else:
            self.fail(f"Unexpected model: {role}")

    async def run_job(self, client, directory, inputs, **fields):
        job = dict(id="1" * 32, attempt="2" * 32,
                   inputs={key: len(self.archive[key]) for key in inputs}, **fields)
        attempt = native.Attempt(client, {}, job)
        client.base = ("compact/" if "compact" in job else "") + job["id"] + "/" + job["attempt"] + "/"
        attempt.infer = self.infer
        folder = self.root / directory
        folder.mkdir()
        self.assertTrue(await attempt.process(folder))

    async def compress(self, client, protected=False):
        slots = [name for name in self.archive if name != "source"]
        await self.run_job(client, "compact", ["source"], slots=slots, compact=1, protectedAudio=protected)
        self.assertEqual(set(client.uploads), set(slots))
        self.assertEqual(client.finished, dict(
            source=hashes(self.archive["source"]), frames=48000,
            files=dict.fromkeys(slots, 43 * 384),
            readback={name: hashes(data) for name, data in client.uploads.items()},
        ))
        self.assertCountEqual([k for op, k in client.reads if op == "verify"], slots)

    async def test_matching_archive_only_downloads_source(self):
        client = Lease(self.archive)
        await self.compress(client)
        self.assertEqual(self.roles, ["split", "parts"])
        self.assertEqual(client.keep, {})
        self.assertEqual([k for op, k in client.reads if op == "input"], ["source"])

    async def test_changed_estimate_and_absent_doubles_use_verified_archives(self):
        self.doubles = False
        self.archive["lead"] = self.archive["instrumental"]
        client = Lease(self.archive)
        await self.compress(client)
        self.assertEqual(set(client.proof), set(native.STEMS))
        self.assertEqual(set(client.keep), {"lead", "harmony", "doubles"})
        self.assertCountEqual([k for op, k in client.reads if op == "input"], ["source", *client.keep])
        self.assertEqual(client.uploads["lead"], client.uploads["instrumental"])

    async def test_repaired_audio_never_runs_model_or_proves_stems(self):
        client = Lease(self.archive)
        await self.compress(client, protected=True)
        self.assertEqual(self.roles, [])
        self.assertEqual(set(client.proof), {"original"})
        self.assertEqual(set(client.keep), set(self.archive) - {"source", "original"})

    async def test_corrupted_archive_prevents_encoding(self):
        client = Lease(self.archive, corrupt=("input", "lead"))
        with self.assertRaises(ExceptionGroup) as failure:
            await self.compress(client, protected=True)
        self.assertIsNotNone(failure.exception.subgroup(ValueError))
        self.assertEqual(client.uploads, {})
        self.assertIsNone(client.finished)

    async def test_corrupted_readback_prevents_publication(self):
        client = Lease(self.archive, corrupt=("verify", "lead"))
        with self.assertRaises(ExceptionGroup) as failure:
            await self.compress(client)
        self.assertIsNotNone(failure.exception.subgroup(ValueError))
        self.assertIn("lead", client.uploads)
        self.assertIsNone(client.finished)

    async def repair(self, client, restore, directory="repair"):
        recovery = dict(v=1, source=hashes(self.archive["source"]), files=restore)
        inputs = ["source", *(key for key in native.STEMS if key not in restore)]
        await self.run_job(client, directory, inputs, repair={"reasons": ["backing"]}, recovery=recovery)

    async def test_repair_uses_both_retained_and_rebuilt_flacs(self):
        client = Lease(self.archive)
        await self.repair(client, {k: hashes(self.archive[k]) for k in ("original", "lead")})
        self.assertEqual(self.roles, ["split", "repair"])
        self.assertEqual(client.finished, {"files": {}, "summary": "All inputs match"})
        self.assertCountEqual(client.reads, [("input", k) for k in ("source", "backing", "instrumental")])

    async def test_wrong_source_or_rebuild_digest_stops_before_repair(self):
        for stage in ("source", "rebuild"):
            client = Lease(self.archive, corrupt=("input", "source") if stage == "source" else None)
            with self.subTest(stage=stage), self.assertRaises(ValueError):
                await self.repair(client, {"lead": ["0" * 64]}, stage)
            self.assertEqual(self.roles, [] if stage == "source" else ["split"])
            self.assertIsNone(client.finished)
            self.assertFalse(client.uploads)
