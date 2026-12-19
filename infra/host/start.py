"""Cloudflare Container entry point. User HTTP, blob hydration and worker sockets stay separate."""

import asyncio
import json
import os
from pathlib import Path
import signal
import tempfile
from urllib.parse import urlsplit

from aiohttp import ClientSession, ClientTimeout, DummyCookieJar, web
from multidict import CIMultiDict

from server import gateway
from .storage import Bucket, Library

HOP = {"connection", "keep-alive", "proxy-authorization", "proxy-authenticate", "te",
       "trailer", "transfer-encoding", "upgrade", "forwarded", "host", "authorization"}


def filtered(headers):
    return CIMultiDict((key, val) for key, val in headers.items()
                       if key.lower() not in HOP and not key.lower().startswith("x-forwarded-"))


async def listen(app, host, port):
    runner = web.AppRunner(app, access_log=None, shutdown_timeout=5)
    await runner.setup()
    await web.TCPSite(runner, host, port).start()
    return runner


def private_api(library):
    async def hydrate(request):
        body = await request.json()
        try:
            await asyncio.to_thread(library.hydrate, f"songs/{body['song']}/{body['file']}")
        except (ValueError, KeyError, OSError):
            raise web.HTTPServiceUnavailable() from None
        return web.Response(status=204)

    app = web.Application(client_max_size=4096)
    app.router.add_post("/hydrate", hydrate)
    return app


def public_api(library, client, origin, upstream="http://127.0.0.1:4787"):
    public = urlsplit(origin)
    if public.scheme != "https" or not public.hostname or origin != "https://" + public.netloc:
        raise ValueError("Invalid public origin")

    async def proxy(request):
        if request.path == "/ready":
            return web.Response(status=204)
        if not request.path.startswith(("/api/", "/media/")):
            raise web.HTTPNotFound()
        headers = filtered(request.headers)
        headers["Host"] = public.netloc
        headers["X-Forwarded-Proto"] = "https"
        if request.headers.get("Origin", origin) != origin:
            raise web.HTTPForbidden()
        async with client.request(request.method, upstream + request.raw_path,
                                  data=request.content if request.can_read_body else None,
                                  headers=headers, allow_redirects=False) as res:
            if request.method not in ("GET", "HEAD", "OPTIONS") and 200 <= res.status < 400:
                # The Rust transaction finished. Do not acknowledge it before R2 publication.
                try:
                    await asyncio.to_thread(library.checkpoint)
                except Exception as exc:
                    print(f"Checkpoint failed ({type(exc).__name__})", flush=True)
                    raise web.HTTPServiceUnavailable(
                        text='{"error":"Storage sync pending. Refresh before retrying."}',
                        content_type="application/json") from None
            outgoing = filtered(res.headers)
            outgoing["Cache-Control"] = "private, no-store"
            response = web.StreamResponse(status=res.status, headers=outgoing)
            await response.prepare(request)
            async for chunk in res.content.iter_chunked(256 * 1024):
                await response.write(chunk)
            return response

    app = web.Application(client_max_size=160 * 1024**2)
    app.router.add_route("*", "/{path:.*}", proxy)
    return app


async def periodic(library):
    while True:
        await asyncio.sleep(10)
        try:
            await asyncio.to_thread(library.checkpoint)
            await asyncio.to_thread(library.evict)
        except Exception as exc:
            print(f"Background checkpoint failed ({type(exc).__name__})", flush=True)


async def main():
    root = Path(os.environ["PJEVO_DATA"]).resolve()
    library = Library(root, Bucket())
    origin = os.environ["PJEVO_PUBLIC_ORIGIN"]
    keys = json.loads(os.environ.pop("PROCESSORS"))
    if not keys or not isinstance(keys, dict):
        raise ValueError("Missing processing credentials")
    await asyncio.to_thread(library.restore)
    private = await listen(private_api(library), "127.0.0.1", 4791)
    proc = await asyncio.create_subprocess_exec("pjevo")
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    with tempfile.NamedTemporaryFile(mode="w") as credentials:
        json.dump(keys, credentials)
        credentials.flush()
        os.environ["PJEVO_WORKER_KEYS_FILE"] = credentials.name
        async with ClientSession(auto_decompress=False, timeout=ClientTimeout(total=300),
                                 cookie_jar=DummyCookieJar()) as client:
            tasks = [asyncio.create_task(gateway.main("0.0.0.0")),
                     asyncio.create_task(proc.wait()), asyncio.create_task(stop.wait())]
            public = None
            try:
                for _ in range(300):
                    if any(task.done() for task in tasks):
                        raise RuntimeError("Service stopped during startup")
                    try:
                        _, writer = await asyncio.open_connection("127.0.0.1", 4787)
                        writer.close()
                        await writer.wait_closed()
                        if (root / ".processor" / "split").is_socket():
                            break
                    except ConnectionError:
                        pass
                    await asyncio.sleep(0.1)
                else:
                    raise RuntimeError("Orchestrator startup timed out")
                tasks.append(asyncio.create_task(periodic(library)))
                public = await listen(public_api(library, client, origin), "0.0.0.0", 8080)
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
                if not stop.is_set():
                    raise RuntimeError("Orchestrator or gateway exited")
            finally:
                if public:
                    await public.cleanup()
                if proc.returncode is None:
                    proc.terminate()
                    await proc.wait()
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                await private.cleanup()
                await asyncio.to_thread(library.checkpoint)


if __name__ == "__main__":
    asyncio.run(main())
