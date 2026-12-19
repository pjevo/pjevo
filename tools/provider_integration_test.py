"""Optional Rust-to-Python handoff test using two independent checkouts.

With the provider's Python dependencies installed, run from Pjevo:
    PJEVO_TEST_PROVIDER=/absolute/path/to/provider python tools/provider_integration_test.py
PJEVO_TEST_SERVER selects a separate Rust build. For a provider with custom
wire fields, set PJEVO_TEST_PROFILE to a profile file using catalog.example
and short.example as its test hosts. Both listeners use loopback.
"""

from collections import Counter
import json
import os
from pathlib import Path
import sqlite3
import sys
import threading
import unittest
from unittest.mock import patch
from urllib.parse import urlencode

if __package__:
    from .pipeline_test import PipelineFixture, SERVER
else:
    from pipeline_test import PipelineFixture, SERVER


def restrict_io(event, args):
    # Independent of the upstream mocks. Install before importing the provider.
    # Only the main test thread needs to start Rust and call its loopback API.
    if event == "subprocess.Popen":
        if threading.current_thread() is threading.main_thread() and os.fsdecode(args[0]) == str(SERVER):
            return
    elif event == "socket.connect":
        if threading.current_thread() is threading.main_thread() and args[1][0] == "127.0.0.1":
            return
    elif event in ("socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyaddr"):
        if args[0] == "127.0.0.1":
            return
    elif event not in ("socket.sendto", "socket.sendmsg", "socket.getnameinfo",
                       "os.system", "os.posix_spawn", "os.spawn", "os.exec"):
        return
    raise PermissionError(f"Unexpected provider I/O ({event})")


