"""Exercise the hosted compaction and repair leases without network or model weights."""

import hashlib
import io
import json
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, Mock, call, patch

import numpy as np
import soundfile as sf

from workers import backfill, compact, native, processor, remote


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
        if fields.get("cpu"):
            matches = [k for k, h in fields["rebuilt"].items() if h == hashes(self.archived[k])]
            return dict(recovered=matches, retained=[], retiringChunks=len(matches))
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

    async def test_cpu_proof_and_repair_share_only_the_isolated_separator(self):
        primary = remote.Model("split")
        models = {"split": primary, "parts": remote.Model("parts"), "repair": remote.Model("repair")}
        slots = list(native.STEMS[1:] + compact.SPLIT)
        common = dict(id="1" * 32, attempt="2" * 32)
        base = common["id"] + "/" + common["attempt"] + "/"
        cpu = Lease(self.archive)
        cpu.base = "compact/" + base
        cpu_job = dict(**common, compact=1, cpu=True, slots=slots, protectedAudio=False,
                       inputs={"source": len(self.archive["source"])})

        async def run(model, ws, attempt, request):
            self.assertEqual(model.cpu, model.role == "split")
            if model.role == "split":
                self.assertIsNot(model, primary)
                self.assertIs(model, models["cpu_split"])
                source, out = [Path(os.fsdecode(bytes.fromhex(x))) for x in request.split()]
                await ws.send('{"progress":"voc 1/5"}')
                return await self.infer("split", source.parent, out, {}, [source.name])
            body = json.loads(request)
            if model.role == "parts":
                return await self.infer("parts", Path(body["lead"]).parent, Path(body["out"]), body, [])
            return await self.infer("repair", Path(body["folder"]), Path(body["output"]), body,
                                    [Path(u).name for u in body["song"]["audio"].values()])

        with patch.object(remote.Model, "run", run):
            self.assertTrue(await native.Attempt(cpu, models, cpu_job).process(self.root))
            self.assertEqual(cpu.reads, [("input", "source")])
            self.assertFalse(cpu.uploads)
            self.assertIsNone(cpu.proof)
            self.assertEqual(cpu.finished, dict(cpu=True, source=hashes(self.archive["source"]),
                                                rebuilt={k: hashes(self.archive[k]) for k in slots}))
            recovered = {k: cpu.finished["rebuilt"][k] for k in native.STEMS[1:]}
            job = dict(**common, repair={"song": {}, "reasons": ["backing"]},
                       recovery=dict(v=1, cpu=True, source=cpu.finished["source"], files=recovered),
                       inputs={k: len(self.archive[k]) for k in ("source", "original")})
            retry = Lease(self.archive)
            retry.base = base
            folder = self.root / "restore"
            folder.mkdir()
            self.assertTrue(await native.Attempt(retry, models, job).process(folder))
            self.assertEqual(retry.finished["summary"], "All inputs match")
            self.assertIs(models["split"], primary)
            self.assertEqual(self.roles, ["split", "parts", "split", "repair"])
            recovered["lead"] = ["0" * 64]
            retry.finished = None
            bad = self.root / "mismatch"
            bad.mkdir()
            with self.assertRaises(ValueError):
                await native.Attempt(retry, models, job).process(bad)
            self.assertIsNone(retry.finished)
            self.assertEqual(self.roles[-1], "split")


class CpuRecovery(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.job = dict(id="1" * 32, attempt="2" * 32, compact=1, cpu=True, protectedAudio=False,
                        slots=list(native.STEMS[1:]), inputs={"source": 10})
        self.client = Mock(post=AsyncMock())

    async def test_cpu_override_confined_to_offline_separator_child(self):
        with patch.dict(os.environ, PJEVO_SPLIT="/local/split", PJEVO_ACCELERATOR="auto", PJEVO_THREADS="9"), \
                patch.object(processor.asyncio, "create_subprocess_exec", new_callable=AsyncMock) as spawn:
            await processor.start("split", b"offline", cpu=True)
            self.assertEqual(spawn.call_args.args, ("/local/split", "--worker"))
            cpu = spawn.call_args.kwargs["env"]
            self.assertEqual((cpu["PJEVO_ACCELERATOR"], cpu["PJEVO_THREADS"]), ("cpu", "4"))
            self.assertEqual((os.environ["PJEVO_ACCELERATOR"], os.environ["PJEVO_THREADS"]), ("auto", "9"))
            await processor.start("split", b"offline")
            standard = spawn.call_args.kwargs["env"]
            self.assertEqual((standard["PJEVO_ACCELERATOR"], standard["PJEVO_THREADS"]), ("auto", "9"))
            with self.assertRaises(ValueError):
                await processor.start("parts", b"offline", cpu=True)
            self.assertEqual(spawn.await_count, 2)

    async def test_cpu_claim_is_strict_before_any_io(self):
        for invalid in (dict(cpu=1), dict(cpu="cpu"), dict(compact=True), dict(protectedAudio=True),
                        dict(inputs={"source": -1}), dict(inputs={"../source": 1}),
                        dict(slots=["original"]), dict(slots=["../lead"]), dict(slots=["lead", "lead"]),
                        dict(flags=["-threads", "1"]), dict(command="custom"), dict(opus=1)):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                attempt = native.Attempt(self.client, {}, self.job | invalid)
                await attempt.process(Path("."))
        for extra in (dict(cpu="cpu"), dict(flags=[]), dict(files={"../lead": []})):
            recovery = dict(v=1, files={"lead": ["0" * 64]}, source=["1" * 64]) | extra
            job = dict(id=self.job["id"], attempt=self.job["attempt"], recovery=recovery,
                       repair={"song": {}}, inputs=dict.fromkeys(("original", "source", "backing", "instrumental"), 1))
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                await native.Attempt(self.client, {}, job).process(Path("."))
        self.client.read.assert_not_called()
        self.client.post.assert_not_awaited()

    async def test_cli_has_one_cpu_consumer_and_releases_failures(self):
        self.client.post.side_effect = [self.job, {}, {"idle": True}]
        with patch("sys.argv", ["backfill", "--cpu-recovery"]), \
                patch.dict(os.environ, PJEVO_WORKER_URL="https://unused.invalid"), \
                patch.object(remote, "credentials", return_value={}), \
                patch.object(native, "Client", return_value=self.client), \
                patch.object(native.Attempt, "run", side_effect=ValueError("test")), \
                patch.object(backfill.scratch, "recover"), patch.object(backfill.scratch, "require_space"), \
                patch.object(backfill.asyncio, "sleep", new_callable=AsyncMock):
            await backfill.main()
        claim = call("compact/claim", compact=1, cpu=True)
        self.assertEqual(self.client.post.await_args_list, [
            claim, call("compact/" + self.job["id"] + "/" + self.job["attempt"] + "/fail"), claim,
        ])
