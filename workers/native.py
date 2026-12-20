"""Outbound model agent for the Cloudflare-native library. No database or listener."""
import asyncio
import hashlib
import json
import os
import re
import signal
import time
from urllib.parse import urlsplit

import requests
import soundfile as sf

from tools.instrumental import is_instrumental
from workers import acquisition, opus, remote, rollout, scratch, transfer

BLOCK = 8 * 1024**2
STEMS = ("original", "lead", "backing", "instrumental")
FORMATS = "wav,mp3,flac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,aac,aiff"


def origin(url):
    address = urlsplit(url)
    local = address.scheme == "http" and address.hostname == "127.0.0.1"
    if (not address.hostname or address.username is not None or address.query
            or address.fragment or address.path not in ("", "/")
            or (not local and address.scheme != "https")):
        raise ValueError("PJEVO_WORKER_URL must be an HTTPS origin")
    return url.rstrip("/") + "/processor/v2/"


class Client:
    def __init__(self, base, headers):
        self.base, self.headers = origin(base), headers

    def request(self, method, path, **options):
        with requests.Session() as session:
            session.trust_env = False
            headers = dict(self.headers, **options.pop("headers", {}))
            response = session.request(method, self.base + path, headers=headers,
                                       allow_redirects=False, timeout=(10, 60), **options)
            if response.status_code != 200:
                response.close()
                raise RuntimeError(f"Processor HTTP {response.status_code}")
            return response

    async def post(self, path, **fields):
        response = await asyncio.to_thread(self.request, "POST", path, json=fields)
        return response.json()

    def read(self, path, target, size):
        transfer.valid_size(target.name, size)
        with self.request("GET", path, stream=True) as response, target.open("xb") as file:
            for chunk in response.iter_content(chunk_size=256 * 1024):
                size -= len(chunk)
                transfer.check(size >= 0)
                file.write(chunk)
            transfer.check(size == 0)

    def write(self, path, source):
        index = 0
        transfer.check(not source.is_symlink())
        with source.open("rb") as file:
            while chunk := file.read(BLOCK):
                self.request("PUT", path + "/" + str(index), data=chunk, headers={
                    "X-Content-SHA256": hashlib.sha256(chunk).hexdigest(),
                }).close()
                index += 1
        return source.stat().st_size


