"""One-off Opus migration or CPU verification, without claiming normal jobs."""

import asyncio
import argparse
import os
import re
import time

import requests

from workers import native, remote, scratch, transfer


def reason(error):
    if isinstance(error, BaseExceptionGroup):
        return ",".join(reason(item) for item in error.exceptions)
    if isinstance(error, RuntimeError) and str(error).startswith("Processor HTTP "):
        return str(error)
    return type(error).__name__


async def drain(client, historical=False, *, cpu_recovery=False, opus_only=False, rebuild=None):
    models = {role: remote.Model(role) for role in ("split", "parts")}
    try:
        await _drain(client, historical, cpu_recovery, opus_only, rebuild, models)
    finally:
        await asyncio.gather(*(model.close() for model in models.values()))


async def _drain(client, historical, cpu_recovery, opus_only, rebuild, models):
    if rebuild is not None:
        transfer.check(re.fullmatch("[a-f0-9]{32}", rebuild))
    recording = opus_only and rebuild is not None
    label = ("CPU verification" if cpu_recovery else "Review recording" if recording
             else "Opus retention" if opus_only else "Opus")
    failures = 0
    unavailable = 0
    while True:
        scratch.recover()
        scratch.require_space(6)
        try:
            if cpu_recovery:
                job = await client.post("compact/claim", compact=1, cpu=True)
            elif recording:
                job = await client.post("recording/rebuild", recording=1, version=rebuild)
            elif opus_only:
                job = await client.post("compact/claim", compact=3)
            elif rebuild is not None:
                job = await client.post("opus/rebuild", opus=1, opusRecovery=1, version=rebuild)
            else:
                job = await client.post("opus/claim", opus=1, opusRecovery=1, historical=historical)
        except (requests.RequestException, RuntimeError) as error:
            if rebuild is not None or unavailable >= 10 or str(error).startswith("Processor HTTP 4"):
                raise
            unavailable += 1
            await asyncio.sleep(min(120, 15 * unavailable))
            continue
        unavailable = 0
        if job.get("idle"):
            transfer.check(rebuild is None)
            return
        if cpu_recovery:
            transfer.check(job.get("compact") == 1 and job.get("cpu") is True)
        elif recording:
            transfer.check(job.get("recording") == 1)
        elif opus_only:
            transfer.check(job.get("compact") == 3 and "cpu" not in job and "recording" not in job)
        else:
            transfer.check(job.get("opus") == 1 and "cpu" not in job and "compact" not in job)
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
                if rebuild is not None:
                    raise
                await asyncio.sleep(15)
                continue
            if rebuild is not None:
                raise
            failures += 1
            if failures >= 3:
                raise RuntimeError(f"Repeated {label} failures") from None
            await asyncio.sleep(5)
        else:
            failures = 0
            print(f"{label} finished in {time.monotonic() - started:.1f}s", flush=True)
            if rebuild is not None:
                return


async def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--historical", action="store_true", help="Only encode inactive review and rollback versions")
    mode.add_argument("--cpu-recovery", action="store_true", help="Recheck retained stems with the CPU separator")
    mode.add_argument("--opus-only", action="store_true", help="Verify recovery and retain Opus playback only")
    mode.add_argument("--rebuild", metavar="VERSION", help="Regenerate Opus packs for a specific version")
    mode.add_argument("--rebuild-recording", metavar="VERSION", help="Regenerate a pending review's original recording")
    args = parser.parse_args()
    client = native.Client(os.environ["PJEVO_WORKER_URL"], remote.credentials())
    if args.rebuild_recording is not None:
        return await drain(client, opus_only=True, rebuild=args.rebuild_recording)
    if args.cpu_recovery or args.rebuild is not None:
        return await drain(client, cpu_recovery=args.cpu_recovery, rebuild=args.rebuild)
    async with asyncio.TaskGroup() as tasks:
        for _ in range(2):
            tasks.create_task(drain(client, args.historical, opus_only=args.opus_only))


if __name__ == "__main__":
    asyncio.run(main())
