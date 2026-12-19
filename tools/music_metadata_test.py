"""Loopback HTTP integration with a pre-upgrade SQLite library and fake MusicBrainz."""
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
SERVER = Path(os.getenv("PJEVO_TEST_SERVER", ROOT / "server/target/debug/pjevo")).resolve()
MATCH = "00000000-0000-4000-8000-000000000001"
RELEASE = "00000000-0000-4000-8000-000000000002"
HELPER = '''
from pathlib import Path
import sys, time, json
for line in sys.stdin:
    with open("lookups", "a") as out:
        out.write(line)
    q = json.loads(line)
    if q["title"] == "Race":
        while not Path("resume").exists():
            time.sleep(.02)
    data = {"recordingId": MATCH, "artist":"Band", "artists":[{"name":"Band","id":MATCH,"aliases":["Alias"]}]}
    if q.get("search"):
        result = {"candidates": [dict(data, title="Selected", album="Correct", releaseId=RELEASE)]}
    elif q.get("recordingId"):
        result = {"match": dict(data, title="Selected", album="Correct", releaseId=RELEASE, track=2, disc=1,
                                tracks=[{"title":"Selected","disc":1,"track":2,"recordingId":MATCH}])}
    elif q["title"] == "Miss":
        result = {"match": None}
    elif q["title"] == "Outage":
        result = {"error": "rate_limited", "retryAfter": 5}
    else:
        result = {"match": data}
    print(json.dumps(result), flush=True)
'''


