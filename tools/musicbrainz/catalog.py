"""Map MusicBrainz recordings and their release-specific track positions."""

import re
import unicodedata
from typing import NamedTuple


MBID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
VARIANT = re.compile(
    r"\b(live|koncert|uzivo|remix|mix|demo|edit|instrumental|karaoke|acoustic|unplugged|cover)\b"
)


def text(value):
    return value.strip() if isinstance(value, str) and len(value) <= 200 and value.isprintable() else ""


def key(value):
    folded = unicodedata.normalize("NFKD", value.casefold().replace("đ", "d"))
    return " ".join(re.findall(r"[^\W_]+", "".join(c for c in folded if not unicodedata.combining(c))))


def obj(value):
    return value if isinstance(value, dict) else {}


def rows(value):
    return value if isinstance(value, list) else []


def mbid(value):
    return value if isinstance(value, str) and MBID.fullmatch(value) else ""


def position(value):
    return value if type(value) is int and 0 < value <= 9999 else None


def credits(entity):
    """Preserve the exact join phrases and billed names. Never split a band's name."""
    parts, artists = [], []
    raw = rows(entity.get("artist-credit"))
    if len(raw) > 16:
        return "", []
    for item in raw:
        person = obj(obj(item).get("artist"))
        canonical = text(person.get("name"))
        name = text(obj(item).get("name")) or canonical
        if not name or not mbid(person.get("id")):
            return "", []  # A partial credit could be mistaken for a solo recording.
        artist = {"name": name, "id": person["id"]}
        if kind := text(person.get("type")):
            artist["type"] = kind
        aliases = [canonical] + [text(obj(a).get("name")) for a in rows(person.get("aliases"))]
        if names := list(dict.fromkeys(a for a in aliases if a and a != name))[:8]:
            artist["aliases"] = names
        artists.append(artist)
        parts.append(name)
        if len(artists) < len(raw):
            join = item.get("joinphrase")
            parts.append(join if isinstance(join, str) and join.isprintable() else ", ")
    return text("".join(parts)), artists


def recording(row):
    title = text(row.get("title"))
    artist, artists = credits(row)
    if not title or not artist or not mbid(row.get("id")):
        return None
    data = {"recordingId": row["id"], "title": title, "artist": artist, "artists": artists}
    length = row.get("length")
    if type(length) is int and 0 < length < 86_400_000:
        data["duration"] = length / 1000
    return data


def album(row):
    title = text(row.get("title"))
    if not title or not mbid(row.get("id")):
        return {}
    data = {"album": title, "releaseId": row["id"]}
    group = obj(row.get("release-group"))
    if group_id := mbid(group.get("id")):
        data["releaseGroupId"] = group_id
    if artist := credits(row)[0]:
        data["albumArtist"] = artist
    date = text(row.get("date")) or text(group.get("first-release-date"))
    if re.match(r"[1-9][0-9]{3}(?:-|$)", date):
        data["year"] = int(date[:4])
    return data


def edition(row, recording_id, fallback=None):
    """A search hit is a hint. Verify that the chosen release really contains the recording."""
    info = album(row)
    if fallback:
        secondary = rows(obj(row.get("release-group")).get("secondary-types"))
        if row.get("status", "Official") != "Official" or any(
            tag in ("Live", "Compilation", "Demo", "Remix") for tag in secondary
        ):
            return None
    tracks, selected = {}, []
    complete = bool(rows(row.get("media")))
    for medium in rows(row.get("media")):
        disc = position(obj(medium).get("position"))
        items = rows(obj(medium).get("tracks"))
        if not disc or not items or len(items) != medium.get("track-count", len(items)):
            complete = False
        for item in items:
            track = position(obj(item).get("position"))
            rec = obj(obj(item).get("recording"))
            rid = mbid(rec.get("id"))
            if not rid:
                complete = False
            if fallback and rid == recording_id:
                if rec.get("video") or VARIANT.search(key(text(rec.get("disambiguation")))):
                    return None
                if rec.get("title") and key(text(rec["title"])) != key(fallback["title"]):
                    return None
                length = rec.get("length")
                if type(length) is int and abs(length / 1000 - fallback["duration"]) > 2:
                    return None
                if rec.get("artist-credit") and credit_ids(credits(rec)[1]) != credit_ids(fallback["artists"]):
                    return None
            title = text(obj(item).get("title")) or text(rec.get("title"))
            if not disc or not track or not title or (disc, track) in tracks:
                complete = False
                continue
            entry = {"disc": disc, "track": track, "title": title}
            if performer := credits(item)[0] or credits(rec)[0]:
                entry["artist"] = performer
            if rid:
                entry["recordingId"] = rid
            tracks[disc, track] = entry
            if rid == recording_id:
                selected.append((rec, disc, track))
    if not selected:
        # A complete, contradictory tracklist invalidates the search hit.
        return None if complete else fallback
    rec, disc, track = selected[0]
    if not info or not (data := recording(rec)):
        return fallback
    if fallback and "duration" not in data:
        return fallback
    if len(selected) == 1:
        info.update(disc=disc, track=track)
    if complete and len(tracks) <= 200:
        info["tracks"] = [tracks[p] for p in sorted(tracks)]
    return {**data, **info}


