"""Use verified plain lyrics as vocabulary and as ordered spelling evidence."""

import json
import os
import re
import unicodedata
from difflib import SequenceMatcher
from pathlib import Path


def key(word):
    return "".join(
        c for c in unicodedata.normalize("NFKD", word.casefold()) if c.isalnum()
    )


def hints(text):
    if not text:
        return {}
    # Leave space for the decoder's prompt. Avoid feeding complete repeated choruses.
    vocab = dict.fromkeys(re.findall(r"[^\W\d_]{3,30}", text[:32000], re.UNICODE))
    return {"hotwords": " ".join(list(vocab)[:48])[:320]} if vocab else {}


def restore_spelling(lines, text):
    """Retain word times. Only use catalog spelling inside matching sequences."""
    if not text:
        return
    tokens = [w for row in lines for w in row.get("words", ())]
    reference = text.split()
    if not 3 <= len(tokens) <= 4000 or not 3 <= len(reference) <= 4000:
        return
    a = [key(w["text"]) for w in tokens]
    b = [key(w) for w in reference]
    matches = SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks()
    if sum(n for _, _, n in matches if n >= 3) < 0.25 * len(a):
        return
    for i, j, count in matches:
        if count < 3:
            continue
        for offset in range(count):
            if a[i + offset]:
                tokens[i + offset]["text"] = reference[j + offset]
    for row in lines:
        if row.get("words"):
            row["text"] = " ".join(w["text"] for w in row["words"])


def saved_sheet(body):
    song = body["song"]
    if (
        not song.get("externalId")
        or song.get("lyricsEdited")
        or (song.get("lyrics") and not song.get("lyricsDraft"))
    ):
        return None
    path = Path(body["folder"]) / "catalog-timing.json"
    try:
        if path.is_symlink() or path.stat().st_size > 2_000_000:
            return None
        stored = json.loads(path.read_text())
        if stored["recording"] != {
            k: song[k] for k in ("id", "externalId", "title", "artist", "duration")
        }:
            return None
        sheet = stored["sheet"]
        if not sheet["lyrics"] or not sheet["credit"].startswith(
            ("Music catalog · ", "Line timing · LRCLIB", "Word timing · LRCLIB")
        ):
            return None
        return sheet
    except (OSError, KeyError, TypeError, ValueError):
        return None


def remember_sheet(body, sheet):
    song = body["song"]
    recording = {k: song[k] for k in ("id", "externalId", "title", "artist", "duration")}
    # The Rust worker supplies a newly created, private work folder.
    scratch = Path(body["output"])
    if scratch.parent != Path(body["folder"]) or not scratch.name.startswith(
        ".repair-"
    ):
        return
    data = json.dumps(
        {"recording": recording, "sheet": sheet}, ensure_ascii=False
    ).encode()
    if len(data) > 2_000_000:
        return
    path = scratch / "catalog-timing.json"
    try:
        with path.open("xb") as f:
            os.fchmod(f.fileno(), 0o600)
            f.write(data)
        path.replace(scratch.parent / path.name)
    except OSError:
        pass


def for_repair(body):
    song = body["song"]
    info = body.get("lyricContext")
    if (
        not body.get("allowCatalog", body.get("allowLookup") or info)
        or song.get("lyricsEdited")
        or not song.get("externalId")
        or (song.get("lyrics") and not song.get("lyricsDraft"))
    ):
        return None, None
    cached = saved_sheet(body)
    if cached:
        return None, cached
    # The API resolves the catalog and its cooldowns. A worker can consume
    # this recording's verified match even when the worker is fully offline.
    hit = body.get("catalogSheet")
    if not hit:
        return info, None
    from rate_limits import RateLimited

    try:
        if hit.get("lyrics"):
            # A provider cooldown belongs to this job, never to the saved sheet.
            remember_sheet(body, {"lyrics": hit["lyrics"], "credit": hit["credit"]})
            plain = "\n".join(l["text"] for l in hit["lyrics"])
            source = (
                hit["credit"]
                .removeprefix("Line timing · ")
                .removeprefix("Word timing · ")
            )
            context = {"context": plain, "credit": "Plain lyrics · " + source}
            return (context if len(plain) <= 32000 else None), hit
        if hit.get("rateLimit"):
            raise RateLimited.from_result(hit)
        if hit.get("context"):
            return {"context": hit["context"], "credit": hit["credit"]}, None
    except RateLimited:
        raise
    except Exception:
        pass
    return info, None
