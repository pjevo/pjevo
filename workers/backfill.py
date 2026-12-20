"""One-off Opus migration or CPU verification, without claiming normal jobs."""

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


async def drain(client, historical=False, *, cpu_recovery=False):
    models = {"parts": remote.Model("parts")} if cpu_recovery else {}
    try:
        await _drain(client, historical, cpu_recovery, models)
    finally:
        await asyncio.gather(*(model.close() for model in models.values()))


async def _drain(client, historical, cpu_recovery, models):
    label = "CPU verification" if cpu_recovery else "Opus"
    failures = 0
    unavailable = 0
    while True:
        scratch.recover()
        scratch.require_space(6)
        try:
            if cpu_recovery:
                job = await client.post("compact/claim", compact=1, cpu=True)
            else:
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
        if cpu_recovery:
            transfer.check(job.get("compact") == 1 and job.get("cpu") is True)
        else:
            transfer.check(job.get("opus") == 1 and "cpu" not in job)
        attempt = native.Attempt(client, models, job)
        started = time.monotonic()
        try:
            await attempt.run()
        except Exception as error:
            print(label, "attempt failed", reason(error), flush=True)
            try:
                await client.post(attempt.base + "fail")
            except (requests.RequestException, RuntimeError) as report:
                # The service can go offline mid-upload or the version can
                # change. The lease will expire without cancelling its peer.
                print("Could not release", label, "lease", reason(report), flush=True)
                await asyncio.sleep(15)
                continue
            failures += 1
            if failures >= 3:
                raise RuntimeError(f"Repeated {label} failures") from None
            await asyncio.sleep(5)
        else:
            failures = 0
            print(f"{label} finished in {time.monotonic() - started:.1f}s", flush=True)


async def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--historical", action="store_true", help="Only encode inactive review and rollback versions")
    mode.add_argument("--cpu-recovery", action="store_true", help="Recheck retained stems with the CPU separator")
    args = parser.parse_args()
    client = native.Client(os.environ["PJEVO_WORKER_URL"], remote.credentials())
    if args.cpu_recovery:
        return await drain(client, cpu_recovery=True)
    async with asyncio.TaskGroup() as tasks:
        for _ in range(2):
            tasks.create_task(drain(client, args.historical))


if __name__ == "__main__":
    asyncio.run(main())
