"""Manual smoke test. From Pjevo, build server/target/debug/pjevo and run
python tools/pipeline_test.py. PJEVO_TEST_SERVER selects an isolated binary.
All recordings, API traffic and tools are local.
"""

import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import wave

ROOT = Path(__file__).resolve().parents[1]
SERVER = Path(os.getenv("PJEVO_TEST_SERVER", ROOT / "server/target/debug/pjevo")).resolve()


def gates(root):
    """Files coordinate the provider, subprocess fixtures and test runner."""

    def event(kind, n):
        with (root / kind).open("a") as log:
            log.write(f"{n}\n")

    def wait(gate):
        deadline = time.monotonic() + 30
        while not (root / gate).exists():
            if time.monotonic() > deadline:
                raise TimeoutError(gate)
            time.sleep(0.02)

    def limited(kind, n):
        # A one-shot throttle and an independent clock for every attempt.
        event(f"{kind}-{n}-ms", time.time_ns() // 1_000_000)
        try:
            (root / f"limit-{kind}-{n}").unlink()
        except FileNotFoundError:
            return False
        return True

    return event, wait, limited


class Provider(BaseHTTPRequestHandler):
    """Private v1 provider. Its only output to Pjevo is the HTTP response."""

    def log_message(self, *args):
        pass

    def reply(self, body):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        if self.path != "/v1/manifest":
            return self.send_error(404)
        return self.reply({"id":"fixture","name":"Fixture","protocolVersion":1,
                           "capabilities":["search","resolve","suggestions","audio","artwork","lyrics","alternates"],
                           "surfaces":["music","video"],"domains":["catalog.example"],"transport":"private-post"})

    def do_POST(self):
        if self.headers.get("Authorization") != "Bearer " + self.server.token:
            return self.send_error(401)
        if self.headers.get_content_type() != "application/json" or any(
            name in self.headers for name in ("Cookie", "X-Pjevo-Account", "X-Pjevo-Play")
        ):
            return self.send_error(400)
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        event, wait, limited = gates(self.server.root)
        if self.path == "/v1/resolve" and "url" in body:
            body["externalId"] = body["url"].rsplit("/", 1)[-1]
            body["surface"] = "music"
        if self.path in ("/v1/search", "/v1/resolve"):
            if body.get("surface") not in ("video", "music"):
                return self.send_error(400)
            video = body.get("externalId", "pipeline000")
            event(self.path.removeprefix("/v1/"), int(video[-1]))
            return self.reply([{"externalId": video, "title": "Recording " + video[-1],
                                "artist": "Test feat. Group, Inc.", "artists": ["Test", "Group, Inc."],
                                "album": "Studio", "duration": 1}])
        n = int(body["externalId"][-1])
        if self.path == "/v1/suggestions":
            event("suggestions", n)
            return self.reply([{"externalId": "pipeline005", "title": "Related",
                                "artist": "Test", "artists": ["Test"], "album": "Radio", "duration": 1}])
        if self.path == "/v1/audio":
            return self.audio(n, body)
        if self.path == "/v1/alternates":
            event("alternate", n)
            return self.reply({"candidates": [
                {"externalId": f"pipeline00{candidate}", "catalogSource": "video",
                 "title": body["title"], "artist": body["artist"], "duration": 1,
                 "artists": [body["artist"]], "album": "Alternate edition"}
                for candidate in (0, 1, 2, 5)
            ]})
        if self.path == "/v1/artwork":
            if not (self.server.root / "cover-test").exists():
                return self.send_error(404)
            if limited("cover", n):
                self.send_response(429)
                self.send_header("Retry-After", "2")
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.end_headers()
            self.wfile.write((self.server.root / "pixel.png").read_bytes())
            return
        if self.path != "/v1/lyrics":
            return self.send_error(404)
        event("lyrics", n)
        if (self.server.root / "lyric-outage").exists():
            return self.send_error(503)
        if limited("lyrics", n):
            if n == 0:
                wait("separate")  # Ensure the foreground split is in flight.
            return self.reply({"rateLimit": {"provider": "music", "retryAfter": 3}})
        if n >= 7:
            return self.reply({"lyrics": []})
        if n == 4:
            wait("finish")
        line = {"start": 0, "end": 0.8, "text": "Test"}
        result = {"lyrics": [line], "credit": "Fixture"}
        delay = body.get("cooldowns", {}).get("music")
        if delay is not None:
            # The other catalog supplied usable timings during this window.
            assert type(delay) is int and delay > 0
            event("catalog-fallback", n)
            result["rateLimit"] = {"provider": "music", "known": True}
        self.reply(result)

    def audio(self, n, body):
        root = self.server.root
        event, wait, limited = gates(root)

        def line(message):
            self.wfile.write(json.dumps(message).encode("ascii") + b"\n")
            self.wfile.flush()

        if body.get("surface") not in ("video", "music") or type(body.get("alternate")) is not bool:
            return self.send_error(400)
        event("fetch", n)
        if body["alternate"]:
            event("alternate-fetch", n)
        event(body["surface"], n)
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.end_headers()
        line({"progress": 46.5})
        if limited("fetch", n):
            return line({"error": "rate_limited", "retryAfter": 3})
        if (root / f"blocked-{n}").exists():
            return line({"error": "unavailable"})
        if n == 3:
            return line({"error": "failed", "detail": "Private provider diagnostic"})
        if n != 5:
            wait(f"allow-{n}")
        # Encode the fixture number in the last sample. The provider has no
        # access to the song directory or the decoder's working directory.
        audio = (root / "clip.wav").read_bytes()[:-1] + bytes([n])
        meta = {"ext": "wav", "title": f"Recording {n}", "artist": "Test", "vcodec": "none"}
        video = "pipeline009" if (root / "wrong-id").exists() else body["externalId"]
        line({"size": len(audio), "meta": meta, "externalId": video})
        self.wfile.write(audio[:-1] if (root / "truncated").exists() else audio)


def mock(program, *args):
    assert "PJEVO_PROVIDER_TOKEN" not in os.environ
    root = Path(os.environ["PJEVO_DATA"]).parent
    event, wait, limited = gates(root)
    if program == "ffprobe":
        n = Path("source").read_bytes()[-1]
        Path("number").write_text(str(n))
        event("decode", n)
        if n == 1:
            wait("decode-next")
        os.execv(os.environ["PROBE"], [program, *args])
    elif program == "python" and args[0] == "tools/transcribe.py":
        n = int((Path(args[1]).parent.parent / "number").read_text())
        event("draft", n)
        if n == 7:
            wait("release-draft")
        if n == 9:
            sys.exit("Synthetic transcription failure")
        line = {"start": 0, "end": 0.8, "text": "Test"}
        print(json.dumps({"lyrics": [line], "model": "Whisper test"}))
    elif program == "python" and args[0] == "tools/repair.py":
        data = json.load(sys.stdin)
        n = int(data["song"]["externalId"][-1])
        assert data["allowLookup"] is False
        if data.get("catalogSheet", {}).get("lyrics"):
            event("repair-sheet", n)
        assert os.environ["PJEVO_REPAIR_PROGRESS"] == "1"
        print("pjevo-repair lyrics 50 transcribe", file=sys.stderr, flush=True)
        print("pjevo-repair lyrics 90 private-text", file=sys.stderr, flush=True)
        event("repair", n)
        wait("release-repair")
        if limited("repair", n):
            print(json.dumps({"rateLimit": {"provider": "astra", "retryAfter": 2}}))
            return
        print(json.dumps({"summary": "No reliable change."}))
    elif program == "ffmpeg":
        if "volume=0.70" in args:
            n = (Path.cwd().parent / "number").read_text()
            if "original.wav" in args:
                event("encode", n)
            if n == "8" or (root / f"hold-encoding-{n}").exists():
                wait("release-encoding")
        os.execv(os.environ["ENCODER"], [program, *args])
    elif program == "split":
        source, folder = map(Path, args)
        n = (folder.parent / "number").read_text()
        event("separate", n)
        event("separator-pid", os.getpid())
        print("voc 1/5", file=sys.stderr, flush=True)
        wait(f"finish-{n}" if (root / "single-step").exists() else "finish")
        for stem in ("lead", "backing", "instrumental"):
            shutil.copyfile(source, folder / f"{stem}.wav")
    else:
        sys.exit("Unexpected command: " + program)


class PipelineFixture(unittest.TestCase):
    def create_provider(self, token):
        provider = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
        provider.root = self.root
        provider.token = token
        return provider

    def setUp(self):
        if not (SERVER.is_file() and all(shutil.which(p) for p in ("curl", "ffmpeg", "ffprobe"))):
            self.skipTest("Requires a server build, curl, ffmpeg and ffprobe")
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = root = Path(temp.name)
        if shutil.disk_usage(root).free < 3 * 1024**3:
            self.skipTest("Early decoding requires 3 GiB free")
        with wave.open(str(root / "clip.wav"), "wb") as clip:
            clip.setparams((1, 2, 8000, 0, "NONE", ""))
            clip.writeframes(bytes(16000))
        token = secrets.token_hex(32)
        provider = self.create_provider(token)
        self.addCleanup(provider.server_close)
        thread = threading.Thread(target=provider.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(provider.shutdown)
        # The real HTTP client can reach the loopback fixture directly.
        # Route any accidental external calls back to this fixture too.
        endpoint = f"http://127.0.0.1:{provider.server_port}"
        bin_dir = root / "bin"
        bin_dir.mkdir()
        for name in ("nice", "curl"):
            (bin_dir / name).symlink_to(Path(shutil.which(name)).resolve())
        for name in ("python", "split", "ffprobe", "ffmpeg"):
            file = bin_dir / name
            file.write_text(f'#!/bin/sh\nexec "$PY" -I -S "$TEST" --mock {name} "$@"\n')
            file.chmod(0o700)
        self.env = dict(PATH=str(bin_dir), PY=sys.executable, TEST=str(Path(__file__).resolve()),
                        PJEVO_PROVIDER_API=endpoint, PJEVO_PROVIDER_TOKEN=token,
                        NO_PROXY="127.0.0.1", ALL_PROXY=endpoint,
                        PROBE=str(Path(shutil.which("ffprobe")).resolve()), PORT="0",
                        ENCODER=str(Path(shutil.which("ffmpeg")).resolve()),
                        PJEVO_DATA=str(root / "library"), PJEVO_DOWNLOADS="2", PJEVO_TRANSCRIBE="1",
                        PJEVO_SPLIT=str(bin_dir / "split"), PJEVO_MUSICBRAINZ="0")
        self.headers = {"Content-Type": "application/json"}
        self.start_server()

    def start_server(self):
        server = subprocess.Popen([SERVER], cwd=self.root, env=self.env, stderr=subprocess.PIPE,
                                  start_new_session=True, text=True)
        self.server = server

        def stop():
            # Release fixtures even on assertion failure. Workers can run in
            # separate groups and authorized downloads drain during shutdown.
            if server.poll() is None:
                server.terminate()
            for gate in ("allow-0", "allow-1", "allow-2", "allow-4", "decode-next", "finish",
                         "allow-7", "allow-8", "allow-9", "release-encoding", "release-draft",
                         "release-repair"):
                (self.root / gate).touch()
            if (self.root / "single-step").exists():
                for n in range(10):
                    (self.root / f"finish-{n}").touch()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait(timeout=5)
                raise
            finally:
                server.stderr.close()

        self.addCleanup(stop)
        self.assertTrue(select.select([server.stderr], [], [], 10)[0], "Server startup timeout")
        address = server.stderr.readline().strip()
        if address.startswith("Some provider manifests"):
            address = server.stderr.readline().strip()
        self.assertIn("http://127.0.0.1:", address)
        self.port = int(address.rsplit(":", 1)[1])

    def api(self, path, body=None, expected=200):
        client = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            client.request("GET" if body is None else "POST", "/api/" + path,
                           None if body is None else json.dumps(body), self.headers)
            response = client.getresponse()
            if cookie := response.getheader("Set-Cookie"):
                self.headers["Cookie"] = cookie.partition(";")[0]
            data = json.load(response)
            self.assertEqual(response.status, expected, data)
            return data
        finally:
            client.close()

    def until(self, condition):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            rows = {int(s["externalId"][-1]): s for s in self.api("songs")}
            if condition(rows):
                return rows
            time.sleep(0.04)
        self.fail({n: (s["stage"], s.get("lyricsStage"), s.get("error")) for n, s in rows.items()})

    def request(self, n):
        return self.api("requests", {"externalId": f"pipeline00{n}",
                                     "title": f"Recording {n}", "artist": "Test",
                                     "duration": 1, "acquire": n != 6})

    def events(self, kind):
        return list(map(int, (self.root / kind).read_text().splitlines()))


@unittest.skipUnless(__name__ == "__main__", "Manual integration test")
class LinkResolution(PipelineFixture):
    def start_server(self):
        self.env["PJEVO_PROVIDERS_JSON"] = json.dumps({"providers": [{
                "id":"fixture","legacyIds":True,"tokenEnv":"PJEVO_PROVIDER_TOKEN",
                "endpoint":self.env.pop("PJEVO_PROVIDER_API")}]})
        super().start_server()

    def test_music_link_resolution_and_cached_suggestions(self):
        for gate in ("allow-2", "finish"):
            (self.root / gate).touch()
        hit, = self.api("search?q=https%3A%2F%2Fcatalog.example%2Ftracks%2Fpipeline002")
        self.assertEqual(hit["externalId"], "pipeline002")
        self.assertEqual(hit["album"], "Studio")
        self.assertEqual(hit["artists"], ["Test", "Group, Inc."])
        self.assertNotIn("catalogSource", hit)
        self.assertEqual(self.events("resolve"), [2])
        song_id = self.request(2)["id"]
        self.until(lambda r: r[2]["status"] == "ready")
        self.assertEqual(self.events("music"), [2])
        for _ in range(2):
            related, = self.api("suggestions?after=" + song_id)["items"]
            self.assertEqual(related["externalId"], "pipeline005")
            self.assertEqual(related["album"], "Radio")
            self.assertEqual(related["artists"], ["Test"])
        self.assertEqual(self.events("suggestions"), [2])


@unittest.skipUnless(__name__ == "__main__", "Manual integration test")
class Pipeline(PipelineFixture):
    def held_queue(self, *requested):
        # The foreground recording is already claimed before either user
        # announces a queue. Let all network and decode work finish early.
        for gate in ("single-step", "allow-0", "decode-next", "finish", "release-draft"):
            (self.root / gate).touch()
        self.request(0)
        self.until(lambda r: r[0]["stage"] == "Separating vocals · 20%")
        ids = {}
        for n in requested:
            (self.root / f"allow-{n}").touch()
            ids[n] = self.request(n)["id"]
        self.until(lambda r: all(r[n].get("hasDecoded") for n in requested))
        return ids

    def queue_event(self, ids, session, order, action="sync", moved=None):
        data = {"action": action, "eventId": f"event-{time.monotonic_ns()}",
                "sessionId": session, "queue": [ids[n] for n in order]}
        if moved is not None:
            data["songId"] = ids[moved]
        self.assertTrue(self.api("queue/events", data)["accepted"])
        return data

    def assert_order(self, remaining):
        # A previous tail may still be encoding when the next split starts.
        rows = self.until(lambda r: r[remaining[0]]["stage"] == "Separating vocals · 20%" and
                          all(s["status"] == "ready" for n, s in r.items() if n not in remaining))
        positions = {n: row["processingPosition"] for n, row in rows.items()
                     if row["status"] == "processing"}
        self.assertEqual(positions, {n: i for i, n in enumerate(remaining, 1)})
        self.assertEqual(self.events("separate")[-1], remaining[0])

    def test_fair_queues_take_turns_before_older_unqueued_imports(self):
        ids = self.held_queue(7, 5, 4, 2, 1)
        self.queue_event(ids, "alpha", [1, 2])
        self.queue_event(ids, "second", [4, 5])
        expected = [0, 1, 4, 2, 5, 7]
        for i, n in enumerate(expected):
            # Compare the live worker and the public projection at each turn.
            self.assert_order(expected[i:])
            (self.root / f"finish-{n}").touch()
        self.until(lambda r: all(row["status"] == "ready" for row in r.values()))
        self.assertEqual(self.events("separate"), expected)

    def test_fair_queues_share_one_recording_and_honor_moves_and_clears(self):
        ids = self.held_queue(5, 4, 2, 1)
        self.queue_event(ids, "alpha", [2, 1])
        original = self.queue_event(ids, "alpha", [1, 2], "move", moved=1)
        self.queue_event(ids, "second", [4, 5, 2])
        self.assert_order([0, 1, 4, 2, 5])
        (self.root / "finish-0").touch()
        self.assert_order([1, 4, 2, 5])
        self.queue_event(ids, "second", [5, 4, 2], "move", moved=5)
        self.assert_order([1, 5, 2, 4])
        self.queue_event(ids, "alpha", [], "clear")
        # Replayed events cannot resurrect a cleared queue. Song 2 is still
        # in the second queue, after song 4, and must only be processed once.
        self.assertFalse(self.api("queue/events", original)["accepted"])
        self.assert_order([1, 5, 4, 2])
        for n in (1, 5, 4, 2):
            (self.root / f"finish-{n}").touch()
        self.until(lambda r: all(row["status"] == "ready" for row in r.values()))
        self.assertEqual(self.events("separate"), [0, 1, 5, 4, 2])
        for kind in ("fetch", "decode", "lyrics"):
            self.assertCountEqual(self.events(kind), [0, 1, 2, 4, 5])

    def assert_retry(self, kind, n, retry, provider, delay=3):
        first, second = self.events(f"{kind}-{n}-ms")
        self.assertEqual((retry["provider"], retry["attempt"]), (provider, 1))
        self.assertGreaterEqual(retry["retryAt"], first + 1000 * delay)
        self.assertGreaterEqual(second, retry["retryAt"])

    def test_one_click_search_to_synchronized_recording(self):
        for gate in ("allow-0", "finish"):
            (self.root / gate).touch()
        token = self.env["PJEVO_PROVIDER_TOKEN"]
        self.assertNotIn(token, json.dumps(self.api("health")))
        hit, = self.api("search?q=Recording&source=video")
        self.assertEqual(self.events("search"), [0])
        self.assertEqual(hit["catalogSource"], "video")
        request = {key: hit[key] for key in
                   ("externalId", "catalogSource", "title", "artist", "artists", "album", "duration")}
        request["acquire"] = True
        song_id = self.api("requests", request)["id"]
        row = self.until(lambda r: r[0]["status"] == "ready")[0]
        self.assertTrue(row["hasStems"] and row["hasLyrics"])
        details = self.api("songs/" + song_id)
        # Neither the audio header nor the synthetic file supplies these tags.
        # Catalog hints survive processing even when MusicBrainz is disabled.
        for saved in (row, details):
            self.assertEqual(saved["artist"], "Test feat. Group, Inc.")
            self.assertEqual(saved["artists"], ["Test", "Group, Inc."])
            self.assertEqual(saved["album"], "Studio")
        self.assertEqual(details["credit"], "Fixture")
        self.assertEqual(details["lyrics"][0]["end"], 0.8)
        self.assertFalse(details["lyricsDraft"])
        self.assertEqual(self.api("requests", request)["id"], song_id)
        for kind in ("fetch", "video", "decode", "lyrics", "separate"):
            self.assertEqual(self.events(kind), [0])
        self.assertFalse((self.root / "draft").exists())

    def test_invalid_provider_audio_never_publishes(self):
        for n, fault in [(0, "wrong-id"), (2, "truncated")]:
            with self.subTest(fault=fault):
                (self.root / fault).touch()
                (self.root / f"allow-{n}").touch()
                song_id = self.request(n)["id"]
                row = self.until(lambda r: r[n]["status"] == "failed")[n]
                self.assertNotIn(self.env["PJEVO_PROVIDER_TOKEN"], row["error"])
                self.assertFalse((self.root / "library/songs" / song_id / "source").exists())
                self.assertFalse((self.root / "decode").exists())
                self.assertFalse((self.root / "alternate").exists())
                (self.root / fault).unlink()

    def test_alternate_keeps_request_id_and_links_after_restart(self):
        for gate in ("blocked-0", "blocked-1", "allow-2", "finish"):
            (self.root / gate).touch()
        original = self.request(0)
        rows = self.until(lambda r: 2 in r and r[2]["status"] == "ready")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[2]["id"], original["id"])
        self.assertEqual(rows[2]["requestedExternalId"], original["externalId"])
        self.assertEqual(rows[2]["catalogSource"], "video")
        self.assertEqual(rows[2]["title"], original["title"])
        self.assertEqual(rows[2]["album"], "Alternate edition")
        self.assertEqual(rows[2]["artists"], ["Test"])
        self.assertEqual(self.events("alternate"), [0])
        self.assertEqual(self.events("alternate-fetch"), [1, 2])
        self.assertEqual(self.events("lyrics"), [2])
        self.server.terminate()
        self.assertEqual(self.server.wait(timeout=10), 0)
        self.start_server()
        for n in (0, 2):
            self.assertEqual(self.request(n)["id"], original["id"])
        self.assertEqual(len(self.api("songs")), 1)
        self.assertEqual(self.events("fetch"), [0, 1, 2])

    def test_unavailable_alternates_stop_without_changing_original(self):
        for gate in ("blocked-0", "blocked-1", "blocked-2"):
            (self.root / gate).touch()
        self.request(0)
        row = self.until(lambda r: r[0]["status"] == "failed")[0]
        self.assertNotIn("requestedExternalId", row)
        self.assertTrue(row["error"])
        self.assertNotIn("retry", row)
        self.assertEqual(self.events("alternate"), [0])
        self.assertEqual(self.events("fetch"), [0, 1, 2])

    def test_alternate_skips_existing_and_saved_only_requests(self):
        for gate in ("blocked-0", "allow-2", "finish"):
            (self.root / gate).touch()
        saved = self.api("requests", {"externalId": "pipeline001",
                                      "title": "Saved", "artist": "Test", "acquire": False})
        original = self.request(0)
        rows = self.until(lambda r: 2 in r and r[2]["status"] == "ready")
        self.assertEqual(rows[1]["id"], saved["id"])
        self.assertEqual(rows[1]["status"], "requested")
        self.assertEqual(rows[2]["id"], original["id"])
        self.assertEqual(self.events("fetch"), [0, 2])

    def test_download_429_restart_then_one_probe(self):
        for gate in ("limit-fetch-0", "allow-2", "finish"):
            (self.root / gate).touch()
        song_id = self.request(0)["id"]
        row = self.until(lambda r: r[0].get("retry"))[0]
        retry = row["retry"]
        self.assertEqual(row["status"], "processing")
        self.assertFalse(row["hasSource"])
        self.request(2)
        self.until(lambda r: r[2].get("retry") == retry)
        self.server.terminate()
        self.assertEqual(self.server.wait(timeout=10), 0)
        self.start_server()
        self.until(lambda r: r[0].get("retry") == r[2].get("retry") == retry)
        self.assertEqual(self.events("fetch"), [0])
        # A blocked probe must not allow the second transfer to race ahead.
        self.until(lambda r: r[0].get("downloadProgress") == 47)
        self.assert_retry("fetch", 0, retry, "video")
        self.assertEqual(self.events("fetch"), [0, 0])
        (self.root / "allow-0").touch()
        rows = self.until(lambda r: r[0]["status"] == r[2]["status"] == "ready")
        self.assertEqual(rows[0]["id"], song_id)
        self.assertNotIn("retry", rows[0])
        self.assertEqual(self.events("fetch"), [0, 0, 2])
        for kind in ("decode", "separate"):
            self.assertCountEqual(self.events(kind), [0, 2])

    def test_foreground_lyrics_429_yields_to_an_alternate_catalog(self):
        for gate in ("limit-lyrics-0", "allow-0", "allow-2"):
            (self.root / gate).touch()
        self.request(0)
        row = self.until(lambda r: r[0].get("retry"))[0]
        self.assertTrue(row["hasSource"] and row["hasDecoded"])
        (self.root / "finish").touch()
        self.request(2)
        self.until(lambda r: r[2]["status"] == "ready" and r[0].get("retry"))
        self.assertEqual(self.events("catalog-fallback"), [2])
        rows = self.until(lambda r: r[0]["status"] == "ready")
        self.assert_retry("lyrics", 0, row["retry"], "music")
        self.assertEqual(self.events("lyrics"), [0, 2, 0])
        for kind in ("fetch", "decode"):
            self.assertEqual(self.events(kind), [0, 2])
        self.assertTrue(all(r["hasLyrics"] and "retry" not in r for r in rows.values()))
        self.assertFalse((self.root / "draft").exists())

    def test_prefetched_lyrics_429_resumes_without_download_or_decode(self):
        for gate in ("allow-0", "allow-2", "limit-lyrics-2"):
            (self.root / gate).touch()
        self.request(0)
        self.until(lambda r: r[0]["hasLyrics"] and (self.root / "separate").exists())
        self.request(2)
        row = self.until(lambda r: r[2].get("retry"))[2]
        self.assertTrue(row["hasSource"] and row["hasDecoded"])
        self.assertEqual(self.events("separate"), [0])
        (self.root / "finish").touch()
        self.until(lambda r: r[0]["status"] == "ready" and r[2].get("retry"))
        row2 = self.until(lambda r: r[2]["status"] == "ready")[2]
        self.assert_retry("lyrics", 2, row["retry"], "music")
        self.assertTrue(row2["hasLyrics"])
        self.assertNotIn("retry", row2)
        self.assertEqual(self.events("lyrics"), [0, 2, 2])
        for kind in ("fetch", "decode", "separate"):
            self.assertEqual(self.events(kind), [0, 2])

    def test_repair_429_releases_import_and_keeps_coalesced_votes(self):
        for gate in ("allow-0", "allow-2", "finish", "limit-repair-0"):
            (self.root / gate).touch()
        url = f"songs/{self.request(0)['id']}/feedback"
        self.until(lambda r: r[0]["status"] == "ready")
        job = self.api(url, {"rating": "bad", "reasons": ["late"], "position": 0.1})["job"]
        self.until(lambda _: (self.root / "repair").exists())
        self.request(2)
        self.until(lambda r: r[2]["stage"] == "Waiting for repairs" and r[2]["hasDecoded"])
        self.api(url, {"rating": "bad", "reasons": ["wrong_words"], "position": 0.2})
        (self.root / "release-repair").touch()
        self.until(lambda r: r[2]["status"] == "ready" and self.api(url)["job"].get("retry"))
        waiting = self.api("repairs")[0]
        self.assertEqual((waiting["id"], waiting["status"]), (job["id"], "queued"))
        self.assertEqual(self.events("repair"), [0])
        self.until(lambda _: self.api(url)["job"]["status"] == "unchanged")
        self.assert_retry("repair", 0, waiting["retry"], "astra", 2)
        final = self.api(url)
        self.assertEqual(final["bad"], 2)
        self.assertEqual(final["job"]["id"], job["id"])
        self.assertCountEqual(final["job"]["reasons"], ["late", "wrong_words"])
        self.assertNotIn("retry", final["job"])
        self.assertEqual(self.events("repair"), [0, 0])

    def test_lyric_outage_preserves_audio_and_repair_prefetches_a_new_sheet(self):
        for gate in ("allow-0", "finish", "lyric-outage", "release-repair"):
            (self.root / gate).touch()
        song = self.request(0)["id"]
        self.until(lambda r: r[0]["status"] == "ready")
        self.assertTrue(self.api("songs/" + song)["lyricsDraft"])
        self.assertEqual(self.events("draft"), [0])
        (self.root / "lyric-outage").unlink()
        url = f"songs/{song}/feedback"
        self.api(url, {"rating": "bad", "reasons": ["wrong_words"], "position": 0.1})
        self.until(lambda _: self.api(url)["job"]["status"] == "unchanged")
        self.assertEqual(self.events("repair-sheet"), [0])
        self.assertEqual(self.events("fetch"), [0])
        self.assertEqual(self.events("lyrics"), [0, 0])

    def test_artwork_reuses_thumbnails_and_rejects_long_search_before_provider(self):
        (self.root / "cover-test").touch()
        data = b"\xff\xd8\xffimage"
        (self.root / "pixel.png").write_bytes(data)
        hit, = self.api("search?q=Test")
        self.assertEqual(hit["cover"], "/api/artwork/pipeline000")
        for _ in range(2):
            client = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
            try:
                client.request("GET", hit["cover"])
                response = client.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.read(), data)
            finally:
                client.close()
        self.assertEqual(len(self.events("cover-0-ms")), 1)
        self.api("search?q=" + "a" * 151, expected=400)
        self.assertEqual(self.events("search"), [0])

    def test_artwork_429_retries_in_background_after_playback_is_ready(self):
        import base64

        for gate in ("allow-0", "limit-cover-0", "cover-test", "finish"):
            (self.root / gate).touch()
        (self.root / "pixel.png").write_bytes(base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        ))
        song_id = self.request(0)["id"]
        row = self.until(lambda r: r[0]["status"] == "ready")[0]
        self.assertIn(row["cover"], (None, "/api/artwork/pipeline000"))
        self.assertNotIn("retry", row)
        self.until(lambda r: r[0]["cover"] == f"/media/{song_id}/cover.jpg")
        first, second = self.events("cover-0-ms")
        self.assertGreaterEqual(second - first, 2000)
        for kind in ("fetch", "decode", "separate", "lyrics"):
            self.assertEqual(self.events(kind), [0])

    def test_mix_finishes_while_draft_pending_and_survives_restart(self):
        for gate in ("allow-7", "finish"):
            (self.root / gate).touch()
        song_id = self.request(7)["id"]
        row = self.until(lambda r: r[7].get("mixStage") == "done" and
                         (self.root / "draft").exists())[7]
        self.assertEqual(row["lyricsStage"], "transcribing")
        self.assertEqual(row["status"], "processing")
        self.assertFalse(row["hasStems"])
        folder = self.root / "library" / "songs" / song_id
        self.assertEqual(len(list(folder.glob("*.flac"))), 4)
        self.server.terminate()
        self.assertEqual(self.server.wait(timeout=10), 0)
        self.start_server()
        self.until(lambda r: r[7].get("mixStage") == "done" and len(self.events("draft")) == 2)
        (self.root / "release-draft").touch()
        row = self.until(lambda r: r[7]["status"] == "ready")[7]
        self.assertTrue(row["hasStems"] and row["hasLyrics"])
        self.assertTrue(self.api("songs/" + song_id)["lyricsDraft"])
        for kind in ("fetch", "decode", "separate"):
            self.assertEqual(self.events(kind), [7])

    def test_split_overlaps_prior_encoding_without_skipping_users_or_publishing_early(self):
        ids = self.held_queue(1, 2, 4)
        self.queue_event(ids, "alpha", [1, 2])
        self.queue_event(ids, "second", [4])
        (self.root / "hold-encoding-1").touch()
        (self.root / "finish-0").touch()
        self.assert_order([1, 4, 2])
        (self.root / "finish-1").touch()
        rows = self.until(lambda r: r[1]["stage"] == "Saving stems" and
                          r[4]["stage"] == "Separating vocals · 20%")
        self.assertEqual([rows[n]["processingPosition"] for n in (1, 4, 2)], [1, 2, 3])
        self.assertGreater(rows[1]["progress"], rows[4]["progress"])
        for n in (1, 4):
            self.assertFalse(rows[n]["canPrioritize"])
            self.api(f"songs/{ids[n]}/prioritize", {}, 400)
        (self.root / "finish-4").touch()
        marker = self.root / "library" / "songs" / ids[4] / "_work" / "split.json"
        self.until(lambda r: marker.exists() and json.loads(marker.read_text()).get("stems"))
        self.assertEqual(self.events("separate"), [0, 1, 4])
        self.assertEqual(self.events("encode"), [0, 1])
        (self.root / "release-encoding").touch()
        (self.root / "finish-2").touch()
        self.until(lambda r: all(s["status"] == "ready" for s in r.values()))
        for kind in ("separate", "encode"):
            self.assertEqual(self.events(kind), [0, 1, 4, 2])
        for kind in ("fetch", "decode", "lyrics"):
            self.assertCountEqual(self.events(kind), [0, 1, 4, 2])

    def test_restart_during_overlap_recovers_both_recordings_without_repeat_downloads(self):
        ids = self.held_queue(1)
        (self.root / "hold-encoding-0").touch()
        (self.root / "finish-0").touch()
        before = self.until(lambda r: r[0]["stage"] == "Saving stems" and
                            r[1]["stage"] == "Separating vocals · 20%")
        self.server.terminate()
        self.assertEqual(self.server.wait(timeout=10), 0)
        (self.root / "release-encoding").touch()
        (self.root / "finish-1").touch()
        self.start_server()
        rows = self.until(lambda r: all(s["status"] == "ready" for s in r.values()))
        self.assertEqual([rows[n]["id"] for n in (0, 1)], [before[0]["id"], ids[1]])
        # Only the interrupted second separation has to start over.
        self.assertEqual(self.events("separate"), [0, 1, 1])
        for kind in ("fetch", "decode", "lyrics"):
            self.assertCountEqual(self.events(kind), [0, 1])

    def test_draft_finishes_before_encoding(self):
        for gate in ("allow-8", "finish"):
            (self.root / gate).touch()
        self.request(8)
        row = self.until(lambda r: r[8]["stage"] == "Saving stems" and r[8]["hasLyrics"])[8]
        self.assertFalse(row["hasStems"])
        self.assertNotIn("mixStage", row)
        (self.root / "release-encoding").touch()
        row = self.until(lambda r: r[8]["status"] == "ready")[8]
        self.assertTrue(row["hasStems"] and row["hasLyrics"])

    def test_optional_transcription_failure_preserves_mix(self):
        for gate in ("allow-9", "finish"):
            (self.root / gate).touch()
        self.request(9)
        row = self.until(lambda r: r[9]["status"] == "ready")[9]
        self.assertEqual(self.events("draft"), [9])
        self.assertTrue(row["hasStems"])
        self.assertFalse(row["hasLyrics"])

    def test_repairs_take_next_slot_without_blocking_early_work(self):
        for gate in ("allow-0", "allow-7", "allow-1", "decode-next", "finish"):
            (self.root / gate).touch()
        song_id = self.request(0)["id"]
        self.until(lambda r: r[0]["status"] == "ready")
        self.request(7)
        self.until(lambda r: r[7].get("mixStage") == "done")
        self.request(1)
        self.until(lambda r: r[1].get("hasDecoded"))
        url = f"songs/{song_id}/feedback"
        report = self.api(url, {"rating": "bad", "reasons": ["late"], "position": 0.1})
        self.assertEqual(report["job"]["status"], "queued")
        self.assertFalse((self.root / "repair").exists())
        (self.root / "release-draft").touch()
        self.until(lambda r: r[7]["status"] == "ready" and
                   r[1]["stage"] == "Waiting for repairs" and (self.root / "repair").exists())
        self.assertEqual(self.events("repair"), [0])
        for endpoint in (self.api(url)["job"], self.api("repairs")[0]):
            self.assertEqual(endpoint["status"], "processing")
            self.assertEqual(endpoint["stage"], "Transcribing vocals")
            self.assertEqual(endpoint["repairStep"], "lyrics")
            self.assertEqual(endpoint["stepProgress"], 50)
            self.assertEqual(endpoint["progress"], 50)
            self.assertNotIn("private-text", str(endpoint))
        self.request(2)
        (self.root / "allow-2").touch()
        self.until(lambda r: r[2].get("hasDecoded") and r[2]["hasLyrics"])
        self.assertEqual(self.events("separate"), [0, 7])
        (self.root / "release-repair").touch()
        self.until(lambda r: r[1]["status"] == r[2]["status"] == "ready")
        finished = self.api("repairs")[0]
        self.assertEqual(finished["status"], "unchanged")
        self.assertEqual(finished["progress"], 100)
        self.assertNotIn("repairStep", finished)
        self.assertGreaterEqual(finished["completedAt"], finished["createdAt"])
        self.assertEqual(self.events("separate"), [0, 7, 1, 2])

    def test_ctrl_c_drains_download(self):
        song_id = self.request(0)["id"]
        self.until(lambda r: r[0].get("downloadProgress") == 47)
        # A terminal sends Ctrl+C to the whole foreground process group.
        os.killpg(self.server.pid, signal.SIGINT)
        self.assertTrue(select.select([self.server.stderr], [], [], 5)[0], "No shutdown notice")
        self.assertIn("Pausing processing", self.server.stderr.readline())
        (self.root / "allow-0").touch()
        self.assertEqual(self.server.wait(timeout=10), 0)
        source = self.root / "library" / "songs" / song_id / "source"
        self.assertEqual(source.read_bytes(), (self.root / "clip.wav").read_bytes())

        (self.root / "finish").touch()
        self.start_server()
        rows = self.until(lambda r: r[0]["status"] == "ready")
        self.assertEqual(rows[0]["id"], song_id)
        self.assertEqual(self.events("fetch"), [0])

    def test_sigterm_resume(self):
        for gate in ("allow-0", "allow-1", "decode-next"):
            (self.root / gate).touch()
        ids = [self.request(n)["id"] for n in (0, 1)]
        self.until(lambda r: r[0]["stage"] == "Separating vocals · 20%" and
                   r[1].get("hasDecoded") and r[1]["processingPosition"] == 2)
        active, queued = [self.root / "library" / "songs" / song_id for song_id in ids]
        original = active / "_work" / "original.wav"
        files = [active / "source", queued / "source", original, queued / "_decoded.wav"]
        before = [file.read_bytes() for file in files]
        self.assertTrue(all(before))
        child, = self.events("separator-pid")
        os.kill(child, 0)
        # SIGTERM the parent alone. A group signal would mask orphaned workers.
        self.server.send_signal(signal.SIGTERM)
        self.assertEqual(self.server.wait(timeout=10), 0)
        deadline = time.monotonic() + 3
        while True:
            try:
                os.kill(child, 0)
            except ProcessLookupError:
                break
            if time.monotonic() > deadline:
                self.fail("Separator still running after SIGTERM")
            time.sleep(0.02)
        self.assertEqual([file.read_bytes() for file in files], before)

        self.start_server()
        self.until(lambda r: len(self.events("separate")) >= 2)
        self.assertEqual(self.events("separate"), [0, 0])
        self.assertEqual(original.read_bytes(), before[2])
        (self.root / "finish").touch()
        rows = self.until(lambda r: all(r[n]["status"] == "ready" for n in (0, 1)))
        self.assertEqual([rows[n]["id"] for n in (0, 1)], ids)
        self.assertTrue(all(r["hasStems"] and r["hasLyrics"] for r in rows.values()))
        self.assertEqual(self.events("separate"), [0, 0, 1])
        for kind in ("fetch", "decode"):
            self.assertCountEqual(self.events(kind), [0, 1])

    def test_pipeline(self):
        request, events = self.request, self.events
        songs = [request(n) for n in range(7)]
        rows = self.until(lambda r: all(r[n].get("downloadProgress") == 47 for n in (0, 1)))
        self.assertCountEqual(events("fetch"), [0, 1])
        self.assertTrue(0 < rows[0]["progress"] <= 5)
        (self.root / "allow-0").touch()
        rows = self.until(lambda r: r[0]["stage"].startswith("Separating") and
                          r[2].get("downloadProgress") == 47)
        self.assertTrue(rows[4]["canPrioritize"])
        self.assertTrue(self.api("songs/" + songs[4]["id"] + "/prioritize", {})["ok"])
        (self.root / "allow-1").touch()
        rows = self.until(lambda r: r[1]["stage"] == "Reading audio" and
                          r[4].get("downloadProgress") == 47)
        self.assertEqual([rows[n]["processingPosition"] for n in (0, 4, 1)], [1, 2, 3])
        self.assertLess(rows[4]["etaSeconds"], rows[1]["etaSeconds"])
        self.api("songs/" + songs[0]["id"] + "/prioritize", {}, 400)
        (self.root / "allow-4").touch()
        # The server reports Reading audio before the probe process starts.
        # Wait for the blocked probe as well as the independent downloads.
        rows = self.until(lambda r: r[3]["status"] == "failed" and r[5].get("hasSource")
                          and len(events("decode")) >= 2)
        self.assertTrue(rows[3]["error"])
        self.assertNotIn("Private provider diagnostic", rows[3]["error"])
        self.assertFalse(rows[4]["hasDecoded"])
        self.assertEqual(events("decode"), [0, 1])
        self.assertEqual(request(3)["status"], "failed")
        (self.root / "decode-next").touch()
        self.until(lambda r: r[4].get("lyricsStage") == "matching" and r[4]["hasDecoded"])
        (self.root / "allow-2").touch()
        expected = [0, 4, 1, 2, 5]
        rows = self.until(lambda r: all(r[n].get("hasDecoded") for n in expected))
        self.assertEqual(events("separate"), [0])
        self.assertEqual(rows[4]["lyricsStage"], "matching")
        self.assertEqual(rows[4]["progress"], 7)
        (self.root / "finish").touch()
        rows = self.until(lambda r: all(r[n]["status"] == "ready" for n in expected))
        self.assertTrue(all(rows[n]["hasStems"] and rows[n]["hasLyrics"] for n in expected))
        self.assertEqual(request(4)["id"], songs[4]["id"])
        self.assertEqual(rows[6]["status"], "requested")
        self.assertEqual(events("separate"), expected)
        self.assertCountEqual(events("fetch"), range(6))
        for kind in ("decode", "lyrics"):
            self.assertCountEqual(events(kind), expected)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--mock"]:
        mock(*sys.argv[2:])
    else:
        unittest.main()