def same_credit(data, artist):
    billed = key(" ".join(a["name"] for a in data["artists"]))
    return artist in (key(data["artist"]), billed)


def credit_ids(artists):
    return tuple(a["id"] for a in artists)


def duration_delta(data, duration):
    if not duration or not data.get("duration"):
        return float("inf")
    return abs(duration - data["duration"])


class Rank(NamedTuple):
    wrong_album: bool
    unofficial: bool
    live: bool
    compilation: bool
    kind: int
    date: str

    @property
    def safe(self):
        return not (self.wrong_album or self.unofficial or self.live or self.compilation) and self.kind < 3


def ranked_releases(raw, wanted):
    releases = []
    for row in rows(raw.get("releases")):
        info = album(obj(row))
        if not info:
            continue
        group = obj(row.get("release-group"))
        primary = text(group.get("primary-type"))
        secondary = rows(group.get("secondary-types"))
        rank = Rank(
            wrong_album=bool(wanted and key(info["album"]) != wanted),
            unofficial=row.get("status") != "Official",
            live=any(t in ("Live", "Remix", "Demo") for t in secondary),
            compilation="Compilation" in secondary,
            kind={"Album": 0, "EP": 1, "Single": 2}.get(primary, 3),
            date=text(row.get("date")) or "9999",
        )
        releases.append((rank, info))
    return sorted(releases, key=lambda pair: pair[0])


def search_rows(recordings, title, artist, wanted, duration):
    """Rank manual choices, independently keeping only safe automatic matches."""
    choices, matches = [], {}
    for raw in recordings:
        rec = recording(obj(raw))
        if not rec:
            continue
        same = title == key(rec["title"]) and (not artist or same_credit(rec, artist))
        note = raw.get("disambiguation")
        note = note.strip() if isinstance(note, str) and note.isprintable() else ""
        option = {**rec, "disambiguation": note[:160]} if note else rec
        delta = duration_delta(rec, duration)
        exact = (
            same and delta <= 2
            and not raw.get("video")
            and not VARIANT.search(key(note))
        )
        releases = ranked_releases(raw, wanted)
        # Show alternate albums for exact titles before looser hits. Group reissues.
        seen = set()
        for rank, info in releases:
            group_id = info.get("releaseGroupId", info["releaseId"])
            if group_id not in seen:
                priority = (not same, rank.wrong_album, len(seen), not exact, delta)
                choices.append((priority, {**option, **info}))
                seen.add(group_id)
        if not seen:
            choices.append(((not same, bool(wanted), 0, not exact, delta), option))
        if not exact:
            continue
        # A compilation can still reference the original studio recording.
        # Never infer the studio version from a live-only or remix-only listing.
        if releases and all(rank.live for rank, _ in releases):
            continue
        matches[rec["recordingId"]] = rec
        safe = [(rank, v) for rank, v in releases if rank.safe]
        if safe:
            # Editions of one album share a group. Distinct groups of equal rank are ambiguous.
            groups = {
                v.get("releaseGroupId", v["releaseId"])
                for rank, v in safe if rank.kind == safe[0][0].kind
            }
            if len(groups) == 1:
                matches[rec["recordingId"]] = {**rec, **safe[0][1]}

    candidates = {}
    for _, data in sorted(choices, key=lambda pair: pair[0]):
        candidates.setdefault((data["recordingId"], data.get("releaseId")), data)
        if len(candidates) == 12:
            break
    return list(candidates.values()), next(iter(matches.values())) if len(matches) == 1 else None


def quote(value):
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"') + '"'


def enrich_credits(target, source):
    """Search and release lookups can expose different artist details."""
    artists = {a["id"]: a for a in source}
    for credit in target:
        other = artists.get(credit["id"], {})
        if other.get("type"):
            credit.setdefault("type", other["type"])
        aliases = credit.get("aliases", []) + other.get("aliases", [])
        if aliases:
            credit["aliases"] = list(dict.fromkeys(a for a in aliases if a != credit["name"]))[:8]


