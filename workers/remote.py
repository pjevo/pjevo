"""Outbound-only processor for the private cloud orchestrator."""

import asyncio
import json
import os
from pathlib import Path
import re
import signal
import sys
from urllib.parse import urlsplit

from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus, WebSocketException

from workers import processor, scratch, transfer as wire


class DirectConnect(connect):
    # A worker credential must never be forwarded to a redirect target.
    def process_redirect(self, exc):
        return exc


def address(url):
    target = urlsplit(url)
    local = target.scheme == "ws" and target.hostname == "127.0.0.1"
    if (not target.hostname or target.username is not None or target.query or target.fragment
            or target.path not in ("", "/") or (not local and target.scheme != "wss")):
        sys.exit("Set PJEVO_WORKER_URL to wss://your-host")
    return url.rstrip("/")


def credentials():
    path = Path(os.environ["PJEVO_WORKER_TOKEN_FILE"]).expanduser()
    if not path.is_file() or path.is_symlink() or path.stat().st_mode & 0o077:
        sys.exit("Use a private worker token file with mode 0600")
    token = path.read_text().strip()
    name = os.getenv("PJEVO_WORKER_ID", "mac")
    if not re.fullmatch("[a-f0-9]{64}", token) or not re.fullmatch("[a-z0-9_-]{1,48}", name):
        sys.exit("Invalid worker ID or token")
    return {"Authorization": f"Bearer {name}.{token}"}


def local_request(role, body, names, folder, out):
    if role == "split":
        return " ".join(os.fsencode(p).hex() for p in (folder / "original.wav", out))
    stems = {Path(name).stem: name for name in names if name.endswith((".wav", ".flac"))}
    if role == "repair":
        body["song"]["audio"] = {key: "/media/local/" + name for key, name in stems.items()}
        return wire.encode(dict(body, folder=str(folder), output=str(out), allowLookup=False))
    params = {stem: str(folder / name) for stem, name in stems.items()}
    if role == "parts":
        return wire.encode(dict(params, task="parts", out=str(out)))
    return wire.encode(dict(params, task=body["task"], input=body.get("input")))


class Model:
    def __init__(self, role, *, cpu=False):
        wire.check(not cpu or role == "split")
        self.role = role
        self.cpu = cpu
        self.child = None

    async def close(self):
        child, self.child = self.child, None
        if child is not None:
            await processor.shutdown(child)

    async def run(self, ws, attempt, request):
        if self.child is None:
            # Even a trusted gateway cannot opt a Mac into online services.
            self.child = await processor.start(self.role, b"offline", cpu=self.cpu)
            wire.check(await self.child.stdout.readline() == b"pjevo-ready\n")
        self.child.stdin.write(request.encode() + b"\n")
        await self.child.stdin.drain()
        while True:
            line = (await self.child.stdout.readline()).decode().rstrip("\n")
            if line == "pjevo-failed":
                raise RuntimeError("Model error")
            if line == "pjevo-done":
                return None
            if line.startswith("pjevo-done "):
                return json.loads(line[11:])
            wire.check(wire.PROGRESS.fullmatch(line))
            await ws.send(wire.encode({"id": attempt, "progress": line}))

    async def process(self, ws, packet):
        attempt, body, sizes = packet["id"], packet["body"], packet["files"]
        wire.check(re.fullmatch("[0-9a-f]{32}", attempt) and isinstance(sizes, dict))
        wire.inputs(self.role, body, set(sizes))
        scratch.recover()
        with scratch.workspace() as folder:
            out = folder / ".repair-output"
            out.mkdir()
            await wire.receive(ws, sizes, folder)
            request = local_request(self.role, body, sizes, folder, out)
            try:
                result = await self.run(ws, attempt, request)
                files = {name: out / name for name in wire.OUTPUTS[self.role]
                         if (out / name).is_file() and not (out / name).is_symlink()}
                wire.outputs(self.role, result, set(files))
            except Exception as exc:
                print(f"{self.role} failed ({type(exc).__name__})", flush=True)
                await self.close()
                await ws.send(wire.encode({"id": attempt, "failed": True}))
                return
            await wire.send(ws, {"id": attempt, "result": result}, files)

    async def serve(self, ws):
        idle = max(1, int(os.getenv("PJEVO_WORKER_IDLE_SECONDS", "120")))
        try:
            while True:
                try:
                    async with asyncio.timeout(idle if self.child else None):
                        raw = await ws.recv()
                except TimeoutError:
                    await self.close()
                    continue
                await self.process(ws, wire.decode(raw))
        finally:
            await self.close()


async def session(ws, role):
    # A disconnect while waiting on inference must also kill its subprocesses.
    run = asyncio.create_task(Model(role).serve(ws))
    closed = asyncio.create_task(ws.wait_closed())
    try:
        done, _ = await asyncio.wait([run, closed], return_when=asyncio.FIRST_COMPLETED)
        if run in done:
            run.result()
    finally:
        for task in (run, closed):
            task.cancel()
        await asyncio.gather(run, closed, return_exceptions=True)


async def remote(url, role, headers):
    delay = 1
    while True:
        try:
            async with DirectConnect(f"{url}/processor/v1/{role}", additional_headers=headers,
                                     proxy=None, **wire.OPTIONS) as ws:
                print(f"Connected ({role})", flush=True)
                delay = 1
                await session(ws, role)
        except InvalidStatus as exc:
            if exc.response.status_code in (401, 403):
                raise RuntimeError("Gateway rejected worker credentials") from None
        except (OSError, ValueError, KeyError, TypeError, WebSocketException) as exc:
            print(f"{role} disconnected ({type(exc).__name__})", flush=True)
        await asyncio.sleep(delay)
        delay = min(delay * 2, 30)


async def main():
    if not os.access(os.getenv("PJEVO_SPLIT", ""), os.X_OK):
        sys.exit("Missing separator. Start with make remote-worker after ./setup.sh")
    url = address(os.getenv("PJEVO_WORKER_URL", ""))
    headers = credentials()
    scratch.recover()
    task = asyncio.current_task()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, task.cancel)
    try:
        async with asyncio.TaskGroup() as group:
            for role in wire.ROLES:
                group.create_task(remote(url, role, headers))
    except asyncio.CancelledError:
        pass


if __name__ == "__main__":
    asyncio.run(main())
