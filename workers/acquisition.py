"""Run an operator-installed audio provider for a single leased recording."""
import asyncio
import json
import os
from contextlib import suppress
from pathlib import Path
import re
import signal
import stat

from workers.transfer import check

MAX = 150 * 1024**2
LINE = 16384


def commands():
    path = Path(os.environ.get("PJEVO_ACQUISITION_CONFIG", Path.home() / ".config/pjevo/acquisition.json"))
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {}
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(fd)
        check(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
              and not info.st_mode & 0o077 and info.st_size <= 65536)
        data = json.load(file)
    check(type(data) is dict and len(data) <= 32)
    for provider, argv in data.items():
        check(re.fullmatch(r"[a-z][a-z0-9-]{0,47}", provider)
              and type(argv) is list and argv and all(type(a) is str and a and "\0" not in a for a in argv)
              and os.path.isabs(argv[0]) and os.access(argv[0], os.X_OK))
    return data


async def receive(reader, external, target, progress):
    last = -1
    for _ in range(128):
        line = await reader.readline()
        check(line.endswith(b"\n") and len(line) <= LINE)
        frame = json.loads(line.decode())
        check(type(frame) is dict)
        if "error" in frame:
            error = frame["error"]
            check(error in ("failed", "unavailable", "denied", "rate_limited"))
            result = {"error": error}
            if error == "rate_limited" and type(frame.get("retryAfter")) is int:
                result["retryAfter"] = min(86400, max(2, frame["retryAfter"]))
            return result
        if "progress" in frame:
            n = frame["progress"]
            check(type(n) is int and last <= n <= 100)
            if n > last:
                await progress(n)
            last = n
            continue
        size = frame.get("size")
        check(frame.get("externalId") == external and type(size) is int and 0 < size <= MAX
              and isinstance(frame.get("meta"), dict) and frame["meta"].get("vcodec") == "none")
        with target.open("xb") as file:
            while size:
                part = await reader.readexactly(min(size, 256 * 1024))
                file.write(part)
                size -= len(part)
        return None
    raise ValueError("Too many provider frames")


async def acquire(config, request, target, progress):
    provider, external, surface = request["provider"], request["externalId"], request["surface"]
    check(provider in config and re.fullmatch(r"[A-Za-z0-9_-]{1,96}", external)
          and surface in ("music", "video"))
    payload = dict(protocolVersion=1, externalId=external, surface=surface)
    env = {k: os.environ[k] for k in ("PATH", "LANG", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE") if k in os.environ}
    env["HOME"] = env["TMPDIR"] = str(target.parent)
    async with asyncio.timeout(240):
        proc = await asyncio.create_subprocess_exec(
            *config[provider], stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, env=env, cwd=target.parent,
            start_new_session=True, limit=LINE)
        try:
            proc.stdin.write(json.dumps(payload).encode() + b"\n")
            await proc.stdin.drain()
            proc.stdin.close()
            result = await receive(proc.stdout, external, target, progress)
            check(not await proc.stdout.read(1) and await proc.wait() == 0)
            return result
        finally:
            if proc.returncode is None:
                # Give the helper time to clean up its own child processes.
                with suppress(ProcessLookupError):
                    os.killpg(proc.pid, signal.SIGTERM)
                try:
                    async with asyncio.timeout(3):
                        while await proc.stdout.read(65536):
                            pass
                        await proc.wait()
                except TimeoutError:
                    with suppress(ProcessLookupError):
                        os.killpg(proc.pid, signal.SIGKILL)
                    while await proc.stdout.read(65536):
                        pass
                    await proc.wait()
