"""One-off Opus migration on a configured processor, without claiming normal jobs."""

import asyncio
import os
import shutil
import tempfile
import time

import requests

from workers import native, remote, transfer


def reason(error):
    if isinstance(error, BaseExceptionGroup):
        return ",".join(reason(item) for item in error.exceptions)
    if isinstance(error, RuntimeError) and str(error).startswith("Processor HTTP "):
        return str(error)
    return type(error).__name__


async def drain(client):
    failures = 0
    while True:
        if shutil.disk_usage(tempfile.gettempdir()).free < 6 * 1024**3:
            raise OSError("Insufficient scratch space")
        try:
            job = await client.post("opus/claim", opus=1)
        except (requests.RequestException, RuntimeError):
            if failures >= 3:
                raise
            failures += 1
            await asyncio.sleep(15)
            continue
        if job.get("idle"):
            return
        transfer.check(job.get("opus") == 1)
        attempt = native.Attempt(client, {}, job)
        started = time.monotonic()
        try:
            await attempt.run()
        except Exception as error:
            print("Opus attempt failed", reason(error), flush=True)
            await client.post(attempt.base + "fail")
            failures += 1
            if failures >= 3:
                raise RuntimeError("Repeated Opus failures") from None
            await asyncio.sleep(5)
        else:
            failures = 0
            print(f"Published in {time.monotonic() - started:.1f}s", flush=True)


async def main():
    client = native.Client(os.environ["PJEVO_WORKER_URL"], remote.credentials())
    async with asyncio.TaskGroup() as tasks:
        for _ in range(2):
            tasks.create_task(drain(client))


if __name__ == "__main__":
    asyncio.run(main())
