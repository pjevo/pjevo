"""Exercise the hosted compaction and repair leases without network or model weights."""

import asyncio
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
                if name in self.slots and self.proof.get(name) != hashes(data)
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
        client.slots = fields.get("slots", [])
        prefix = "recording/" if "recording" in job else "compact/" if "compact" in job else ""
        client.base = prefix + job["id"] + "/" + job["attempt"] + "/"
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

    def recovery(self, *names):
        return dict(v=1, source=hashes(self.archive["source"]),
                    files={name: hashes(self.archive[name]) for name in names})

    async def test_retention_only_proves_without_uploading_or_reading_stored_audio(self):
        self.archive["lead"] = self.archive["instrumental"]
        slots = list(native.STEMS + compact.SPLIT)
        for selected, protected in ((slots, False), (slots, True), ([], False)):
            self.roles.clear()
            client = Lease(self.archive)
            with patch.object(compact, "encode", side_effect=AssertionError("Unexpected MP3 encode")), \
                    patch.object(native.opus, "recording", side_effect=AssertionError("No pending review")):
                await self.run_job(client, f"v3-{len(selected)}-{protected}", ["source"],
                                   compact=3, protectedAudio=protected, slots=selected)
            self.assertEqual(self.roles, ["split", "parts"] if selected and not protected else [])
            self.assertEqual(set(client.proof), {"original"} if protected else set(selected))
            self.assertEqual(set(client.keep), set(selected) - {"original"} if protected else {"lead"} & set(selected))
            self.assertEqual(client.reads, [("input", "source")])
            self.assertFalse(client.uploads)
            self.assertEqual(client.finished, dict(source=hashes(self.archive["source"])))

    async def test_on_demand_recording_only_downloads_one_verified_input(self):
        for name in ("source", "original"):
            client = Lease(self.archive)
            metadata = (dict(recovery=self.recovery("original")) if name == "source"
                        else dict(originalDigests=hashes(self.archive["original"])))
            with patch.object(compact, "encode", side_effect=AssertionError("Unexpected MP3 encode")):
                await self.run_job(client, name, [name], recording=1, **metadata)
            self.assertFalse(self.roles)
            self.assertIsNone(client.proof)
            self.assertEqual(client.reads, [("input", name), ("verify", "recording")])
            self.assertEqual(list(client.uploads), ["recording"])
            data = client.uploads["recording"]
            self.assertEqual(client.finished, dict(
                frames=48000, recording=dict(offset=0, sizes=[len(data)]), size=len(data),
                readback=hashes(data), lossless=hashes(self.archive["original"])))
            actual, rate = sf.read(io.BytesIO(data))
            target, _ = sf.read(io.BytesIO(self.archive["original"]))
            self.assertEqual((rate, actual.shape), (48000, (48000, 2)))
            self.assertLess(np.sqrt(np.mean((actual[::160] - target[::147]) ** 2)), .015)

    async def test_on_demand_recording_rejects_mismatches_before_publication(self):
        for stage in ("source", "restore", "original", "readback"):
            bad = {"source": ("input", "source"), "original": ("input", "original"),
                   "readback": ("verify", "recording")}.get(stage)
            client = Lease(self.archive, corrupt=bad)
            proof = self.recovery("original")
            if stage == "restore":
                proof["files"]["original"] = ["0" * 64]
            name = "original" if stage == "original" else "source"
            metadata = (dict(recovery=proof) if name == "source"
                        else dict(originalDigests=hashes(self.archive["original"])))
            with self.subTest(stage=stage), self.assertRaises(ValueError):
                await self.run_job(client, stage, [name], recording=1, **metadata)
            self.assertFalse(self.roles)
            self.assertIsNone(client.finished)
            self.assertEqual(bool(client.uploads), stage == "readback")

    async def recording(self, client, slots, directory, *, protected=False, **fields):
        inputs = ["source", "original"] if "originalDigests" in fields else ["source"]
        with patch.object(compact, "encode", side_effect=AssertionError("Unexpected MP3 encode")):
            await self.run_job(client, directory, inputs, compact=2, protectedAudio=protected,
                               slots=list(slots), **fields)
        self.assertEqual(list(client.uploads), ["recording"])
        data = client.uploads["recording"]
        self.assertEqual(client.finished, dict(source=hashes(self.archive["source"]), frames=48000,
                                               recording=dict(offset=0, sizes=[len(data)]),
                                               size=len(data), readback=hashes(data)))
        self.assertIn(("verify", "recording"), client.reads)
        # Verify the original's gain and phase independently of any repaired mix.
        actual, rate = sf.read(io.BytesIO(data))
        target, _ = sf.read(io.BytesIO(self.archive["original"]))
        self.assertEqual((rate, actual.shape), (48000, (48000, 2)))
        self.assertLess(np.sqrt(np.mean((actual[::160] - target[::147]) ** 2)), .015)

    async def test_new_and_protected_opus_recordings_never_fetch_retained_stems(self):
        for protected in (False, True):
            self.roles.clear()
            client = Lease(self.archive)
            await self.recording(client, native.STEMS + compact.SPLIT, str(protected), protected=protected)
            self.assertEqual(client.reads, [("input", "source"), ("verify", "recording")])
            self.assertEqual(set(client.proof), {"original"} if protected else set(client.slots))
            self.assertEqual(self.roles, [] if protected else ["split", "parts"])

    async def test_opus_migration_checks_restored_or_retained_original(self):
        client = Lease(self.archive)
        await self.recording(client, [], "restored", recovery=self.recovery("original"))
        self.assertEqual(client.proof, {})
        self.assertEqual(client.reads, [("input", "source"), ("verify", "recording")])
        retained = Lease(self.archive)
        await self.recording(retained, [], "retained", originalDigests=hashes(self.archive["original"]))
        self.assertEqual(retained.proof, {})
        self.assertIn(("input", "original"), retained.reads)
        self.assertEqual(self.roles, [])

    async def test_opus_proof_mismatch_downloads_only_exact_archived_recording(self):
        self.archive["original"] = self.archive["lead"]
        client = Lease(self.archive)
        await self.recording(client, native.STEMS, "changed", protected=True)
        self.assertEqual(set(client.keep), set(native.STEMS))
        self.assertEqual(client.reads, [("input", "source"), ("input", "original"), ("verify", "recording")])

    async def test_opus_recording_rejects_mismatches_before_finishing(self):
        for stage in ("source", "restore", "retained", "readback"):
            proof = self.recovery("original")
            if stage == "restore":
                proof["files"]["original"] = ["0" * 64]
            fields = (dict(originalDigests=["0" * 64]) if stage == "retained" else dict(recovery=proof))
            corrupt = {"readback": ("verify", "recording"), "source": ("input", "source")}.get(stage)
            client = Lease(self.archive, corrupt=corrupt)
            with self.subTest(stage=stage), self.assertRaises(ValueError):
                await self.recording(client, [], stage, **fields)
            self.assertIsNone(client.finished)
            self.assertEqual(bool(client.uploads), stage == "readback")

    async def test_rebuild_opus_packs_from_retained_and_checked_recovered_stems(self):
        client = Lease(self.archive)
        restore = self.recovery("lead", "backing", "harmony", "doubles")
        await self.run_job(client, "mixed", ["source", "instrumental"], opus=1, recovery=restore)
        self.assertEqual(self.roles, ["split", "parts"])
        self.assertEqual(set(client.uploads), {"low", "high"})
        self.assertEqual(client.finished["rebuilt"], {k: len(self.archive[k]) for k in restore["files"]})
        self.assertEqual(client.finished["opus"]["frames"], 48000)
        self.assertIn("doubles", client.finished["opus"]["high"])
        restore["files"]["harmony"] = ["0" * 64]
        rejected = Lease(self.archive)
        with self.assertRaises(ValueError):
            await self.run_job(rejected, "bad", ["source", "instrumental"], opus=1, recovery=restore)
        self.assertFalse(rejected.uploads)
        self.assertIsNone(rejected.finished)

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