async def codec(folder, *args):
    child = await asyncio.create_subprocess_exec(
        "ffmpeg", "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file",
        *args, cwd=folder, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
    try:
        transfer.check(await asyncio.wait_for(child.wait(), 240) == 0)
    finally:
        if child.returncode is None:
            child.kill()
            await child.wait()


async def recording_tags(folder):
    """Read only display tags from the original, before the stem encoder strips them."""
    try:
        child = await asyncio.create_subprocess_exec(
            "ffprobe", "-v", "error", "-protocol_whitelist", "file",
            "-format_whitelist", FORMATS, "-show_entries",
            "format_tags=title,artist,album,album_artist,albumartist,track,disc,date,year",
            "-of", "json", "source", cwd=folder, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL)
        try:
            async with asyncio.timeout(15):
                data = bytearray()
                while chunk := await child.stdout.read(8192):
                    data.extend(chunk)
                    if len(data) > 65536:
                        return {}
                if await child.wait():
                    return {}
        finally:
            if child.returncode is None:
                child.kill()
                await child.wait()
        tags = json.loads(data).get("format", {}).get("tags", {})
        return {key.lower(): value.strip()[:250] for key, value in tags.items()
                if isinstance(value, str) and value.strip()}
    except (OSError, ValueError, TimeoutError):
        # A missing probe or malformed tags must not block an otherwise playable file.
        return {}


class Attempt:
    def __init__(self, client, models, job, providers=None):
        self.providers = providers or {}
        for key in ("id", "attempt"):
            transfer.check(re.fullmatch("[a-f0-9]{32}", job[key]))
        self.base = job["id"] + "/" + job["attempt"] + "/"
        self.job, self.client, self.models = job, client, models
        self.last = 0

    async def stage(self, stage, progress, **info):
        self.last = time.monotonic()
        await self.client.post(self.base + "progress", stage=stage, progress=progress, **info)

    async def send(self, raw):
        # Adapt the existing long-lived model's progress callback.
        if time.monotonic() - self.last < 0.6:
            return
        line = json.loads(raw)["progress"]
        m = re.fullmatch(r"(voc|kara) (\d+)/(\d+)", line)
        if m and int(m[3]):
            percent = min(99, 100 * int(m[2]) // int(m[3]))
            prefix, start = ("Separating vocals", 8) if m[1] == "voc" else ("Isolating harmonies", 42)
            await self.stage(f"{prefix} · {percent}%", start + percent * .34)
        repair = re.match(r"pjevo-repair (parts|lyrics|audio) (\d+)", line)
        if repair:
            percent = min(95, int(repair[2]))
            await self.stage("Checking " + repair[1], percent, percent=percent, step=repair[1])

    async def infer(self, role, folder, out, body, names):
        transfer.inputs(role, body, set(names))
        model = self.models[role]
        try:
            async with asyncio.timeout(2400):
                return await model.run(self, self.job["attempt"],
                                       remote.local_request(role, body, names, folder, out))
        except BaseException:
            await model.close()
            raise

    async def stream_assets(self, folder):
        inputs = self.job["inputs"]
        transfer.check(type(self.job["opus"]) is int and self.job["opus"] == 1)
        transfer.check(type(inputs) is dict)
        opus.slots(inputs)  # Reject unknown paths and incomplete stem groups before any I/O.
        for name, size in inputs.items():
            transfer.valid_size(name, size)
        async with asyncio.TaskGroup() as work:
            for name, size in inputs.items():
                work.create_task(asyncio.to_thread(self.client.read, self.base + "input/" + name,
                                                   folder / (name + ".flac"), size))
        manifest = await opus.encode(folder, inputs, codec)
        for name in inputs:
            scratch.discard(folder / (name + ".flac"))
        async with asyncio.TaskGroup() as work:
            uploads = {tier: work.create_task(asyncio.to_thread(
                self.client.write, self.base + "output/" + tier, folder / tier)) for tier in opus.TIERS}
        files = {tier: task.result() for tier, task in uploads.items()}
        await self.client.post(self.base + "finish", files=files, opus=manifest)
        return True

    async def process(self, folder):
        sheet = self.job.get("sheet") or {}
        repair = self.job.get("repair")
        request = self.job.get("acquire")
        scan = self.job.get("checkInstrumental")
        if "opus" in self.job:
            transfer.check(not (repair or request or scan))
            return await self.stream_assets(folder)
        expected = set(STEMS[:3]) if scan else set(STEMS) if repair else (set() if request else {"source"})
        transfer.check(sum(map(bool, (repair, request, scan))) <= 1)
        transfer.check(set(self.job["inputs"]) == expected)
        files = {}
        for name, size in self.job["inputs"].items():
            dest = folder / (name + ".flac" if repair or scan else "source")
            await asyncio.to_thread(self.client.read, self.base + "input/" + name, dest, size)
        if scan:
            instrumental = await asyncio.to_thread(is_instrumental, folder)
            await self.client.post(self.base + "finish", instrumental=instrumental)
            return True
        if request:
            async def progress(n):
                if not n or time.monotonic() - self.last >= 0.6:
                    await self.stage("Retrieving audio", n * .05, downloadProgress=n)

            failure = await acquisition.acquire(self.providers, request, folder / "source", progress)
            if failure:
                await self.client.post(self.base + "acquisition-error", **failure)
                return
        out = folder / "result"
        out.mkdir()
        if repair:
            repair.update(allowLookup=False, allowCatalog=bool(sheet),
                          catalogSheet=sheet if sheet.get("lyrics") else None,
                          lyricContext=sheet if sheet.get("context") else None)
            names = [name + ".flac" for name in STEMS]
            result = await self.infer("repair", folder, out, repair, names)
            if result.get("audio"):
                files = {name: out / (name + ".flac") for name in STEMS[1:]}
            fields = {k: result[k] for k in ("singers", "lyrics", "repairCredit", "summary",
                                             "catalogVerified") if k in result}
        else:
            await codec(folder, "-format_whitelist", FORMATS, "-threads", "1", "-i", "source",
                        "-t", "1201", "-vn", "-map", "0:a:0", "-map_metadata", "-1", "-ac", "2",
                        "-ar", "44100", "-c:a", "pcm_f32le", "original.wav")
            duration = sf.info(folder / "original.wav").duration
            transfer.check(0 < duration <= 1200)
            if request:
                size = await asyncio.to_thread(self.client.write, self.base + "output/source", folder / "source")
                await self.client.post(self.base + "acquired", size=size)
            tags = await recording_tags(folder)
            scratch.discard(folder / "source")
            if not sheet.get("lyricsEdited") and abs(self.job.get("duration", 0) - duration) > 0.1:
                lookup = await self.client.post(self.base + "decoded", duration=duration, tags=tags)
                if lookup.get("deferred"):
                    return
                sheet = lookup["sheet"]
            await self.stage("Separating vocals", 8)
            await self.infer("split", folder, folder, {}, ["original.wav"])
            # Missing lyrics alone never imply an instrumental. Respect even
            # untimed catalog words before deciding to skip the speech models.
            instrumental = (not any(sheet.get(k) for k in ("lyrics", "lyricsEdited", "context"))
                            and await asyncio.to_thread(is_instrumental, folder))
            transcribing = not sheet.get("lyrics") and os.getenv("PJEVO_TRANSCRIBE") != "0"
            if not instrumental:
                await self.stage("Transcribing" if transcribing else "Finding lead parts and doubles", 77)
            split = ["lead.wav", "backing.wav"]
            lyrics = [dict(line, end=min(duration, line["end"])) for line in sheet.get("lyrics", [])
                      if line["start"] < duration]

            async def speech():
                if instrumental or os.getenv("PJEVO_TRANSCRIBE") == "0":
                    return {}
                if lyrics:
                    request = {"task": "align", "input": {"lyrics": lyrics, "duration": duration}}
                    return await self.infer("speech", folder, out, request, split)
                request = {"task": "transcribe", "input": {"context": sheet.get("context", "")}}
                return await self.infer("speech", folder, out, request, ["lead.wav"])

            async def encode(name):
                await codec(folder, "-i", name + ".wav", "-filter:a", "volume=0.70",
                            "-c:a", "flac", "-sample_fmt", "s32", "-compression_level", "3",
                            name + ".flac")
                files[name] = folder / (name + ".flac")

            async with asyncio.TaskGroup() as work:
                transcript = work.create_task(speech())
                encoders = {name: work.create_task(encode(name)) for name in STEMS}
                # Doubles and harmony must sum to the published PCM24 backing.
                # Raw separation can exceed full scale before the volume filter.
                await encoders["lead"]
                await encoders["backing"]
                if not instrumental:
                    await self.infer("parts", folder, out, {"task": "parts"}, ["lead.flac", "backing.flac"])
            # Speech and all encoders have finished. Drop the large PCM copies
            # before potentially slow uploads.
            for name in STEMS:
                scratch.discard(folder / (name + ".wav"))
            fields = dict(transcript.result(), duration=duration, tags=tags, instrumental=instrumental)
            if (out / "singers.json").is_file():
                fields["singers"] = json.loads((out / "singers.json").read_text())
            if (out / "doubles.flac").is_file():
                files.update(harmony=out / "backing.flac", doubles=out / "doubles.flac")
        await self.stage("Checking repair" if repair else "Saving stems", 94, step="verify")
        sizes = {}
        for name, path in files.items():
            sizes[name] = await asyncio.to_thread(self.client.write, self.base + "output/" + name, path)
        await self.client.post(self.base + "finish", files=sizes, **fields)
        return True

    async def renew(self):
        while True:
            await asyncio.sleep(25)
            await self.client.post(self.base + "progress")

    async def run(self):
        scratch.require_space(3)
        with scratch.workspace() as folder:
            async with asyncio.TaskGroup() as tasks:
                renew = tasks.create_task(self.renew())
                published = await self.process(folder)
                renew.cancel()
        # A deferred lookup or a provider retry also exits without an error.
        return published


async def events(client, ready):
    # A hibernating Durable Object wakes us for new work. Also poll once a
    # minute in case the connection was interrupted while a job was queued.
    url = client.base.replace("https://", "wss://").replace("http://", "ws://") + "events"
    while True:
        try:
            async with remote.DirectConnect(url, additional_headers=client.headers,
                    proxy=None, compression=None, max_size=32, ping_interval=25) as ws:
                ready.set()
                async for message in ws:
                    if message == "work":
                        ready.set()
        except (OSError, remote.WebSocketException, TimeoutError):
            pass
        await asyncio.sleep(15)


async def main():
    if not os.access(os.getenv("PJEVO_SPLIT", ""), os.X_OK):
        raise SystemExit("Run setup and build the separator first.")
    client = Client(os.environ["PJEVO_WORKER_URL"], remote.credentials())
    updates = rollout.installed()
    try:
        providers = updates.commands if updates else acquisition.commands()
    except (OSError, ValueError):
        print("Invalid acquisition configuration. Provider jobs disabled.", flush=True)
        providers = {}
    print(f"Processor ready with {len(providers)} acquisition providers", flush=True)
    models = {role: remote.Model(role) for role in transfer.ROLES}
    ready = asyncio.Event()
    listener = asyncio.create_task(events(client, ready))
    task = asyncio.current_task()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, task.cancel)
    try:
        while True:
            ready.clear()
            try:
                scratch.recover()
                scratch.require_space(3)
                job = await client.post("claim", acquisitionProviders=list(providers),
                                        checkInstrumental=True, opus=1)
                if not job.get("idle"):
                    attempt = Attempt(client, models, job, providers)
                    try:
                        published = await attempt.run()
                    except Exception as error:
                        print("Model attempt failed:", type(error).__name__, flush=True)
                        await client.post(attempt.base + "fail")
                    else:
                        if published and updates:
                            updates.published((job.get("acquire") or {}).get("provider"))
                    continue
                try:
                    await asyncio.wait_for(ready.wait(), 60)
                except TimeoutError:
                    await asyncio.gather(*(m.close() for m in models.values()))
            except (OSError, ValueError, RuntimeError) as error:
                print("Processor unavailable:", type(error).__name__, flush=True)
                await asyncio.sleep(15)
    except asyncio.CancelledError:
        pass
    finally:
        listener.cancel()
        await asyncio.gather(listener, *(m.close() for m in models.values()), return_exceptions=True)
        if updates:
            updates.lock.close()


if __name__ == "__main__":
    asyncio.run(main())
