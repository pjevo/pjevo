"""Private transport tests. No models or real recordings are used."""

import asyncio
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock

from websockets.asyncio.server import serve
from websockets.exceptions import InvalidStatus

from server import gateway
from workers import remote, transfer as wire


class Remote(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.folder = self.root / "songs" / "track"
        self.folder.mkdir(parents=True)
        for stem in wire.STEMS:
            (self.folder / (stem + ".flac")).write_bytes(b"fLaC" + os.urandom(wire.CHUNK))

    def test_scoped_files(self):
        output = self.folder / ".repair-123"
        output.mkdir()
        original = dict(song={"audio": {s: f"/media/track/{s}.flac" for s in wire.STEMS}},
                        folder=str(self.folder), output=str(output))
        body, files, dest = gateway.job(self.root, "repair", json.dumps(original))
        self.assertEqual(dest, output)
        self.assertNotIn(str(self.root), wire.encode(body))
        self.assertEqual(set(files), {s + ".flac" for s in wire.STEMS})
        body["folder"] = "/etc"
        body["song"]["audio"] = {"lead": "../../secrets"}
        local = json.loads(remote.local_request("repair", body, files, Path("/job"), Path("/out")))
        self.assertEqual(local["folder"], "/job")
        self.assertEqual(local["song"]["audio"]["lead"], "/media/local/lead.flac")
        with self.assertRaises(ValueError):
            wire.inputs("parts", {"task": "parts"}, {"../../lead.flac", "backing.flac"})
        with self.assertRaises(ValueError):
            wire.outputs("split", None, {"lead.wav"})
        with self.assertRaises(ValueError):
            wire.outputs("parts", None, {"../singers.json"})
        with self.assertRaises(ValueError):
            wire.inputs("speech", {"task": "repair"}, {"lead.wav"})
        with self.assertRaises(SystemExit):
            remote.address("ws://public.example")
        with self.assertRaises(SystemExit):
            remote.address("wss://name:password@public.example")
        with self.assertRaises(SystemExit):
            remote.address("ws://127.0.0.1.example")
        for task in ("transcribe", "align"):
            req = dict(task=task, input={}, lead=str(self.folder/"lead.flac"))
            if task == "align":
                req["backing"] = str(self.folder / "backing.flac")
            body, files, dest = gateway.job(self.root, "speech", json.dumps(req))
            self.assertNotIn(str(self.root), wire.encode(body))
            self.assertIsNone(dest)
            local = json.loads(remote.local_request("speech", body, files, Path("/job"), None))
            self.assertEqual(local["lead"], "/job/lead.flac")
        (self.folder / "fake.flac").symlink_to(self.folder / "lead.flac")
        req["lead"] = str(self.folder / "fake.flac")
        with self.assertRaises(ValueError):
            gateway.job(self.root, "speech", json.dumps(req))

    async def test_cancelled_input_or_bad_hash_never_publishes(self):
        ws = AsyncMock()
        ws.recv.side_effect = [b"a", "bad"]
        with self.assertRaises(ValueError):
            await wire.receive(ws, {"lead.wav": 1}, self.root)
        with self.assertRaises(ValueError):
            await wire.receive(ws, {"bad.wav": 2**40}, self.root)
        with self.assertRaises(ValueError):
            await wire.receive(ws, {"../outside": 4}, self.root)
        ws.recv.side_effect = [wire.encode({"id": "stale", "result": None, "files": {}})]
        with self.assertRaises(ValueError):
            await gateway.execute(ws, "split", ({}, {}, self.root), Mock())
        pool = gateway.Pool()
        closed = asyncio.Event()
        peer = AsyncMock()
        peer.wait_closed.side_effect = closed.wait
        peer.recv.side_effect = closed.wait
        connected = asyncio.create_task(pool.register(peer))
        await pool.ready.wait()
        task = asyncio.create_task(pool.dispatch("parts", ({}, {}, self.folder), Mock()))
        await asyncio.sleep(0)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        peer.close.assert_awaited_once()
        closed.set()
        await connected
        self.assertFalse(pool.ready.is_set())

    async def test_wss_bearer_auth_and_retry_dropped_transfer(self):
        cert, key = self.root / "test.pem", self.root / "key.pem"
        # Create a disposable loopback certificate without modifying a trust store.
        config = self.root / "openssl.conf"
        config.write_text("[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n"
                          "[ext]\nsubjectAltName=IP:127.0.0.1\n")
        subprocess.run(["openssl", "req", "-x509", "-nodes", "-days", "1",
                        "-newkey", "rsa:2048", "-subj", "/CN=localhost", "-config", str(config),
                        "-keyout", str(key), "-out", str(cert)], check=True, capture_output=True)
        server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server.load_cert_chain(cert, key)
        client = ssl.create_default_context(cafile=str(cert))
        secret = secrets.token_hex(32)
        keys = self.root / "workers.json"
        keys.write_text(json.dumps({"mac": secret}))
        pool = gateway.Pool()
        async with serve(pool.register, "127.0.0.1", 0, ssl=server,
                         process_request=gateway.authenticate(keys), **wire.OPTIONS) as listener:
            url = f"wss://127.0.0.1:{listener.sockets[0].getsockname()[1]}/processor/v1/speech"

            def connect(token, origin=None):
                return remote.DirectConnect(url, ssl=client, proxy=None, origin=origin,
                                            additional_headers={"Authorization": "Bearer mac." + token})

            for token, origin in [(secrets.token_hex(32), None), (secret, "https://browser")]:
                with self.assertRaises(InvalidStatus) as error:
                    async with connect(token, origin):
                        self.fail("Unauthenticated or browser connection accepted")
                self.assertEqual(error.exception.response.status_code, 401)

            task = ({"task": "transcribe"}, {"lead.flac": self.folder / "lead.flac"}, None)
            async with asyncio.timeout(10):
                async with connect(secret) as first:
                    running = asyncio.create_task(pool.dispatch("speech", task, Mock()))
                    abandoned = wire.decode(await first.recv())
                async with connect(secret) as next_worker:
                    fresh = wire.decode(await next_worker.recv())
                    self.assertNotEqual(abandoned["id"], fresh["id"])
                    await wire.receive(next_worker, fresh["files"], self.root)
                    self.assertEqual((self.root / "lead.flac").read_bytes(),
                                     (self.folder / "lead.flac").read_bytes())
                    await wire.send(next_worker, dict(id=fresh["id"], result={"lyrics": []}), {})
                    self.assertEqual(await running, b'pjevo-done {"lyrics":[]}\n')