@unittest.skipUnless(SERVER.is_file(), "Build the Rust server before the metadata HTTP tests")
class Library(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / "library.sqlite3"
        helper = self.root / "tools/musicbrainz/service.py"
        helper.parent.mkdir(parents=True)
        helper.write_text(f"MATCH={MATCH!r}\nRELEASE={RELEASE!r}\n" + HELPER)
        self.server = None
        self.addCleanup(self.stop)
        with closing(sqlite3.connect(self.db)) as c, c:
            c.execute("CREATE TABLE songs(id TEXT PRIMARY KEY, video TEXT UNIQUE, body TEXT NOT NULL)")

    def add(self, name):
        song = {"id":name, "title":name, "artist":"Band", "artists":["Band","Guest"],
                "album":"Tag album", "duration":120, "status":"ready", "plays":2,
                "audio":{"original":"/media/private.flac"}, "credit":"Original",
                "lyrics":[{"start":0,"end":2,"text":"Private lyrics"}]}
        with closing(sqlite3.connect(self.db)) as c, c:
            c.execute("INSERT INTO songs(id,body) VALUES(?,?)", [name, json.dumps(song)])

    def start(self, **settings):
        self.server = subprocess.Popen([SERVER], cwd=self.root, stderr=subprocess.PIPE, text=True,
            env=dict(PORT="0", PATH=os.environ["PATH"], PJEVO_DATA=str(self.root), PJEVO_ASTRA="off",
                     PJEVO_PROCESSOR_MODE="attached", **settings))
        lines = []
        for line in self.server.stderr:
            lines.append(line)
            if "Pjevo is listening at" in line:
                self.port = int(line.rsplit(":", 1)[1])
                return
        self.fail("Server failed to start " + "".join(lines))

    def stop(self):
        if self.server:
            self.server.terminate()
            self.server.wait(timeout=10)
            self.server.stderr.close()
            self.server = None

    def request(self, path, body=None, status=200, method=None):
        client = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            client.request(method or ("POST" if body else "GET"), "/api/" + path,
                           json.dumps(body) if body else None, {"Content-Type":"application/json"})
            res = client.getresponse()
            data = res.read()
            self.assertEqual(res.status, status, data[:150])
            return json.loads(data)
        finally:
            client.close()

    def wait(self, check):
        for _ in range(120):
            if found := check():
                return found
            time.sleep(.05)
        self.fail("Timed out waiting for metadata")

    def test_existing_library_and_corrections(self):
        self.add("Outage")
        self.add("Miss")
        self.add("Partial")
        self.start()
        self.wait(lambda: self.request("songs/Outage").get("musicStatus") == "retry")
        before = self.request("songs/Partial")
        self.assertEqual(before["musicStatus"], "matched")
        self.assertEqual(before["album"], "Tag album")
        self.assertEqual(before["artists"], ["Band", "Guest"])
        self.assertEqual(before["music"]["artists"][0]["aliases"], ["Alias"])
        self.assertEqual(self.request("songs/Miss")["musicStatus"], "unmatched")
        self.assertEqual(self.request("songs/Miss")["album"], "Tag album")
        queries = (self.root / "lookups").read_text().splitlines()
        self.assertEqual(len(queries), 3)
        for q in queries:
            self.assertEqual(set(json.loads(q)), {"title","artist","album","duration"})
        self.stop()
        self.start()
        url = "songs/Partial/metadata"
        chosen = self.request(url, dict(action="search",title="Selected",artist="Band"))["candidates"][0]
        self.assertEqual(chosen["releaseId"], RELEASE)
        self.request(url, dict(action="match",revision=before["musicRevision"],
                               recordingId=MATCH,releaseId=RELEASE))
        corrected = self.request("songs/Partial")
        self.assertEqual(corrected["title"], "Selected")
        self.assertEqual(corrected["music"]["tracks"][0]["title"], "Selected")
        self.assertEqual(corrected["album"], "Correct")
        self.assertEqual(corrected["musicStatus"], "manual")
        self.assertEqual(corrected["artists"], ["Band"])
        for field in ("audio","credit","lyrics","plays","duration","id"):
            self.assertEqual(corrected[field], before[field])
        self.request(url, dict(action="reset",revision=before["musicRevision"]), 409)
        self.request("songs/Partial", {"liked": True}, method="PATCH")
        self.stop()
        self.start(PJEVO_OFFLINE="1")
        self.assertFalse(self.request("health")["musicBrainz"])
        self.request(url, dict(action="search",title="Selected"),502)
        row = next(s for s in self.request("songs") if s["id"] == "Partial")
        self.assertEqual(row["title"], "Selected")
        self.assertEqual(row["musicRevision"], corrected["musicRevision"])
        self.request(url, dict(action="save",revision=row["musicRevision"],title="Mine",artist="Band & Guest",
                               artists=["Band","Guest"],album="Edited",albumArtist="Various",disc=2,track=3,year=1981))
        saved = self.request("songs/Partial")
        self.assertEqual(saved["music"]["track"], 3)
        self.assertNotIn("releaseId",saved["music"])
        self.assertNotIn("recordingId",saved["music"])
        self.assertEqual(saved["album"],"Edited")
        self.request(url, dict(action="detach",revision=saved["musicRevision"]))
        original = self.request("songs/Partial")
        self.assertEqual(original["title"],"Partial")
        self.assertEqual(original["album"],"Tag album")
        self.assertTrue(original["liked"])
        self.request(url, dict(action="reset",revision=original["musicRevision"]))
        self.assertNotIn("musicStatus",self.request("songs/Partial"))

    def test_shared_tracklist_is_returned_once_and_retired_after_the_last_detach(self):
        self.add("First")
        self.add("Second")
        self.start()
        self.wait(lambda: self.request("songs/First").get("musicStatus") == "matched")
        for song in self.request("songs"):
            self.request(f"songs/{song['id']}/metadata", dict(
                action="match", revision=song["musicRevision"], recordingId=MATCH, releaseId=RELEASE
            ))
        songs = self.request("songs")
        self.assertEqual(sum("tracks" in s["music"] for s in songs), 1)
        for index, song in enumerate(songs):
            url = f"songs/{song['id']}"
            self.assertEqual(len(self.request(url)["music"]["tracks"]), 1)
            self.request(url + "/metadata", dict(action="detach", revision=song["musicRevision"]))
            with closing(sqlite3.connect(self.db)) as c:
                self.assertEqual(c.execute("SELECT COUNT(*) FROM music_tracklists").fetchone()[0], 1 - index)

    def test_background_result_cannot_replace_newer_correction(self):
        self.add("Race")
        self.add("Unknown")
        self.start()
        self.wait(lambda: (self.root / "lookups").exists() and "Race" in (self.root / "lookups").read_text())
        self.request("songs/Race/metadata", dict(action="save",title="My title",artist="Me",album="Original"))
        (self.root / "resume").touch()
        self.request("songs/Race/metadata", dict(action="search",title="Another"))
        self.stop()
        self.start()
        song = self.request("songs/Race")
        self.assertEqual(song["title"],"My title")
        self.assertEqual(song["musicStatus"],"manual")
        self.assertNotIn("recordingId",song["music"])

    def test_disabled_allows_manual_edits_but_never_starts_helper(self):
        self.add("Disabled")
        self.start(PJEVO_MUSICBRAINZ="0")
        self.assertFalse(self.request("health")["musicBrainz"])
        self.request("songs/Disabled/metadata",dict(action="search",title="Test"),502)
        self.request("songs/Disabled/metadata",dict(action="save",title="Test",album="Mine",artist="Band"))
        self.assertEqual(self.request("songs/Disabled")["album"],"Mine")
        self.assertFalse((self.root / "lookups").exists())


if __name__ == "__main__":
    unittest.main()
