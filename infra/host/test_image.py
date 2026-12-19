"""Run inside the built Linux image with networking restricted to loopback."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import signal
import tempfile

from aiohttp import ClientSession, DummyCookieJar
from infra.host import start
from infra.host.test_storage import MemoryBucket


async def check():
    bucket = MemoryBucket()
    start.Bucket = lambda: bucket
    origin = "https://private.example.org"
    headers = {"Origin": origin}
    key = secrets.token_hex(32)
    async with ClientSession(cookie_jar=DummyCookieJar()) as client:
        for iteration in range(2):
            with tempfile.TemporaryDirectory() as data:
                os.environ.update(PJEVO_PUBLIC_ORIGIN=origin, PROCESSORS=json.dumps({"mac": key}),
                                  PJEVO_DATA=str(Path(data).resolve()))
                task = asyncio.create_task(start.main())
                base = "http://127.0.0.1:8080"
                try:
                    async with asyncio.timeout(30):
                        while not task.done():
                            try:
                                async with client.get(base + "/ready") as res:
                                    if res.status == 204:
                                        break
                            except OSError:
                                pass
                            await asyncio.sleep(.2)
                    if task.done():
                        await task
                    async with client.get(base + "/api/health") as res:
                        assert res.status == 200 and (await res.json())["modelWorkers"]["mode"] == "attached"
                    async with client.post(base + "/api/account/session", headers={"Origin": "https://wrong.test"}) as res:
                        assert res.status == 403
                    if iteration == 0:
                        async with client.post(base + "/api/account/session", headers=headers) as res:
                            assert res.status == 200, (res.status, await res.text())
                            actor = (await res.json())["id"]
                            headers["Cookie"] = res.headers["Set-Cookie"].split(";")[0]
                            headers["X-Pjevo-Account"] = actor
                            assert "Secure" in res.headers["Set-Cookie"]
                            assert bucket.current is not None
                    async with client.get(base + "/api/account", headers=headers) as res:
                        assert res.status == 200, (res.status, await res.text())
                        assert (await res.json())["id"] == actor
                        assert "no-store" in res.headers["Cache-Control"]
                    async with client.get(base + "/hydrate", headers=headers) as res:
                        assert res.status == 404
                    async with client.ws_connect("http://127.0.0.1:4790/processor/v1/split",
                                                 headers={"Authorization": "Bearer mac." + key}):
                        pass
                finally:
                    if not task.done():
                        os.kill(os.getpid(), signal.SIGTERM)
                    await asyncio.wait_for(task, 30)
    print("Linux host startup, routing, worker auth and account restart passed.")


if __name__ == "__main__":
    asyncio.run(check())
