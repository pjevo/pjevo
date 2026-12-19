"""Offline catalog, rate-limit and stdio tests with synthetic MusicBrainz rows."""

import io
import json
import os
import unittest
from unittest.mock import Mock, patch

from tools.musicbrainz.catalog import match
from tools.musicbrainz.service import MAX_REQUEST, MAX_RESPONSE, Busy, Client, serve


def uid(n):
    return f"00000000-0000-4000-8000-{n:012d}"


BAND = {"artist": {"id": uid(1), "name": "Bend, Daleki", "type": "Group"}}
GUEST = {"name": "Iva", "artist": {"id": uid(2), "name": "Ivana", "type": "Person"}}
CREDIT = [dict(BAND, joinphrase=" feat. "), GUEST]
SONG = {"id": uid(10), "title": "Čaša", "length": 203000, "artist-credit": CREDIT}
ALBUM = {
    "id": uid(20), "title": "Koraci", "artist-credit": [BAND],
    "status": "Official", "date": "2011-07-14",
    "release-group": {"id": uid(30), "primary-type": "Album"},
}
RELEASE = {
    **ALBUM, "media": [
        {"position": 2, "tracks": [{"position": 1, "recording": SONG}]},
        {"position": 1, "tracks": [
            {"position": 2, "recording": {"id": uid(11), "title": "Opet"}},
            {"position": 1, "recording": {"id": uid(12), "title": "Korak"}},
        ]},
    ]
}
REQUEST = {"title": "Casa", "artist": "Bend, Daleki, Iva", "duration": 202.75}


def hits(*recordings):
    return {"recordings": list(recordings), "count": len(recordings)}


