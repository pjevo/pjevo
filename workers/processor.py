"""Mac processor. Connect out to the local orchestrator, never open the database."""

import asyncio
import os
from pathlib import Path
import signal
import stat
import sys


def command(role):
    # This list is local. The orchestrator cannot send arbitrary commands.
    if role == "split":
        return [os.environ["PJEVO_SPLIT"], "--worker"]
    priority = "5" if role == "speech" else "10"
    return ["nice", "-n", priority, sys.executable, "-B", "tools/model_worker.py", role]


async def start(role, mode, *, cpu=False):
    env = dict(os.environ, PJEVO_CHECKPOINT="1", PJEVO_REPAIR_PROGRESS="1",
               OMP_NUM_THREADS="2", OPENBLAS_NUM_THREADS="1")
    if cpu:
        if role != "split" or mode != b"offline":
            raise ValueError("CPU recovery requires the offline separator")
        # Replay older separations without changing any other model's backend.
        env.update(PJEVO_ACCELERATOR="cpu", PJEVO_THREADS="4")
    # Either process can disable online work. Never change review providers
    # or upload text when the worker and orchestrator disagree.
    if mode == b"offline":
        env["PJEVO_OFFLINE"] = "1"
    if env.get("PJEVO_ASTRA", "codex") != mode.decode():
        env["PJEVO_ASTRA"] = "off"
    return await asyncio.create_subprocess_exec(
        *command(role),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        env=env,
        limit=9 * 1024 * 1024,
        start_new_session=True,
    )


async def shutdown(child):
    if child.returncode is None:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    # Drain pending pipe data even if the orchestrator went away mid-result.
    await child.communicate()


async def serve(role, reader, writer):
    hello = await reader.readline()
    if not hello:
        return
    version, _, mode = hello.rstrip().partition(b" ")
    if version != b"pjevo-v1" or mode not in (b"api", b"codex", b"off", b"offline"):
        raise RuntimeError("Incompatible orchestrator")
    child = await start(role, mode)

    async def requests():
        while line := await reader.readline():
            if line == b"pjevo-ping\n":
                writer.write(b"pjevo-pong\n")
                await writer.drain()
            else:
                child.stdin.write(line)
                await child.stdin.drain()

    async def responses():
        while block := await child.stdout.read(65536):
            writer.write(block)
            await writer.drain()

    tasks = [asyncio.create_task(requests()), asyncio.create_task(responses())]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        # Disconnect cancels the entire job, including any codec subprocesses.
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await shutdown(child)


async def connect(directory, role):
    while True:
        try:
            meta = directory.lstat()
            if (not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid()
                    or meta.st_mode & 0o077):
                raise RuntimeError(f"Expected a private processor directory at {directory}")
            endpoint = directory / role
            info = endpoint.lstat()
            if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
                raise RuntimeError(f"Untrusted processor socket at {endpoint}")
            reader, writer = await asyncio.open_unix_connection(
                str(endpoint), limit=9 * 1024 * 1024,
            )
            try:
                await serve(role, reader, writer)
            finally:
                writer.close()
                await writer.wait_closed()
        except (FileNotFoundError, ConnectionError):
            pass  # The orchestrator can start later or restart during an update.
        await asyncio.sleep(0.5)


async def main():
    directory = Path(os.getenv("PJEVO_DATA", "data")).resolve() / ".processor"
    if not os.access(os.environ.get("PJEVO_SPLIT", ""), os.X_OK):
        sys.exit("Missing separator. Run ./setup.sh and start with make worker.")
    print(f"Pjevo processor connecting to {directory}", flush=True)
    loop = asyncio.get_running_loop()
    task = asyncio.current_task()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, task.cancel)
    try:
        async with asyncio.TaskGroup() as group:
            for role in ("split", "parts", "speech", "repair"):
                group.create_task(connect(directory, role))
    except asyncio.CancelledError:
        pass


if __name__ == "__main__":
    asyncio.run(main())