def shared_artists(recordings, title, artist):
    """Multiple versions may establish the artist even when no version is certain."""
    versions, artists = set(), []
    for row in recordings:
        if key(text(obj(row).get("title"))) != title:
            continue
        rec = recording(row)
        if not rec:
            return None  # Incomplete credit for the same title.
        if not same_credit(rec, artist):
            continue
        if any(not text(part["artist"].get("name")) for part in row["artist-credit"]):
            return None  # Require named artist entities, not just display labels.
        if not artists:
            artists = rec["artists"]
        elif credit_ids(artists) != credit_ids(rec["artists"]):
            return None
        else:
            enrich_credits(artists, rec["artists"])
        versions.add(rec["recordingId"])
    if len(versions) >= 2:
        return {"artists": list({a["id"]: a for a in artists}.values())}
    return None


def private_label(value):
    # Local tags sometimes contain a file path, address or an export name.
    return bool(re.search(
        r"@|://|www\.|^[/~]|\\|\.(?:wav|flac|mp3|m4a|ogg|mp4|aac|webm)\b|"
        r"\b[0-9a-f]{20,}\b|^(?:track|voice memo|recording|audio) ?\d+$", value, re.I
    ))


def match(request, fetch):
    if not isinstance(request, dict) or type(request.get("search", False)) is not bool:
        raise ValueError
    rid, release = request.get("recordingId"), request.get("releaseId")
    if (rid is not None and not mbid(rid)) or (release is not None and not (rid and mbid(release))):
        raise ValueError

    def load_release(selected, recording_id, fallback=None):
        row = fetch("release/" + selected, inc="recordings artist-credits release-groups")
        if not row:
            return fallback  # A release 404 is distinct from a network or HTTP error.
        if row.get("id") != selected:
            return None
        return edition(row, recording_id, fallback)

    if rid and release:
        return {"match": load_release(release, rid)}
    if rid:
        row = fetch("recording/" + rid, inc="artist-credits")
        return {"match": recording(row) if row.get("id") == rid else None}

    search = request.get("search")
    title, artist, hint = (text(request.get(name)) for name in ("title", "artist", "album"))
    duration = request.get("duration")
    if duration is not None and (type(duration) not in (int, float) or not 0 <= duration < 86400):
        raise ValueError
    if key(artist) in ("unknown", "unknown artist", "various artists", "local artist"):
        artist = ""
    if not key(title) or key(title) in ("unknown title", "untitled"):
        return {"candidates": []} if search else {"match": None}
    if not search and (not key(artist) or not duration or (request.get("album") and not key(hint))):
        return {"match": None}

    if not search and (private_label(title) or private_label(artist)):
        return {"match": None}

    query = "recording:" + quote(title)
    if artist:
        query += " AND artist:" + quote(artist)
    result = fetch("recording", query=query, limit=20)
    truncated = type(result.get("count")) is int and result["count"] > 20
    if not search and truncated:
        # A common title can fill the page with partial matches. Narrow the
        # search to the same window we would accept locally, in milliseconds.
        ms = round(duration * 1000)
        narrow = query + f" AND dur:[{max(0, ms - 2000)} TO {ms + 2000}]"
        result = fetch("recording", query=narrow, limit=20)
    recordings = rows(result.get("recordings"))
    candidates, selected = search_rows(recordings, key(title), key(artist), key(hint), duration)
    if search:
        return {"candidates": candidates}
    if type(result.get("count")) is not int or result["count"] != len(recordings):
        return {"match": None}  # Unseen recordings might match just as well.
    if not selected and not truncated:
        selected = shared_artists(recordings, key(title), key(artist))
    if selected and selected.get("releaseId"):
        fallback = {k: selected[k] for k in ("recordingId", "title", "duration", "artist", "artists")}
        selected = load_release(selected["releaseId"], selected["recordingId"], fallback)
        if selected and (
            key(selected["title"]) != key(title)
            or not same_credit(selected, key(artist))
            or duration_delta(selected, duration) > 2
            or (hint and selected.get("album") and key(hint) != key(selected["album"]))
        ):
            selected = None
        if selected:
            enrich_credits(selected["artists"], fallback["artists"])
    # Keep a provider's alternate spelling on the same performer. Otherwise
    # merging its structured credits could add the same artist twice.
    if selected and len(selected["artists"]) == 1:
        credit = selected["artists"][0]
        if key(artist) == key(credit["name"]) and artist.casefold() != credit["name"].casefold():
            credit["aliases"] = list(dict.fromkeys([artist, *credit.get("aliases", [])]))[:8]
    return {"match": selected}
