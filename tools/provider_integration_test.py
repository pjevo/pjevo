"""Hosted registry contract with synthetic media, an empty library and a loopback service.

Independent plugins can subclass HostedProvider and replace the fixture hooks
to exercise their own HTTP implementations. Run with a debug server build or
select one using PJEVO_TEST_SERVER.
"""

import json
from pathlib import Path
import sqlite3
import unittest
from urllib.parse import urlencode

if __package__:
    from .pipeline_test import PipelineFixture
else:
    from pipeline_test import PipelineFixture


class HostedProvider(PipelineFixture):
    manifest = {"id": "fixture", "links": {"music": "https://catalog.example/tracks/{id}"}}

    def download_count(self):
        return len(self.events("fetch")) if (self.root / "fetch").exists() else 0

    def release_audio(self):
        (self.root / "allow-0").touch()

    def check_calls(self):
        for operation in ("search", "fetch", "lyrics"):
            self.assertEqual(self.events(operation), [0])

    def check_resolver(self):
        self.assertEqual(self.events("resolve"), [3])

    def start_server(self):
        self.env.update(PJEVO_PUBLIC_ORIGIN="https://pjevo.test", PJEVO_ASTRA="off")
        self.env["TEST_CATALOG_TOKEN"] = self.env.pop("PJEVO_PROVIDER_TOKEN")
        self.env["PJEVO_PROVIDERS_JSON"] = json.dumps({"providers": [{
            "id": self.manifest["id"], "namespace": "example", "priority": 1,
            "endpoint": self.env.pop("PJEVO_PROVIDER_API"), "tokenEnv": "TEST_CATALOG_TOKEN",
        }]})
        self.headers.update({"Host": "pjevo.test", "Origin": "https://pjevo.test",
                             "X-Forwarded-Proto": "https"})
        super().start_server()

    def wallet(self, available, reserved):
        balance = self.api("account/balance")
        self.assertEqual((balance["available"], balance["reserved"]), (available, reserved))

    def test_one_click_credits_and_synchronized_audio(self):
        health = self.api("health")
        self.assertTrue(health["hosted"])
        self.assertFalse(health["musicBrainz"])
        self.assertEqual(health["provider"]["mode"], "service")
        plugin, = health["provider"]["plugins"]
        self.assertEqual(plugin["id"], self.manifest["id"])
        self.assertNotIn(self.env["TEST_CATALOG_TOKEN"], json.dumps(health))
        session = self.api("account/session", {})
        self.headers["X-Pjevo-Account"] = session["id"]
        self.wallet(5, 0)
        hit, = self.api("search?q=Recording&source=video")
        self.assertEqual(hit["externalId"], "example~pipeline000")
        hints = {key: hit[key] for key in ("artists", "album") if key in hit}
        request = {"externalId": hit["externalId"], "catalogSource": hit["catalogSource"],
                   "title": hit["title"], "artist": hit["artist"], "duration": 1, "acquire": True, **hints}
        self.api("requests", request, 402)
        self.assertFalse(self.api("songs"))
        self.assertEqual(self.download_count(), 0)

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
        queued = self.api("requests", request)
        song_id = queued["id"]
        for key, value in hints.items():
            self.assertEqual(queued[key], value)
        self.until(lambda rows: rows[0].get("downloadProgress") == 47)
        self.wallet(90, 10)
        self.assertEqual(self.api("requests", request)["id"], song_id)
        self.wallet(90, 10)
        (self.root / "finish").touch()
        self.release_audio()
        self.until(lambda rows: rows[0]["status"] == "ready")
        self.assertEqual(self.api("requests", request)["id"], song_id)
        self.wallet(90, 0)
        song = self.api("songs/" + song_id)
        self.assertEqual(song["credit"], "Music catalog · Fixture")
        self.assertTrue(song["hasStems"])
        self.assertFalse(song["lyricsDraft"])
        self.assertEqual(song["lyrics"][0]["end"], 0.8)
        source = self.root / "library/songs" / song_id / "source"
        self.assertEqual(source.read_bytes(), (self.root / "clip.wav").read_bytes())
        ledger = "SELECT state,monthly FROM credit_reservations WHERE song=?"
        self.assertEqual(conn.execute(ledger, (song_id,)).fetchall(), [("spent", 10)])
        self.check_calls()
        self.assertFalse((self.root / "draft").exists())

        link = self.manifest["links"]["music"].format(id="pipeline003")
        hit, = self.api("search?" + urlencode({"q": link}))
        self.assertEqual(hit["externalId"], "example~pipeline003")
        self.check_resolver()
        related, = self.api("suggestions?after=" + song_id)["items"]
        self.assertEqual(related["externalId"], "example~pipeline005")
        request = dict(externalId=hit["externalId"], catalogSource="music", title=hit["title"],
                       artist=hit["artist"], acquire=True, duration=1)
        failed = self.api("requests", request)["id"]
        self.until(lambda rows: rows[3]["status"] == "failed")
        self.wallet(90, 0)
        self.assertEqual(conn.execute(ledger, (failed,)).fetchall(), [("released", 10)])


if __name__ == "__main__":
    unittest.main()
