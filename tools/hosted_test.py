"""Run python tools/hosted_test.py after building the Rust server.

All HTTP traffic stays on loopback. PJEVO_TEST_SERVER selects another build.
"""

from concurrent.futures import ThreadPoolExecutor
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import select
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest


ROOT = Path(__file__).resolve().parents[1]
SERVER = Path(os.getenv("PJEVO_TEST_SERVER", ROOT / "server/target/debug/pjevo")).resolve()
HOST = "pjevo.test"
ORIGIN = "https://" + HOST
MEDIA = "/media/fixture/original.flac"
COVER = "/media/fixture/cover.jpg"
PLAY = "a" * 32
HYDRATE = {"song": "fixture", "file": "original.flac"}
# 100 ms of stereo silence encoded by ffmpeg. Keep the STREAMINFO header
# resident and request a range in the missing frame, beyond the first 42 bytes.
FLAC = bytes.fromhex(
    "664c61430000002212001200000000004a580ac442f00000000000000000000000000000000000000000"
    "8400000e0600000066666d70656700000000fff87918001139eb0000000000009425"
)


class Hydrator(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls.append((self.path, data))
        if self.path == "/hydrate" and data.get("file") == "source":
            # Hold the import while checking the reservation, then simulate a
            # transient restore failure without requiring codecs or model workers.
            self.server.source_seen.set()
            self.server.release.wait(timeout=20)
            self.send_response(503)
            self.end_headers()
        elif self.path != "/hydrate" or data != HYDRATE:
            self.send_error(400)
        elif any(k in self.headers for k in ("Cookie", "X-Pjevo-Account", "X-Pjevo-Play")):
            self.send_error(400)
        elif self.server.fail:
            self.send_error(502)
        else:
            if self.server.target.read_bytes() != FLAC:
                self.server.target.write_bytes(FLAC)
            self.send_response(204)
            self.end_headers()


@unittest.skipUnless(SERVER.is_file() or "PJEVO_TEST_SERVER" in os.environ,
                     "Build the Rust server before the hosted HTTP tests")
class Hosted(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        library = self.library = root / "lib"
        song = library / "songs/fixture"
        song.mkdir(parents=True)
        (song / "song.json").write_text(json.dumps({
            "id": "fixture", "title": "Silence", "duration": 0.1,
            "audio": {"original": MEDIA}, "cover": COVER,
        }))
        (song / "original.flac").write_bytes(FLAC[:42].ljust(len(FLAC), b"\0"))
        (song / "private.flac").write_bytes(FLAC)
        (song / "cover.jpg").write_bytes(b"cover")
        # A processor route must never get a successful SPA fallback.
        (root / "web/dist").mkdir(parents=True)
        (root / "web/dist/index.html").write_text("Pjevo")

        blob = self.blob = HTTPServer(("127.0.0.1", 0), Hydrator)
        self.addCleanup(blob.server_close)
        blob.calls = []
        blob.target = song / "original.flac"
        blob.source_seen = threading.Event()
        blob.fail = False
        thread = threading.Thread(target=blob.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(blob.shutdown)
        blob.release = threading.Event()
        self.addCleanup(blob.release.set)

    def start(self, provider=None):
        root = self.library.parent
        # Isolate all paths, flags and credentials. Leave offline mode unset so
        # the hosted provider gate itself must reject requests.
        self.server = subprocess.Popen(
            [SERVER], cwd=root, stderr=subprocess.PIPE, bufsize=0,
            env={
                "PORT": "0", "PATH": str(root), "PJEVO_DATA": str(self.library),
                "PJEVO_PUBLIC_ORIGIN": ORIGIN, "PJEVO_PROCESSOR_MODE": "attached",
                "PJEVO_ASTRA": "off",
                "PJEVO_BLOB_ORIGIN": f"http://127.0.0.1:{self.blob.server_port}",
                **({"PJEVO_PROVIDER_ORIGIN": provider} if provider else {}),
            },
        )
        self.addCleanup(self.stop)
        self.headers = {"Host": HOST, "Origin": ORIGIN, "X-Forwarded-Proto": "https"}
        self.port = self.listening_port()

    def listening_port(self):
        stderr = self.server.stderr
        deadline = time.monotonic() + 10
        lines = []
        while select.select([stderr], [], [], max(0, deadline - time.monotonic()))[0]:
            line = stderr.readline()
            if not line:
                break
            lines.append(line.decode(errors="replace"))
            if b"http://127.0.0.1:" in line:
                return int(line.rsplit(b":", 1)[1])
        self.fail("Server failed to start. " + "".join(lines))

    def stop(self):
        if self.server.poll() is None:
            self.server.terminate()
        try:
            self.server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.server.kill()
            self.server.wait()
            raise
        finally:
            self.server.stderr.close()

    def http(self, path, payload=None, *, status=200, headers=None):
        fields = {**self.headers, **(headers or {})}
        body = None
        if isinstance(payload, bytes):
            body = payload
        elif payload is not None:
            fields["Content-Type"] = "application/json"
            body = json.dumps(payload)
        client = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            client.request("GET" if body is None else "POST", path, body,
                           {k: v for k, v in fields.items() if v is not None})
            response = client.getresponse()
            data = response.read()
            expected = status if isinstance(status, tuple) else (status,)
            self.assertIn(response.status, expected, (path, data[:200]))
            return response, data
        finally:
            client.close()

    def session(self):
        self.http(MEDIA, status=401)
        response, data = self.http("/api/account/session", {})
        self.headers["Cookie"] = response.getheader("Set-Cookie").split(";", 1)[0]
        self.headers["X-Pjevo-Account"] = json.loads(data)["id"]

    def test_public_origin_and_processor_boundary(self):
        self.start()
        _, health = self.http("/api/health", headers={"Origin": None})
        self.assertEqual(json.loads(health)["provider"]["mode"], "disabled")
        for headers in [
            {"Host": "other.test"}, {"X-Forwarded-Proto": "http"},
            {"X-Forwarded-Proto": None}, {"Origin": "https://other.test"},
            {"Origin": "http://" + HOST}, {"Sec-Fetch-Site": "cross-site"},
        ]:
            with self.subTest(headers=headers):
                self.http("/api/health", status=403, headers=headers)
        self.http("/api/account/session", {}, status=403, headers={"Origin": None})
        navigation = {"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate",
                      "Sec-Fetch-Dest": "document", "Origin": None}
        self.http("/sing/fixture", headers=navigation)
        self.http("/api/health", headers=navigation, status=403)
        self.http(MEDIA, headers=navigation, status=403)
        self.http("/processor/v1/split", status=404)
        self.http("/processor/v1/split", {}, status=404)
        self.assertEqual(self.blob.calls, [])

    def test_only_admins_can_look_up_or_change_shared_song_metadata(self):
        self.start()
        self.session()
        for action in ("search", "match", "save", "detach", "reset"):
            self.http("/api/songs/fixture/metadata", {"action": action, "title": "Blocked"}, status=403)
        self.assertEqual(json.loads(self.http("/api/songs/fixture")[1])["title"], "Silence")

    def test_guest_throttle_uses_the_private_proxy_address(self):
        self.start()
        self.http("/api/account/session", {}, headers={
            "X-Pjevo-Client-IP": "2001:db8::1", "X-Forwarded-For": "192.0.2.3",
        })
        self.http("/api/account/session", {}, headers={
            "X-Pjevo-Client-IP": "invalid", "X-Forwarded-For": "192.0.2.3",
        })
        db = sqlite3.connect(self.library / "library.sqlite3")
        self.addCleanup(db.close)
        self.assertCountEqual(
            db.execute("SELECT key FROM account_limits WHERE key LIKE 'guest:%'"),
            [("guest:2001:db8::1",), ("guest:127.0.0.1",)],
        )

    def test_hosted_catalog_and_acquisition_disabled(self):
        self.start()
        self.session()
        self.http("/api/search?q=fixture", status=503)
        self.http("/api/requests", {
            "externalId": "fixture0001", "acquire": False,
        }, status=503)
        self.http("/api/requests", {
            "externalId": "fixture0001",
            "title": "Unavailable", "acquire": True,
        }, status=503)
        _, songs = self.http("/api/songs")
        self.assertEqual([song["id"] for song in json.loads(songs)], ["fixture"])
        self.assertEqual(self.blob.calls, [])

    def test_remote_catalog_import(self):
        # A connection attempt would be queued on this listener, even if the
        # Rust server ignored a provider error and continued with the upload.
        provider = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(provider.close)
        origin = f"https://127.0.0.1:{provider.getsockname()[1]}"
        self.start(origin)
        config = json.loads(self.http("/api/health")[1])["provider"]
        self.assertEqual(config, {"mode": "remote", "origin": origin})
        self.session()
        self.http("/api/search?q=fixture", status=503)
        db = sqlite3.connect(self.library / "library.sqlite3", isolation_level=None)
        self.addCleanup(db.close)
        owner = self.headers["X-Pjevo-Account"]

        def balance():
            return json.loads(self.http("/api/account/balance")[1])["available"]

        def upload(take, status, barrier=None):
            body = (
                b'--pjevo\r\nContent-Disposition: form-data; name="file"; filename="take.flac"\r\n'
                b'Content-Type: audio/flac\r\n\r\n' + recordings[take] + b"\r\n"
            )
            for name, value in {
                "catalogId": "fixture0001",
                "title": take, "artist": "Test artist",
            }.items():
                body += (
                    f'--pjevo\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'
                ).encode()
            if barrier:
                barrier.wait(timeout=5)
            response, raw = self.http(
                "/api/import", body + b"--pjevo--\r\n", status=status,
                headers={"Content-Type": "multipart/form-data; boundary=pjevo"},
            )
            return response.status, json.loads(raw)

        # Distinct, valid audio payloads let the test detect a silent overwrite.
        recordings = {"First": FLAC, "Second": FLAC.replace(b"ffmpeg", b"second")}
        before = balance()
        upload("First", 402)
        self.assertEqual(balance(), before)
        self.assertEqual(db.execute("SELECT id FROM songs").fetchall(), [("fixture",)])
        self.assertEqual(db.execute("SELECT * FROM credit_reservations").fetchall(), [])
        self.assertEqual(list((self.library / "songs").iterdir()), [self.library / "songs/fixture"])

        # Activate the monthly grant on this temporary guest account only.
        db.execute("UPDATE accounts SET registered=1 WHERE id=?", (owner,))
        granted = balance()
        barrier = threading.Barrier(2)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda take: upload(take, (200, 400), barrier), recordings))
        self.assertCountEqual([status for status, _ in results], [200, 400])
        winner = next(body for status, body in results if status == 200)
        self.assertEqual(winner["status"], "processing")
        self.assertEqual(winner["externalId"], "fixture0001")
        self.assertEqual(winner["artist"], "Test artist")
        upload(winner["title"], 400)
        song_id = winner["id"]
        rows = db.execute("SELECT id,video,body FROM songs WHERE id!='fixture'").fetchall()
        self.assertEqual([(i, v) for i, v, _ in rows], [(song_id, "fixture0001")])
        self.assertEqual(json.loads(rows[0][2])["title"], winner["title"])
        source = self.library / "songs" / song_id / "source"
        self.assertEqual(source.read_bytes(), recordings[winner["title"]])
        self.assertTrue(self.blob.source_seen.wait(5), "Decoder skipped source restoration")
        self.assertIn(("/hydrate", {"song": song_id, "file": "source"}), self.blob.calls)
        self.assertEqual(balance(), granted - 10)
        self.assertEqual(
            db.execute("SELECT owner,song,kind,state FROM credit_reservations").fetchall(),
            [(owner, song_id, "request", "held")],
        )
        self.blob.release.set()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            jobs = json.loads(self.http("/api/songs")[1])
            failed = next(row for row in jobs if row["id"] == song_id)
            if failed["status"] == "failed":
                break
            time.sleep(0.02)
        self.assertEqual(failed["status"], "failed")
        self.assertTrue(failed["hasSource"])
        self.assertEqual(balance(), granted)
        self.blob.release.clear()
        self.blob.source_seen.clear()
        retry = f"/api/songs/{song_id}/retry"
        self.http(retry, {"acquire": True}, status=503)
        self.http(retry, {"acquire": False})
        self.assertTrue(self.blob.source_seen.wait(5))
        self.assertEqual(source.read_bytes(), recordings[winner["title"]])
        self.assertEqual(balance(), granted - 10)
        self.assertFalse(select.select([provider], [], [], 0)[0])

    def test_authorize_before_hydration_and_serve_restored_range(self):
        self.start()
        self.session()
        self.http(MEDIA, status=403)
        _, cover = self.http(COVER)
        self.assertEqual(cover, b"cover")
        self.http("/api/playback", {"action": "start", "song": "fixture", "id": PLAY})
        self.headers["X-Pjevo-Play"] = PLAY
        self.http("/media/fixture/private.flac", status=404)
        self.assertEqual(self.blob.calls, [])

        response, data = self.http(MEDIA, status=206, headers={"Range": "bytes=60-67"})
        self.assertEqual(response.getheader("Content-Range"), f"bytes 60-67/{len(FLAC)}")
        self.assertEqual(response.getheader("Cache-Control"), "private, no-cache, must-revalidate")
        self.assertEqual(data, FLAC[60:68])
        self.assertEqual(self.blob.calls, [("/hydrate", HYDRATE)])
        etag = response.getheader("ETag")
        self.assertTrue(etag)
        validate = {"Range": "bytes=60-67", "If-None-Match": etag}
        self.http(MEDIA, status=403, headers={**validate, "X-Pjevo-Play": "b" * 32})
        self.assertEqual(len(self.blob.calls), 1)
        checked, data = self.http(MEDIA, status=304, headers=validate)
        self.assertEqual(checked.getheader("ETag"), etag)
        self.assertEqual(data, b"")
        # A local repair can replace a stem without changing its size or URL.
        stamp = self.blob.target.stat().st_mtime_ns + 1_000_000_000
        os.utime(self.blob.target, ns=(stamp, stamp))
        changed, data = self.http(MEDIA, status=206, headers=validate)
        self.assertNotEqual(changed.getheader("ETag"), etag)
        self.assertEqual(data, FLAC[60:68])

        # Fail closed even if an earlier read left a file on disk.
        self.blob.fail = True
        self.http(MEDIA, status=503, headers=validate)
        self.assertEqual(self.blob.calls, [("/hydrate", HYDRATE)] * 4)


if __name__ == "__main__":
    unittest.main()