class ReviewWorker(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.job = dict(id="1" * 32, attempt="2" * 32, recording=1, inputs={"original": 10},
                        originalDigests=["0" * 64])
        self.fail = "recording/" + self.job["id"] + "/" + self.job["attempt"] + "/fail"
        self.client = Mock(post=AsyncMock())
        self.enterContext(patch.object(native.scratch, "require_space"))

    async def test_release_and_retry_after_failed_claim_and_failed_upload(self):
        complete = asyncio.Event()
        idle = asyncio.Event()
        calls = iter([OSError(), self.job, RuntimeError("lease expired"), self.job])

        async def post(*args, **kwargs):
            result = next(calls, None)
            if isinstance(result, Exception):
                raise result
            if result is None:
                complete.set()
                await idle.wait()
            return result

        self.client.post.side_effect = post
        with patch.object(native.Attempt, "run", side_effect=[ValueError(), True]) as run, \
                patch.object(asyncio, "sleep", new_callable=AsyncMock) as sleep:
            worker = asyncio.create_task(native.review_worker(self.client, asyncio.Event()))
            try:
                await asyncio.wait_for(complete.wait(), 2)
            finally:
                worker.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await worker
        claim = call("recording/claim", recording=1)
        self.assertEqual(self.client.post.await_args_list, [claim, claim, call(self.fail), claim, claim])
        self.assertEqual(run.await_count, 2)
        self.assertEqual(sleep.await_count, 2)

    async def test_reviewer_is_woken_during_repair_and_cancelled_on_shutdown(self):
        repairing, waiting, reviewing = asyncio.Event(), asyncio.Event(), asyncio.Event()
        never = asyncio.Event()
        folders = []
        job = self.job

        async def post(path, **data):
            if path == "claim":
                self.assertEqual(data["compact"], 3)
                self.assertNotIn("recording", data)
                return dict(id="3" * 32, attempt="4" * 32, repair={"song": {}}, inputs={})
            if path == "recording/claim":
                if not waiting.is_set():
                    waiting.set()
                    return {"idle": True}
                return job
            self.assertEqual(path, self.fail)
            return {}

        async def events(client, ready, review_ready):
            await waiting.wait()
            await repairing.wait()
            ready.set()
            review_ready.set()
            await reviewing.wait()
            review_ready.set()  # A second wake must not start a parallel reviewer.
            await never.wait()

        async def process(attempt, folder):
            folders.append(folder)
            if "repair" in attempt.job:
                self.assertIn("repair", attempt.models)
                repairing.set()
            else:
                self.assertEqual(attempt.models, {})
                self.assertTrue(repairing.is_set())
                reviewing.set()
            await never.wait()

        self.client.post.side_effect = post
        self.enterContext(patch.dict(os.environ, PJEVO_WORKER_URL="https://unused.invalid"))
        self.enterContext(patch.object(asyncio.get_running_loop(), "add_signal_handler"))
        self.enterContext(patch.object(native, "Client", return_value=self.client))
        self.enterContext(patch.object(native.rollout, "installed", return_value=None))
        self.enterContext(patch.object(native.acquisition, "commands", return_value={}))
        self.enterContext(patch.object(native.scratch, "recover"))
        self.enterContext(patch.object(native.os, "access", return_value=True))
        self.enterContext(patch.object(native, "events", events))
        self.enterContext(patch.object(remote, "credentials", return_value={}))
        self.enterContext(patch.object(native.Attempt, "process", process))
        worker = asyncio.create_task(native.main())
        try:
            await asyncio.wait_for(reviewing.wait(), 2)
            await asyncio.sleep(0)
            self.assertEqual(len(folders), 2)
            self.assertNotEqual(*folders)
            self.assertTrue(all(path.exists() for path in folders))
        finally:
            worker.cancel()
            await asyncio.wait_for(worker, 2)
        self.assertFalse(any(path.exists() for path in folders))
        self.assertEqual(self.client.post.await_args_list[-1], call(self.fail))
        self.assertEqual(self.client.post.await_count, 4)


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

    async def test_opus_only_cli_uses_two_consumers_and_rebuild_claims_once(self):
        version = "a" * 32
        job = dict(id=self.job["id"], attempt=self.job["attempt"], opus=1, inputs={"original": 10})
        self.client.post.side_effect = [{"idle": True}, {"idle": True}, job,
                                        dict(id=job["id"], attempt=job["attempt"], recording=1)]
        with patch.dict(os.environ, PJEVO_WORKER_URL="https://unused.invalid"), \
                patch.object(remote, "credentials", return_value={}), \
                patch.object(native, "Client", return_value=self.client), \
                patch.object(native.Attempt, "run", new_callable=AsyncMock) as run, \
                patch.object(backfill.scratch, "recover"), patch.object(backfill.scratch, "require_space"):
            with patch("sys.argv", ["backfill", "--opus-only"]):
                await backfill.main()
            with patch("sys.argv", ["backfill", "--rebuild", version]):
                await backfill.main()
            with patch("sys.argv", ["backfill", "--rebuild-recording", version]):
                await backfill.main()
            with self.assertRaises(ValueError):
                await backfill.drain(self.client, rebuild="../source")
        self.assertEqual(run.await_count, 2)
        self.assertEqual(self.client.post.await_args_list, [
            call("compact/claim", compact=3), call("compact/claim", compact=3),
            call("opus/rebuild", opus=1, opusRecovery=1, version=version),
            call("recording/rebuild", recording=1, version=version),
        ])

    async def test_invalid_recording_or_recovery_rejected_before_download(self):
        proof = dict(v=1, source=["0" * 64], files={"original": ["1" * 64]})
        base = dict(id=self.job["id"], attempt=self.job["attempt"], inputs={"source": 10})
        recording = base | dict(compact=2, protectedAudio=False, slots=[])
        review = base | dict(recording=1, recovery=proof)
        for job in (recording, recording | dict(slots=["../original"]),
                    recording | dict(compact=3, recovery=proof),
                    recording | dict(compact=3, inputs={"source": 10, "original": 10}),
                    review | dict(recording=True), review | dict(compact=3),
                    review | dict(repair={"song": {}}), review | dict(opus=1),
                    review | dict(recovery=proof | {"cpu": True}),
                    review | dict(recovery=proof | {"files": {"lead": ["1" * 64]}}),
                    review | dict(inputs={"source": 10, "original": 10}),
                    review | dict(inputs={"../original": 10}),
                    review | dict(inputs={"original": 10}, originalDigests=["1" * 64]),
                    review | dict(inputs={"source": native.BLOCK + 1}),
                    base | dict(recording=1, inputs={"original": 10}, originalDigests=["bad"]),
                    recording | dict(slots=["original"], recovery=proof),
                    recording | dict(inputs={"source": 10, "original": 10}),
                    recording | dict(recovery=proof | {"cpu": True}),
                    recording | dict(recovery=proof | {"files": {"lead": ["1" * 64]}}),
                    base | dict(opus=1, recovery=proof | {"source": ["bad"]}),
                    base | dict(opus=1, inputs={"source": 10, "original": 10}, recovery=proof),
                    base | dict(opus=1, recovery=proof | {"files": {"../lead": ["1" * 64]}})):
            with self.subTest(job=job), self.assertRaises(ValueError):
                await native.Attempt(self.client, {}, job).process(Path("."))
        self.client.read.assert_not_called()
        self.client.post.assert_not_awaited()
