"""Loopback WSS upstream. One Rust socket per role, many outbound Mac clients."""

import asyncio
from collections import deque
from http import HTTPStatus
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
from urllib.parse import urlsplit

from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from workers import transfer as wire


def job(root, role, line):
    """Only Rust supplies host paths. Replace each path with a logical stem name."""
    songs = root / "songs"
    files = {}
    if role == "split":
        src, dest = (Path(os.fsdecode(bytes.fromhex(value))) for value in line.decode().split())
        wire.check(src == dest / "original.wav" and dest.name == "_work")
        files["original.wav"] = src
        body = {}
    else:
        body = json.loads(line)
        if role == "repair":
            folder = Path(body.pop("folder"))
            dest = Path(body.pop("output"))
            wire.check(dest.parent == folder and dest.name.startswith(".repair-"))
            audio = body["song"].pop("audio")
            for stem in wire.STEMS:
                if audio.get(stem):
                    src = folder / Path(urlsplit(audio[stem]).path).name
                    files[stem + src.suffix] = src
            sheet = folder / "catalog-timing.json"
            if body.get("allowCatalog") and sheet.is_file() and 0 < sheet.stat().st_size <= 2000000:
                files[sheet.name] = sheet
        else:
            for stem in ("lead", "backing"):
                if stem in body:
                    src = Path(body.pop(stem))
                    files[stem + src.suffix] = src
            dest = Path(body.pop("out")) if role == "parts" else None
            if dest:
                wire.check(dest.name.startswith(".vocals-"))
    wire.inputs(role, body, set(files))
    # Limit even local socket callers to one recording and its own scratch space.
    directory = next(iter(files.values())).parent
    song = directory.parent if directory.name == "_work" else directory
    wire.check(song.parent == songs)
    for path in files.values():
        wire.check(path.parent == directory and path.is_file() and path.resolve(strict=True) == path)
    if dest is not None:
        wire.check(dest.parent == song and dest.is_dir() and dest.resolve(strict=True) == dest)
    return body, files, dest


async def hydrate(files):
    origin = os.getenv("PJEVO_BLOB_ORIGIN")
    if not origin:
        return
    wire.check(origin == "http://127.0.0.1:4791")
    import requests

    for path in files.values():
        if path.suffix == ".flac":
            # Never stream a sparse placeholder to a model.
            res = await asyncio.to_thread(requests.post, origin + "/hydrate", timeout=180,
                                          json={"song": path.parent.name, "file": path.name},
                                          allow_redirects=False)
            wire.check(res.status_code == 204)


async def execute(ws, role, task, writer):
    body, files, dest = task
    await hydrate(files)
    attempt = secrets.token_hex(16)
    await wire.send(ws, {"id": attempt, "body": body}, files)
    while True:
        reply = wire.decode(await ws.recv())
        wire.check(reply["id"] == attempt)
        if "progress" not in reply:
            break
        progress = reply["progress"]
        wire.check(wire.PROGRESS.fullmatch(progress))
        writer.write(progress.encode() + b"\n")
        await writer.drain()
    if reply.get("failed") is True:
        return b"pjevo-failed\n"
    result, sizes = reply["result"], reply["files"]
    wire.check(isinstance(sizes, dict))
    wire.outputs(role, result, set(sizes))
    payload = b"" if result is None else b" " + wire.encode(result).encode()
    wire.check(len(payload) <= wire.LIMIT)
    if sizes:
        # Interrupted uploads never become a valid separator checkpoint.
        with tempfile.TemporaryDirectory(dir=dest, prefix=".transfer-") as tmp:
            await wire.receive(ws, sizes, Path(tmp))
            for name in sizes:
                os.replace(Path(tmp) / name, dest / name)
    return b"pjevo-done" + payload + b"\n"


class Pool:
    """Rust serializes each role. Rotate live peers and recover a lost transfer."""

    def __init__(self):
        self.peers = deque()
        self.ready = asyncio.Event()

    def remove(self, ws):
        self.peers.remove(ws)
        if not self.peers:
            self.ready.clear()

    async def register(self, ws):
        self.peers.append(ws)
        self.ready.set()
        try:
            await ws.wait_closed()
        finally:
            self.remove(ws)

    async def dispatch(self, role, task, writer):
        while True:
            await self.ready.wait()
            ws = self.peers[0]
            self.peers.rotate(-1)
            try:
                return await execute(ws, role, task, writer)
            except ConnectionClosed:
                # The model runs offline. Replaying a lost attempt has no external effects.
                await asyncio.sleep(0.25)
            except BaseException:
                await ws.close(1011)
                raise


async def local_session(root, role, pool, reader, writer):
    hello = await reader.readline()
    wire.check(hello.startswith(b"pjevo-v1 "))
    writer.write(b"pjevo-ready\n")
    await writer.drain()
    while line := await reader.readline():
        if line == b"pjevo-ping\n":
            if not pool.peers:
                return
            writer.write(b"pjevo-pong\n")
            await writer.drain()
            continue
        task = job(root, role, line)
        # No pipelining. A read before completion means Rust cancelled this job.
        cancelled = asyncio.create_task(reader.read(1))
        running = asyncio.create_task(pool.dispatch(role, task, writer))
        try:
            await asyncio.wait([running, cancelled], return_when=asyncio.FIRST_COMPLETED)
            if cancelled.done():
                return
            writer.write(running.result())
            await writer.drain()
        finally:
            cancelled.cancel()
            running.cancel()
            await asyncio.gather(cancelled, running, return_exceptions=True)


async def bridge(root, role, pool):
    endpoint = root / ".processor" / role
    while True:
        await pool.ready.wait()
        try:
            reader, writer = await asyncio.open_unix_connection(
                str(endpoint), limit=wire.LIMIT + 4096)
            try:
                await local_session(root, role, pool, reader, writer)
            finally:
                writer.close()
                await writer.wait_closed()
        except (FileNotFoundError, ConnectionError):
            pass
        except Exception as error:
            print(f"{role} bridge error ({type(error).__name__})", flush=True)
        await asyncio.sleep(0.25)


def authenticate(keys):
    def authorize(ws, request):
        auth = request.headers.get_all("Authorization")
        match = re.fullmatch(r"Bearer ([a-z0-9_-]{1,48})\.([a-f0-9]{64})", auth[0]) if len(auth) == 1 else None
        if ("Origin" not in request.headers and match
                and request.path in {"/processor/v1/" + role for role in wire.ROLES}):
            expected = json.loads(keys.read_text()).get(match[1], "")
            if secrets.compare_digest(expected, match[2]):
                return None
        return ws.respond(HTTPStatus.UNAUTHORIZED, "Unauthorized\n")
    return authorize


async def main(host="127.0.0.1"):
    root = Path(os.environ["PJEVO_DATA"]).resolve()
    keys = Path(os.environ["PJEVO_WORKER_KEYS_FILE"])
    wire.check(keys.is_file() and not keys.stat().st_mode & 0o077 and json.loads(keys.read_text()))
    pools = {role: Pool() for role in wire.ROLES}

    async def handler(ws):
        await pools[ws.request.path.split("/")[-1]].register(ws)

    port = int(os.getenv("PJEVO_GATEWAY_PORT", "4790"))
    async with serve(handler, host, port, process_request=authenticate(keys),
                     **wire.OPTIONS) as server:
        print(f"Processor gateway on {host}:{server.sockets[0].getsockname()[1]}", flush=True)
        async with asyncio.TaskGroup() as group:
            for role, pool in pools.items():
                group.create_task(bridge(root, role, pool))


if __name__ == "__main__":
    asyncio.run(main())
