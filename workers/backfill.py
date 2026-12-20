"""One-off Opus migration on a configured processor, without claiming normal jobs."""

import asyncio
import argparse
import os
import time

import requests

from workers import native, remote, scratch, transfer


def reason(error):
    if isinstance(error, BaseExceptionGroup):
        return ",".join(reason(item) for item in error.exceptions)
    if isinstance(error, RuntimeError) and str(error).startswith("Processor HTTP "):
        return str(error)
    return type(error).__name__


async def drain(client, historical=False):
    failures = 0
    unavailable = 0
    while True:
        scratch.recover()
        scratch.require_space(6)
        try:
            job = await client.post("opus/claim", opus=1, historical=historical)
        except (requests.RequestException, RuntimeError) as error:
            if unavailable >= 10 or str(error).startswith("Processor HTTP 4"):
                raise
            unavailable += 1
            await asyncio.sleep(min(120, 15 * unavailable))
            continue
        unavailable = 0
        if job.get("idle"):
            return
        transfer.check(job.get("opus") == 1)
        attempt = native.Attempt(client, {}, job)
        started = time.monotonic()
        try:
            await attempt.run()
        except Exception as error:
            print("Opus attempt failed", reason(error), flush=True)
            try:
                await client.post(attempt.base + "fail")
            except (requests.RequestException, RuntimeError) as report:
                # The service can go offline mid-upload or the version can
                # change. The lease will expire without cancelling its peer.
                print("Could not release Opus lease", reason(report), flush=True)
                await asyncio.sleep(15)
                continue
            failures += 1
            if failures >= 3:
                raise RuntimeError("Repeated Opus failures") from None
            await asyncio.sleep(5)
        else:
            failures = 0
            print(f"Published in {time.monotonic() - started:.1f}s", flush=True)


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--historical", action="store_true", help="Only encode inactive review and rollback versions")
    args = parser.parse_args()
    client = native.Client(os.environ["PJEVO_WORKER_URL"], remote.credentials())
    async with asyncio.TaskGroup() as tasks:
        for _ in range(2):
            tasks.create_task(drain(client, args.historical))


if __name__ == "__main__":
    asyncio.run(main())
