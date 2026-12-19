"""Run python -B tools/registry_test.py against a debug build or PJEVO_TEST_SERVER.

Each test starts its own loopback listeners and temporary library. Only the
acquisition test uses the pipeline's synthetic recording and FFmpeg fixtures.
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import threading
import unittest
from urllib.parse import urlencode

if __package__:
    from .pipeline_test import PipelineFixture, SERVER
else:
    from pipeline_test import PipelineFixture, SERVER


def recording(title, raw="pipeline000"):
    return {"externalId": raw, "title": title, "artist": "Test", "duration": 1}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, body, payload):
        provider = self.server
        provider.calls.append((self.path, body))
        auth = [] if self.command == "GET" else ["Bearer " + provider.token]
        if self.headers.get_all("Authorization", []) != auth:
            provider.problems.append("Unexpected credentials on " + self.path)
        if any(k.lower() == "cookie" or k.lower().startswith("x-pjevo-") for k in self.headers):
            provider.problems.append("Forwarded browser headers")
        if isinstance(payload, int):
            return self.send_error(payload, "Private catalog diagnostic")
        binary = isinstance(payload, bytes)
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream" if binary else "application/json")
        self.end_headers()
        self.wfile.write(payload if binary else json.dumps(payload).encode())

    def do_GET(self):
        self.reply(None, self.server.manifest if self.path == "/v1/manifest" else 404)

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if data.get("protocolVersion") != 1 or self.headers.get_content_type() != "application/json":
            self.server.problems.append("Expected registry JSON on " + self.path)
        if self.path == "/v1/search" and self.server.barrier:
            try:
                self.server.barrier.wait(timeout=2)
            except threading.BrokenBarrierError:
                self.server.problems.append("Expected concurrent searches")
        self.reply(data, self.server.replies.get(self.path, 404))


class RegistryFixture(PipelineFixture):
    def plugin(self, name, priority, capabilities=("search",), *, file_token=False, **settings):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.calls, server.problems = [], []
        server.barrier = None
        server.token = secrets.token_hex(32)
        server.entry = dict(id=name, endpoint=f"http://127.0.0.1:{server.server_port}",
                            priority=priority, **settings)
        if file_token:
            path = self.root / (name + ".token")
            path.write_text(server.token + "\n")
            path.chmod(0o600)
            server.entry["tokenFile"] = str(path)
        else:
            key = "TEST_" + name.upper() + "_TOKEN"
            self.env[key] = server.token
            server.entry["tokenEnv"] = key
        server.manifest = {
            "id": name, "name": name.title(), "protocolVersion": 1, "transport": "private-post",
            "capabilities": capabilities, "surfaces": ["music", "video"],
            "domains": [f"{name}.example"], "links": {"music": f"https://{name}.example/tracks/{{id}}"},
        }
        server.replies = {"/v1/search": [recording(name)]}
        thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(self.assertEqual, server.problems, [])
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        return server

    def launch(self, *plugins, from_file=False):
        registry = json.dumps({"providers": [p.entry for p in plugins]})
        if from_file:
            path = self.root / "providers.json"
            path.write_text(registry)
            self.env["PJEVO_PROVIDERS"] = str(path)
        else:
            self.env["PJEVO_PROVIDERS_JSON"] = registry
        super().start_server()
        health = self.api("health")
        for plugin in plugins:
            for key in ("endpoint", "tokenEnv", "tokenFile"):
                if key in plugin.entry:
                    self.assertNotIn(plugin.entry[key], json.dumps(health))
            self.assertNotIn(plugin.token, json.dumps(health))
        return health["provider"]


@unittest.skipUnless(SERVER.is_file() and shutil.which("curl"), "Requires a server build and curl")
class Registry(RegistryFixture):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "curl").symlink_to(Path(shutil.which("curl")).resolve())
        self.env = dict(PATH=str(self.root), PORT="0", PJEVO_DATA=str(self.root / "library"),
                        PJEVO_ASTRA="off", PJEVO_PROCESSOR_MODE="attached")
        self.headers = {"Content-Type": "application/json", "Cookie": "test=private",
                        "X-Pjevo-Account": "test-account", "X-Pjevo-Play": "private-play"}

    def test_priority_deduplication_and_distinct_namespaces(self):
        primary = self.plugin("primary", 1, namespace="shared")
        mirror = self.plugin("mirror", 2, namespace="shared")
        primary.barrier = mirror.barrier = threading.Barrier(2)
        mirror.replies["/v1/search"].append(recording("Other", "pipeline001"))
        other = self.plugin("other", 3, file_token=True)
        original = self.plugin("original", 4, legacyIds=True)
        disabled = self.plugin("disabled", 5, enabled=False)
        disabled.entry["tokenEnv"] = "UNDEFINED"
        config = self.launch(disabled, original, other, mirror, primary, from_file=True)
        self.assertEqual(config["mode"], "service")
        self.assertEqual([p["id"] for p in config["plugins"]], ["primary", "mirror", "other", "original"])
        rows = self.api("search?q=Recording&source=video")
        self.assertEqual([(r["externalId"], r["title"]) for r in rows], [
            ("shared~pipeline000", "primary"), ("shared~pipeline001", "Other"),
            ("other~pipeline000", "other"), ("pipeline000", "original"),
        ])
        for provider in (primary, mirror, other, original):
            self.assertIn(("/v1/search", {"protocolVersion": 1, "q": "Recording", "surface": "video"}),
                          provider.calls)
        self.assertEqual(disabled.calls, [])
        ids = set()
        for row in rows:
            self.assertEqual(row["catalogSource"], "video")
            request = {"externalId": row["externalId"], "catalogSource": "video", "acquire": False}
            song = self.api("requests", request)
            self.assertEqual(song["externalId"], row["externalId"])
            self.assertEqual(self.api("requests", request)["id"], song["id"])
            ids.add(song["id"])
        self.assertEqual(len(ids), len(rows))

    def test_playlist_mappings_are_scoped_and_validated(self):
        studio = self.plugin("studio", 1, namespace="shelf")
        original = self.plugin("original", 2, legacyIds=True)
        invalid = self.plugin("invalid", 3)
        unknown = self.plugin("unknown", 4)
        for provider in (studio, original):
            provider.manifest["recordings"] = {"song-1": {"externalId": "track", "catalogSource": "video"}}
        studio.manifest["recordings"]["song-2"] = {"externalId": "track2", "catalogSource": "music"}
        invalid.manifest["recordings"] = {"song-1": {"externalId": "shelf~track"}}
        unknown.manifest["recordings"] = {"song-1": {"externalId": "track", "extra": "private"}}
        plugins = self.launch(studio, original, invalid, unknown)["plugins"]
        self.assertEqual([p["id"] for p in plugins], ["studio", "original"])
        self.assertEqual(plugins[0]["recordings"]["song-1"], {"externalId": "shelf~track", "catalogSource": "video"})
        self.assertEqual(plugins[1]["recordings"]["song-1"]["externalId"], "track")
        self.assertEqual(plugins[0]["recordings"]["song-2"], {"externalId": "shelf~track2"})

    def test_surface_and_capability_checks(self):
        songs = self.plugin("songs", 1)
        songs.manifest["surfaces"] = ["music"]
        charts = self.plugin("charts", 2, ["search", "charts"])
        lyrics = self.plugin("lyrics", 3, ["lyrics"])
        self.launch(songs, charts, lyrics)
        for path in ("search?q=Recording&source=video", "search?q=__pjevo_global_top__"):
            row, = self.api(path)
            self.assertEqual(row["externalId"], "charts~pipeline000")
        for plugin in (songs, lyrics):
            self.assertEqual(plugin.calls, [("/v1/manifest", None)])

    def test_throttled_search_does_not_block_another_plugin(self):
        limited = self.plugin("limited", 1)
        limited.replies["/v1/search"] = 429
        available = self.plugin("available", 2)
        self.launch(limited, available)
        for query in ("first", "second"):
            result, = self.api("search?q=" + query)
            self.assertEqual(result["externalId"], "available~pipeline000")
        self.assertEqual([path for path, _ in limited.calls].count("/v1/search"), 1)
        self.assertEqual([path for path, _ in available.calls].count("/v1/search"), 2)

    def test_partial_outage_and_invalid_manifests(self):
        broken = self.plugin("broken", 1)
        broken.manifest["protocolVersion"] = 2
        mismatch = self.plugin("mismatch", 2)
        mismatch.manifest["id"] = "other"
        unsafe = self.plugin("unsafe", 3)
        unsafe.manifest["links"] = {"music": "https://foreign.example/{id}"}
        unavailable = self.plugin("unavailable", 4)
        unavailable.manifest = 503
        outage = self.plugin("outage", 5)
        outage.replies["/v1/search"] = 503
        good = self.plugin("good", 6)
        good.manifest["endpoint"] = good.entry["endpoint"]
        good.manifest["namespace"] = "other"
        good.replies["/v1/search"][0].update(cover="https://foreign.example/art", token=good.token)
        good.replies["/v1/search"].append(recording("Forged", "other~pipeline000"))
        self.launch(broken, mismatch, unsafe, unavailable, outage, good)
        row, = self.api("search?q=Recording")
        self.assertEqual(row["externalId"], "good~pipeline000")
        self.assertNotIn(good.token, json.dumps(row))
        self.assertNotIn("foreign.example", json.dumps(row))
        for provider in (broken, mismatch, unsafe, unavailable):
            self.assertTrue(provider.calls)
            self.assertEqual(set(path for path, _ in provider.calls), {"/v1/manifest"})
        self.assertIn("/v1/search", [path for path, _ in outage.calls])

    def test_pasted_url_is_sent_only_to_its_declared_resolver(self):
        catalog = self.plugin("catalog", 2, ["search", "resolve"])
        catalog.replies["/v1/resolve"] = [recording("Resolved")]
        other = self.plugin("other", 1, ["search", "resolve"])
        self.launch(other, catalog)
        link = "https://catalog.example/tracks/pipeline000"
        row, = self.api("search?" + urlencode({"q": link}))
        self.assertEqual(row["externalId"], "catalog~pipeline000")
        self.assertEqual(catalog.calls[-1], ("/v1/resolve", {"protocolVersion": 1, "url": link}))
        song = self.api("requests", {"url": link, "acquire": False})
        direct = self.api("requests", {"externalId": row["externalId"], "catalogSource": "music"})
        self.assertEqual(direct["id"], song["id"])
        before = list(catalog.calls)
        for invalid in ("http://catalog.example/tracks/1", "https://catalog.example.invalid/tracks/1",
                        "https://user@catalog.example/tracks/1", "https://catalog.example:444/tracks/1"):
            self.api("search?" + urlencode({"q": invalid}), expected=400)
            self.api("requests", {"url": invalid}, 400)
        self.assertEqual(catalog.calls, before)
        self.assertEqual(other.calls, [("/v1/manifest", None)])

    def test_offline_never_contacts_registry(self):
        provider = self.plugin("catalog", 1)
        self.env["PJEVO_OFFLINE"] = "1"
        self.assertEqual(self.launch(provider)["mode"], "disabled")
        self.api("search?q=Recording", expected=503)
        self.assertEqual(self.api("songs"), [])
        self.assertEqual(provider.calls, [])

    def test_resolver_cannot_claim_an_unsupported_or_ambiguous_song(self):
        plugin = self.plugin("studio", 1, ["resolve", "audio"])
        plugin.manifest["surfaces"] = ["music"]
        self.launch(plugin)
        for rows in ([recording("One"), {"invalid": True}],
                     [dict(recording("Two"), catalogSource="video")],
                     [dict(recording("Three"), catalogSource="invalid")]):
            plugin.replies["/v1/resolve"] = rows
            self.api("requests", {"url": "https://studio.example/track/1", "acquire": True}, 400)
        self.assertEqual(self.api("songs"), [])

    def test_reject_ambiguous_or_unacquirable_recordings_before_queueing(self):
        catalog = self.plugin("catalog", 1, ["resolve", "search"])
        other = self.plugin("other", 2, ["audio"])
        self.launch(catalog, other)
        for request in (
            {"url": "https://catalog.example/tracks/1", "externalId": "other~1"},
            {"externalId": "other~1", "catalogSource": "unknown"},
            {"externalId": "other~nested~1"}, {"externalId": "other~../1"},
            {"externalId": "catalog~1"}, {"externalId": "1"},
        ):
            self.api("requests", dict(request, acquire=True), 400)
        self.assertEqual(self.api("songs"), [])
        for plugin in (catalog, other):
            self.assertEqual(plugin.calls, [("/v1/manifest", None)])

    def test_retry_cannot_charge_for_a_disabled_audio_source(self):
        catalog = self.plugin("catalog", 1, ["search"])
        unrelated = self.plugin("other", 2, ["audio"])
        self.launch(catalog, unrelated)
        song = self.api("requests", {"externalId": "catalog~sample"})
        self.api("songs/" + song["id"] + "/retry", {"acquire": True}, 400)
        self.assertEqual(self.api("songs/" + song["id"])["status"], "requested")
        self.assertEqual(unrelated.calls, [("/v1/manifest", None)])

    def test_invalid_configuration_stops_before_library_open(self):
        first = self.plugin("first", 1)
        second = self.plugin("second", 2)
        for case, entries in {
            "duplicate id": [first.entry, first.entry],
            "two legacy owners": [dict(p.entry, legacyIds=True) for p in (first, second)],
            "invalid namespace": [dict(first.entry, namespace="other~nested")],
            "missing secret": [dict(first.entry, tokenEnv="UNDEFINED")],
            "shared token": [first.entry, dict(second.entry, tokenEnv=first.entry["tokenEnv"])],
            "inline secret": [dict(first.entry, token=first.token)],
            "ambiguous credentials": [dict(first.entry, tokenFile=str(self.root / "absent"))],
            "invalid priority": [dict(first.entry, priority=0)],
        }.items():
            with self.subTest(case=case):
                env = dict(self.env, PJEVO_PROVIDERS_JSON=json.dumps({"providers": entries}))
                result = subprocess.run([SERVER], cwd=self.root, env=env, capture_output=True,
                                        text=True, timeout=5)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn(first.token, result.stderr)
                self.assertFalse((self.root / "library/library.sqlite3").exists())


class Acquisition(RegistryFixture):
    def start_server(self):
        # Keep the isolated FFmpeg and model doubles from PipelineFixture.
        self.env.pop("PJEVO_PROVIDER_API")
        self.env.pop("PJEVO_PROVIDER_TOKEN")
        self.primary = self.plugin("primary", 1, ["audio"], namespace="shared")
        self.other = self.plugin("other", 2, ["audio", "lyrics"])
        self.mirror = self.plugin("mirror", 3, ["audio", "lyrics"], namespace="shared")
        self.metadata = self.plugin("metadata", 4, ["lyrics", "metadataLyrics"])
        self.clip = (self.root / "clip.wav").read_bytes()
        frame = {"size": len(self.clip), "externalId": "pipeline000", "meta": {"ext": "wav", "vcodec": "none"}}
        line = json.dumps(frame).encode() + b"\n"
        self.primary.replies["/v1/audio"] = line + b"truncated"
        self.mirror.replies["/v1/audio"] = line + self.clip
        self.mirror.replies["/v1/lyrics"] = {
            "lyrics": [{"start": 0, "end": 0.8, "text": "Test"}], "credit": "Mirror",
        }
        self.launch(self.primary, self.other, self.mirror, self.metadata)

    def acquire(self):
        (self.root / "finish").touch()
        song = self.api("requests", {"externalId": "shared~pipeline000", "catalogSource": "music",
                                     "title": "Recording", "artist": "Test", "duration": 1, "acquire": True})
        self.until(lambda rows: rows[0]["status"] == "ready")
        return self.api("songs/" + song["id"])

    def test_fallback_stays_in_namespace_and_sends_only_raw_ids(self):
        detail = self.acquire()
        self.assertEqual(detail["externalId"], "shared~pipeline000")
        self.assertEqual(detail["credit"], "Music catalog · Mirror")
        self.assertEqual((self.root / "library/songs" / detail["id"] / "source").read_bytes(), self.clip)
        for provider in (self.primary, self.mirror):
            audio, = [body for path, body in provider.calls if path == "/v1/audio"]
            self.assertEqual(audio["externalId"], "pipeline000")
        lyrics, = [body for path, body in self.mirror.calls if path == "/v1/lyrics"]
        self.assertEqual(lyrics["externalId"], "pipeline000")
        self.assertEqual(self.other.calls, [("/v1/manifest", None)])
        self.assertEqual(self.metadata.calls, [("/v1/manifest", None)])

    def test_metadata_only_lyrics_never_receive_another_catalog_id(self):
        self.mirror.replies["/v1/lyrics"] = {"lyrics": []}
        self.metadata.replies["/v1/lyrics"] = {
            "lyrics": [{"start": 0, "end": 0.8, "text": "Test"}], "credit": "Metadata",
        }
        self.assertEqual(self.acquire()["credit"], "Music catalog · Metadata")
        lyrics, = [body for path, body in self.metadata.calls if path == "/v1/lyrics"]
        self.assertNotIn("externalId", lyrics)
        self.assertEqual((lyrics["title"], lyrics["artist"]), ("Recording", "Test"))
        self.assertEqual(self.other.calls, [("/v1/manifest", None)])

    def test_decoders_and_model_workers_do_not_inherit_registry_credentials(self):
        # Wrap only the pipeline fixture's temporary executables. Record yes/no
        # markers without printing or persisting any environment values.
        commands = [self.root / "bin" / name for name in ("ffprobe", "ffmpeg", "split")]
        for command in commands:
            command.rename(command.with_suffix(".mock"))
            command.write_text(
                '#!/bin/sh\n'
                'if [ -n "$PJEVO_PROVIDERS_JSON$TEST_PRIMARY_TOKEN$TEST_OTHER_TOKEN'
                '$TEST_MIRROR_TOKEN$TEST_METADATA_TOKEN" ]; then echo leaked > "$0.leak"; fi\n'
                'echo invoked > "$0.called"\n'
                'exec "$0.mock" "$@"\n'
            )
            command.chmod(0o700)
        self.acquire()
        for command in commands:
            self.assertTrue(command.with_suffix(".called").is_file(), command.name)
            self.assertFalse(command.with_suffix(".leak").exists(), command.name)


if __name__ == "__main__":
    unittest.main()