@unittest.skipUnless(__name__ == "__main__", "Run explicitly with PJEVO_TEST_PROVIDER")
class HostedProvider(PipelineFixture):
    def create_provider(self, token):
        self.id_field = "externalId"
        self.profile = None
        if profile := os.getenv("PJEVO_TEST_PROFILE"):
            self.profile = Path(profile).resolve(strict=True)
            wire = json.loads(self.profile.read_text()).get("wire", {})
            self.id_field = wire.get("idField", "externalId")
        tools = Path(os.environ["PJEVO_TEST_PROVIDER"]).resolve(strict=True) / "tools"
        self.assertTrue((tools / "service.py").is_file())
        sys.path.insert(0, str(tools))
        import service

        self.assertEqual(Path(service.__file__).resolve(), tools / "service.py")
        self.calls = Counter()
        self.release = threading.Event()
        # Keep the actual HTTP handling, auth, input validation, stream framing
        # and recording checks. Replace only the calls to upstream services.
        for mock in (patch.object(service, "metadata", self.metadata),
                     patch.object(service, "fixed_fetch", return_value=None),
                     patch.object(service.audio, "download", self.download)):
            mock.start()
            self.addCleanup(mock.stop)
        return service.Provider(("127.0.0.1", 0), token)

    def metadata(self, action, data):
        self.calls[action] += 1
        self.assertNotIn(self.headers["Cookie"], json.dumps(data))
        self.assertNotIn(self.headers["X-Pjevo-Account"], json.dumps(data))
        if action == "lyrics":
            return {"lyrics": [{"start": 0, "end": 0.8, "text": "Test"}], "credit": "Fixture"}
        video = "pipeline005" if action == "suggestions" else data.get(self.id_field, "pipeline000")
        return [{self.id_field: video, "title": "Recording " + video[-1], "artist": "Test", "duration": 1}]

    def download(self, video, folder, emit):
        self.calls["download"] += 1
        if video == "pipeline002":
            return {"error": "failed"}
        self.assertEqual(video, "pipeline000")
        emit({"progress": 42})
        self.assertTrue(self.release.wait(10))
        (folder / "audio.wav").write_bytes((self.root / "clip.wav").read_bytes())
        (folder / "metadata.json").write_text(json.dumps({
            "id": video, "ext": "wav", "vcodec": "none", "title": "Recording 0", "artist": "Test"
        }))

    def start_server(self):
        self.env.update(PJEVO_PUBLIC_ORIGIN="https://pjevo.test", PJEVO_ASTRA="off")
        if self.profile:
            self.env["PJEVO_PROVIDER_PROFILE"] = str(self.profile)
        self.headers.update({"Host": "pjevo.test", "Origin": "https://pjevo.test",
                             "X-Forwarded-Proto": "https"})
        super().start_server()
        self.addCleanup(self.release.set)

    def wallet(self, available, reserved):
        balance = self.api("account/balance")
        self.assertEqual((balance["available"], balance["reserved"]), (available, reserved))

    def test_one_click_credits_and_synchronized_audio(self):
        health = self.api("health")
        self.assertTrue(health["hosted"])
        self.assertEqual(health["provider"]["mode"], "service")
        self.assertNotIn(self.env["PJEVO_PROVIDER_TOKEN"], json.dumps(health))
        session = self.api("account/session", {})
        self.headers["X-Pjevo-Account"] = session["id"]
        self.wallet(5, 0)
        hit, = self.api("search?q=Recording&source=video")
        request = {"url": "https://www.catalog.example/watch?v=" + hit["externalId"],
                   "title": hit["title"], "artist": hit["artist"], "duration": 1, "acquire": True}
        self.api("requests", request, 402)
        self.assertFalse(self.api("songs"))
        self.assertEqual(self.calls["download"], 0)

        # Seed membership only in this test's newly created, temporary library.
        db = self.root / "library/library.sqlite3"
        self.assertTrue(db.is_file())
        self.assertEqual(db.parent, Path(self.env["PJEVO_DATA"]))
        conn = sqlite3.connect(db)
        self.addCleanup(conn.close)
        with conn:
            changed = conn.execute("UPDATE accounts SET registered=1 WHERE id=?", (session["id"],))
            self.assertEqual(changed.rowcount, 1)
        self.wallet(100, 0)
        song_id = self.api("requests", request)["id"]
        self.until(lambda rows: rows[0].get("downloadProgress") == 42)
        self.wallet(90, 10)
        self.assertEqual(self.api("requests", request)["id"], song_id)
        self.wallet(90, 10)
        (self.root / "finish").touch()
        self.release.set()
        self.until(lambda rows: rows[0]["status"] == "ready")
        self.assertEqual(self.api("requests", request)["id"], song_id)
        self.wallet(90, 0)
        song = self.api("songs/" + song_id)
        self.assertEqual(song["credit"], "Fixture")
        self.assertTrue(song["hasStems"])
        self.assertFalse(song["lyricsDraft"])
        self.assertEqual(song["lyrics"][0]["end"], 0.8)
        source = self.root / "library/songs" / song_id / "source"
        self.assertEqual(source.read_bytes(), (self.root / "clip.wav").read_bytes())
        ledger = "SELECT state,monthly FROM credit_reservations WHERE song=?"
        self.assertEqual(conn.execute(ledger, (song_id,)).fetchall(), [("spent", 10)])
        self.assertEqual(self.calls, {"search": 1, "download": 1, "lyrics": 1})
        self.assertFalse((self.root / "draft").exists())

        link = "https://music.catalog.example/watch?v=pipeline002"
        hit, = self.api("search?" + urlencode({"q": link}))
        self.assertEqual(hit["externalId"], "pipeline002")
        related, = self.api("suggestions?after=" + song_id)["items"]
        self.assertEqual(related["externalId"], "pipeline005")
        request.update(url=link, title=hit["title"])
        failed = self.api("requests", request)["id"]
        self.until(lambda rows: rows[2]["status"] == "failed")
        self.wallet(90, 0)
        self.assertEqual(conn.execute(ledger, (failed,)).fetchall(), [("released", 10)])


if __name__ == "__main__":
    if not os.getenv("PJEVO_TEST_PROVIDER"):
        raise SystemExit("Set PJEVO_TEST_PROVIDER to the provider checkout directory")
    sys.addaudithook(restrict_io)
    unittest.main()
