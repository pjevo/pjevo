"""One-off lossless migration of published Opus packs. No model or source access."""

import argparse
import asyncio
from collections import Counter
import os
import re

from workers import backfill, compact, native, opus, remote, scratch
from workers.transfer import check


def valid(value):
    return type(value) is str and re.fullmatch("[a-f0-9]{32}", value)


class Repack(native.Attempt):
    async def download(self, folder, kind, description):
        index = description["index"]
        check(index["v"] == 1 and valid(index["generation"]) and
              type(index["frames"]) is int and 0 < index["frames"] <= 1200 * opus.RATE)
        results = {}
        for tier in opus.TIERS:
            asset = description["files"][tier]
            size = asset["size"]
            check(type(size) is int and 0 < size <= 150 * 1024**2 and native.valid_digests(asset["hashes"]))
            path = folder / (kind + "." + tier)
            await asyncio.to_thread(self.client.read, self.base + kind + "/" + tier, path, size)
            results[tier] = await asyncio.to_thread(compact.digests, path)
            check(results[tier] == asset["hashes"])
        return results

    async def process(self, folder):
        check(self.job.get("repack") == 1 and not ({"inputs", "compact", "recording"} & self.job.keys()))
        before = self.job["before"]
        original = before["index"]
        frames = original["frames"]
        inputs = await self.download(folder, "input", before)
        proof = dict(verified=1, inputs=inputs, frames=frames, generation=original["generation"])
        peer = self.job.get("peer")
        if peer and peer["index"]["frames"] == frames:
            readback = await self.download(folder, "peer", peer)
            # Equal recovery receipts are a filter, never proof of identical Opus.
            for tier in opus.TIERS:
                if not await asyncio.to_thread(
                        opus.same_audio, folder / ("input." + tier), folder / ("peer." + tier),
                        original[tier], peer["index"][tier], frames):
                    break
            else:
                return await self.client.post(self.base + "finish", **proof, share=True,
                                              peer=peer["index"]["generation"], readback=readback)

        index, sizes, hashes = {}, {}, {}
        for tier in opus.TIERS:
            source, target = folder / ("input." + tier), folder / tier
            index[tier] = await asyncio.to_thread(opus.repack, source, target, original[tier], frames)
            if index[tier] is None:
                await self.client.post(self.base + "fail")
                return {"skipped": "no reduction"}
            await asyncio.to_thread(opus.verify_repack, source, target, original[tier], index[tier], frames)
        for tier in opus.TIERS:
            # Hash the actual R2 readback and match it to the verified local file.
            sizes[tier], hashes[tier] = await self.verified_upload(tier, folder / tier)
        return await self.client.post(self.base + "finish", **proof, index=index, files=sizes, readback=hashes)


async def migrate(client, limit=None, jobs=1):
    active, historical = [], []
    cursor = {}
    while True:
        page = await client.post("opus/repack", repack=1, list=True, **cursor)
        for item in page["versions"]:
            check(valid(item["version"]))
            (historical if item["historical"] else active).append(item["version"])
        if not page.get("after"):
            break
        check(valid(page["after"]) and page["after"] > cursor.get("after", ""))
        cursor = dict(after=page["after"])
    stats = Counter()
    print("Candidates", len(active), "current,", len(historical), "historical", flush=True)

    async def run(queue):
        nonlocal limit
        while queue:
            if limit is not None:
                if limit == 0:
                    return
                limit -= 1
            version = queue.pop()
            scratch.require_space(4)
            attempt = None
            try:
                result = await client.post("opus/repack", repack=1, version=version)
                if not result.get("skipped"):
                    attempt = Repack(client, {}, result)
                    result = await attempt.run()
            except (Exception, asyncio.CancelledError) as error:
                if attempt:
                    try:
                        await client.post(attempt.base + "fail")
                    except Exception as release:
                        print("Could not release lease:", backfill.reason(release), flush=True)
                reason = backfill.reason(error)
                if reason in ("Processor HTTP 409", "Processor HTTP 404"):
                    result = {"skipped": "conflict"}
                else:
                    print("Repack stopped:", reason, flush=True)
                    raise
            if "skipped" in result:
                stats["skipped_" + result["skipped"]] += 1
                if limit is not None:
                    limit += 1
            else:
                stats["shared" if result["shared"] else "repacked"] += 1
                stats["saved_bytes"] += result["saved"]
            print(dict(stats), flush=True)

    # Finish current generations first, so older versions can share them.
    for queue in (active, historical):
        async with asyncio.TaskGroup() as group:
            for _ in range(jobs):
                group.create_task(run(queue))
    return stats


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--limit", type=int, help="Bound the number of versions in a canary run")
    parser.add_argument("--jobs", choices=(1, 2), type=int, default=1)
    args = parser.parse_args()
    check(args.limit is None or args.limit > 0)
    client = native.Client(os.environ["PJEVO_WORKER_URL"], remote.credentials())
    await migrate(client, args.limit, args.jobs)


if __name__ == "__main__":
    asyncio.run(main())