class CatalogTest(unittest.TestCase):
    def test_automatic_lookup_skips_file_paths_and_private_labels(self):
        fetch = Mock()
        for value in ("/Users/secret.mp3", "a@example.org", "Voice memo 0001", "https://example.org"):
            self.assertIsNone(match(dict(REQUEST, title=value), fetch)["match"])
        fetch.assert_not_called()

    def test_keep_local_spelling_as_alias_without_a_second_performer(self):
        band = {"artist": {"id": uid(1), "name": "Prljavo kazalište", "type": "Group"}}
        row = {**SONG, "artist-credit": [band]}
        query = dict(REQUEST, artist="Prljavo kazaliste")
        for result in (hits(row), hits(row, dict(row, id=uid(11)))):
            matched = match(query, Mock(return_value=result))["match"]
            self.assertEqual(matched["artists"], [{**band["artist"], "aliases": [query["artist"]]}])

    def test_album_discs_and_recording_credits(self):
        credit = {**CREDIT[0], "artist": {
            **BAND["artist"], "aliases": [{"name": "BD"}, {"name": "BD"}, None]
        }}
        row = {**SONG, "artist-credit": [credit, GUEST], "releases": [ALBUM]}
        fetch = Mock(side_effect=[hits(row), RELEASE])
        result = match(REQUEST, fetch)["match"]
        self.assertEqual(fetch.call_count, 2)
        self.assertEqual(result["artist"], "Bend, Daleki feat. Iva")
        self.assertEqual(result["albumArtist"], "Bend, Daleki")
        self.assertEqual(result["artists"], [
            {"id": uid(1), "name": "Bend, Daleki", "aliases": ["BD"], "type": "Group"},
            {"id": uid(2), "name": "Iva", "aliases": ["Ivana"], "type": "Person"},
        ])
        self.assertEqual(result["year"], 2011)
        self.assertEqual(result["releaseGroupId"], uid(30))
        self.assertEqual((result["disc"], result["track"]), (2, 1))
        self.assertEqual([x["title"] for x in result["tracks"]], ["Korak", "Opet", "Čaša"])

    def test_distinct_album_groups_and_unrelated_known_album_keep_recording_only(self):
        other = {**ALBUM, "id": uid(21), "title": "Drugo", "release-group": {
            "id": uid(31), "primary-type": "Album"
        }}
        for body in (REQUEST, dict(REQUEST, album="Samo moje")):
            fetch = Mock(return_value=hits(dict(SONG, releases=[ALBUM, other])))
            result = match(body, fetch)["match"]
            self.assertEqual(result["recordingId"], uid(10))
            self.assertNotIn("album", result)
            self.assertEqual(fetch.call_count, 1)
        fetch = Mock(side_effect=[hits(dict(SONG, releases=[other, ALBUM])), RELEASE])
        self.assertEqual(match(dict(REQUEST, album="Koraci"), fetch)["match"]["album"], "Koraci")

    def test_reject_ambiguity_live_wrong_duration_and_partial_credits(self):
        live = {**ALBUM, "release-group": {"primary-type": "Album", "secondary-types": ["Live"]}}
        for result in (
            hits(dict(SONG, video=True)),
            hits(dict(SONG, releases=[live])), hits(dict(SONG, disambiguation="Uživo, 2012")),
            hits(dict(SONG, length=None)), hits(dict(SONG, length=208000)),
            hits({**SONG, "artist-credit": [*CREDIT, None]}),
            hits({**SONG, "artist-credit": [BAND]}),
            hits({**SONG, "artist-credit": [dict(BAND, artist={}), GUEST]}),
            hits({**SONG, "title": "Čaša (remix)"}), hits(None),
        ):
            with self.subTest(result=result):
                self.assertIsNone(match(REQUEST, Mock(return_value=result))["match"])

    def test_only_shared_artist_entities_survive_recording_ambiguity(self):
        guest = {**GUEST, "artist": {**GUEST["artist"], "aliases": [
            {"name": "Iva"}, {"name": "Ivana"}, *({"name": f"Alias {i}"} for i in range(10))
        ]}}
        version = {**SONG, "id": uid(11), "artist-credit": [CREDIT[0], guest], "releases": [ALBUM]}
        fetch = Mock(return_value=hits(SONG, version))
        result = match(REQUEST, fetch)["match"]
        self.assertEqual(list(result), ["artists"])
        self.assertEqual([a["id"] for a in result["artists"]], [uid(1), uid(2)])
        self.assertEqual(result["artists"][0]["type"], "Group")
        aliases = result["artists"][1]["aliases"]
        self.assertEqual(len(set(aliases)), 8)
        self.assertNotIn("Iva", aliases)
        self.assertEqual(fetch.call_count, 1)

    def test_unrelated_or_inconsistent_artist_evidence_is_not_a_match(self):
        other = dict(SONG, id=uid(11), length=190000)
        first = dict(SONG, length=188000)
        namesake = {**GUEST, "artist": {**GUEST["artist"], "id": uid(3)}}
        label = {"name": "Iva", "artist": {"id": uid(2)}}
        for result in (
            hits(first, dict(other, title="Čaša vode")),
            hits(first, {**other, "artist-credit": [CREDIT[0], namesake]}),
            hits(first, {**other, "artist-credit": [CREDIT[0], label]}),
            hits(first, {**other, "artist-credit": [BAND]}),
            hits(first, other, {**other, "artist-credit": [BAND, None]}),
            hits(first, first),
        ):
            with self.subTest(result=result):
                self.assertIsNone(match(REQUEST, Mock(return_value=result))["match"])

    def test_short_queries_do_not_contact_upstream_automatically(self):
        for field, value in (("duration", None), ("title", ""), ("artist", "Unknown artist")):
            fetch = Mock()
            self.assertIsNone(match({**REQUEST, field: value}, fetch)["match"])
            fetch.assert_not_called()

    def test_refine_large_result_sets_and_reject_remaining_ambiguity(self):
        truncated = {**hits(SONG), "count": 21}
        fetch = Mock(side_effect=[truncated, hits(SONG)])
        self.assertEqual(match(REQUEST, fetch)["match"]["recordingId"], uid(10))
        self.assertIn(" AND dur:[200750 TO 204750]", fetch.call_args.kwargs["query"])
        self.assertIsNone(match(REQUEST, Mock(return_value=truncated))["match"])

    def test_manual_search_preserves_alternatives_and_escapes_phrases(self):
        other = {**ALBUM, "id": uid(24), "title": "Drugo", "release-group": {"id": uid(33)}}
        row = dict(SONG, releases=[ALBUM, dict(ALBUM, id=uid(22)), other])
        fetch = Mock(return_value=hits(row, dict(SONG, id=uid(11))))
        result = match(dict(search=True, title='A" OR "B'), fetch)
        self.assertEqual(fetch.call_args.kwargs["query"], r'recording:"A\" OR \"B"')
        self.assertEqual([r.get("album") for r in result["candidates"]], ["Koraci", None, "Drugo"])
        self.assertNotIn("match", result)

    def test_exact_album_options_are_not_crowded_out_by_partial_titles(self):
        extra = {**ALBUM, "id": uid(24), "title": "Drugo", "release-group": {"id": uid(33)}}
        partial = [dict(SONG, id=uid(n), title="Čaša vode") for n in range(41, 58)]
        fetch = Mock(return_value=hits(*partial, dict(SONG, releases=[ALBUM, extra])))
        result = match(dict(REQUEST, search=True), fetch)["candidates"]
        self.assertEqual(len(result), 12)
        self.assertEqual([r["album"] for r in result[:2]], ["Koraci", "Drugo"])
        self.assertEqual(fetch.call_count, 1)

    def test_auto_rechecks_the_track_against_release_lookup(self):
        changed = dict(SONG, title="Čaša (Live)")
        release = dict(RELEASE, media=[{
            "position": 1, "tracks": [{"position": 1, "recording": changed}]
        }])
        fetch = Mock(side_effect=[hits(dict(SONG, releases=[ALBUM])), release])
        self.assertIsNone(match(REQUEST, fetch)["match"])

    def test_missing_release_keeps_recording_without_masking_failures(self):
        result = hits(dict(SONG, releases=[ALBUM]))
        for row in ({}, ALBUM, dict(ALBUM, media=[{"position": 1, "tracks": []}])):
            fetch = Mock(side_effect=[result, row])
            data = match(REQUEST, fetch)["match"]
            self.assertEqual(data["recordingId"], uid(10))
            self.assertNotIn("album", data)
            self.assertNotIn("releaseId", data)
        fetch = Mock(side_effect=[result, OSError("timeout")])
        with self.assertRaises(OSError):
            match(REQUEST, fetch)
        wrong_artist = {**SONG, "artist-credit": [dict(BAND, artist={**BAND["artist"], "id": uid(4)}), GUEST]}
        wrong_time = {"id": uid(10), "length": 290000}
        for row in (
            dict(RELEASE, id=uid(21)), dict(ALBUM, media=RELEASE["media"][1:]),
            dict(ALBUM, status="Bootleg"),
            dict(ALBUM, media=[{"position": 1, "tracks": [{"position": 1, "recording": wrong_artist}]}]),
            dict(ALBUM, media=[{"position": 1, "tracks": [{"position": 1, "recording": wrong_time}]}]),
        ):
            self.assertIsNone(match(REQUEST, Mock(side_effect=[result, row]))["match"])
        manual = {"recordingId": uid(10), "releaseId": uid(20)}
        self.assertIsNone(match(manual, Mock(return_value={}))["match"])

    def test_search_disambiguation_is_bounded_and_not_stored(self):
        row = dict(SONG, disambiguation="studio " + "x" * 250)
        fetch = Mock(return_value=hits(row, row))
        options = match(dict(REQUEST, search=True), fetch)["candidates"]
        self.assertEqual(len(options), 1)
        self.assertEqual(options[0]["disambiguation"], row["disambiguation"][:160])
        self.assertNotIn("disambiguation", match(REQUEST, fetch)["match"])

    def test_explicit_choice_must_belong_to_selected_edition(self):
        body = {"recordingId": uid(10), "releaseId": uid(20)}
        self.assertEqual(match(body, Mock(return_value=RELEASE))["match"]["track"], 1)
        self.assertIsNone(match(body, Mock(return_value=dict(RELEASE, id=uid(23))))["match"])
        self.assertIsNone(match(dict(body, recordingId=uid(57)), Mock(return_value=RELEASE))["match"])
        with self.assertRaises(ValueError):
            match(dict(body, recordingId="../artist"), Mock())
        standalone = match({"recordingId": uid(10)}, Mock(return_value=SONG))["match"]
        self.assertNotIn("releaseId", standalone)

    def test_no_invented_position_when_repeated_or_incomplete(self):
        body = {"recordingId": uid(10), "releaseId": uid(20)}
        track = {"recording": SONG, "position": 1}
        repeated = {"position": 1, "tracks": [track, dict(track, position=2)]}
        partial = {"position": 1, "track-count": 3, "tracks": [track]}
        result = match(body, Mock(return_value=dict(ALBUM, media=[repeated])))["match"]
        self.assertNotIn("track", result)
        result = match(body, Mock(return_value=dict(ALBUM, media=[partial])))["match"]
        self.assertNotIn("tracks", result)


@patch.dict(os.environ, {"PJEVO_OFFLINE": "0"})
class ClientTest(unittest.TestCase):
    @patch("tools.musicbrainz.service.time.sleep")
    @patch("http.client.HTTPSConnection")
    def test_stdio_search_choice_and_auto_share_one_cache(self, connection, sleep):
        response = connection.return_value.getresponse.return_value.__enter__.return_value
        response.status = 200
        response.read.side_effect = [
            json.dumps(hits(dict(SONG, releases=[ALBUM]))).encode(),
            json.dumps(RELEASE).encode(),
        ]
        requests = [
            dict(REQUEST, search=True),
            {"recordingId": uid(10), "releaseId": uid(20)},
            REQUEST,
        ]
        source = io.BytesIO(b"".join(json.dumps(r).encode() + b"\n" for r in requests))
        output = io.StringIO()
        serve(source, output)
        search, manual, auto = map(json.loads, output.getvalue().splitlines())
        self.assertEqual(search["candidates"][0]["releaseId"], uid(20))
        self.assertEqual(manual["match"]["tracks"][2]["title"], "Čaša")
        self.assertEqual(manual, auto)
        self.assertEqual(connection.call_count, 2)

    @patch("tools.musicbrainz.service.time.sleep")
    @patch("tools.musicbrainz.service.time.monotonic", return_value=100)
    @patch("http.client.HTTPSConnection")
    def test_single_process_cache_and_global_spacing(self, connection, clock, sleep):
        response = connection.return_value.getresponse.return_value.__enter__.return_value
        response.status = 200
        response.read.return_value = b'{"recordings":[],"count":0}'
        client = Client()
        for query in ("one", "one", "two"):
            client.get("recording", query=query)
        self.assertEqual(connection.call_count, 2)
        self.assertAlmostEqual(sleep.call_args.args[0], 1.05)
        connection.assert_called_with("musicbrainz.org", timeout=5)
        headers = connection.return_value.request.call_args.kwargs["headers"]
        self.assertIn("https://github.com/pjevo/pjevo", headers["User-Agent"])
        clock.return_value += 86400
        client.get("recording", query="two")
        self.assertEqual(connection.call_count, 3)

    @patch("http.client.HTTPSConnection")
    def test_fixed_host_no_redirects(self, connection):
        response = connection.return_value.getresponse.return_value.__enter__.return_value
        response.status = 302
        with self.assertRaises(OSError):
            Client().get("recording", query="test", limit=20)
        connection.assert_called_once_with("musicbrainz.org", timeout=5)
        self.assertEqual(connection.return_value.request.call_args.args,
                         ("GET", "/ws/2/recording?fmt=json&query=test&limit=20"))

    @patch("http.client.HTTPSConnection")
    def test_bad_upstream_responses_are_not_misses(self, connection):
        response = connection.return_value.getresponse.return_value.__enter__.return_value
        response.status = 200
        for data in (b'{', b'{}', b'{"error":"unavailable"}', b' ' * (MAX_RESPONSE + 1)):
            response.read.return_value = data
            with self.assertRaises(OSError):
                Client().get("recording", query="test")

    @patch("http.client.HTTPSConnection")
    def test_retry_after_applies_across_operations(self, connection):
        response = connection.return_value.getresponse.return_value.__enter__.return_value
        response.status = 503
        response.getheader.return_value = "36"
        client = Client()
        for resource in ("recording", "release/" + uid(20)):
            with self.assertRaises(Busy) as busy:
                client.get(resource)
            self.assertEqual(busy.exception.args, (36,))
        connection.assert_called_once()

    @patch("http.client.HTTPSConnection")
    @patch.dict(os.environ, {"PJEVO_OFFLINE": "1"})
    def test_offline_ndjson_recovery_and_limits(self, connection):
        source = io.BytesIO(b'!\n' + b'X' * (2 * MAX_REQUEST) + b'\n' +
                            json.dumps(REQUEST).encode() + b'\n{}\n')
        output = io.StringIO()
        serve(source, output)
        self.assertEqual([json.loads(line) for line in output.getvalue().splitlines()], [
            {"error": "invalid_request"}, {"error": "invalid_request"},
            {"error": "unavailable"}, {"match": None},
        ])
        connection.assert_not_called()


if __name__ == "__main__":
    unittest.main()
