"""Read-only checks for playback assets on the local server. No play count changes."""

import json
import os
from urllib.request import Request, urlopen

BASE = f"http://127.0.0.1:{int(os.getenv('PORT', '4787'))}"


def read(route):
    with urlopen(BASE + route, timeout=8) as response:
        return json.load(response)


def check(condition, message):
    if not condition:
        raise SystemExit(message)


check(read("/api/health")["ok"], "Server did not pass its health check")
songs = read("/api/songs")
ready = [s for s in songs if s["status"] == "ready"]
for s in ready:
    detail = read("/api/songs/" + s["id"])
    check(detail["duration"] > 0, f"Missing duration for {s['title']}")
    streams = {
        part: detail["audio"].get(part)
        for part in ("original", "lead", "backing", "instrumental")
    }
    if split := detail.get("vocalSplit"):
        streams.update(
            {"split backing": split.get("backing"), "doubles": split.get("doubles")}
        )
        check(
            len(set(streams.values())) == 6, f"Duplicate split audio for {s['title']}"
        )
    for part, url in streams.items():
        check(
            url and url.startswith("/media/" + s["id"] + "/"),
            f"Missing {part} for {s['title']}",
        )
        with urlopen(
            Request(BASE + url, headers={"Range": "bytes=0-31"}), timeout=10
        ) as response:
            check(
                response.status == 206 and len(response.read(32)) == 32,
                f"Could not stream {url}",
            )
    if singers := detail.get("singers"):
        count = singers["count"]
        check(1 <= count <= 6, f"Invalid lead part count for {s['title']}")
        last = 0
        parts = set()
        for turn in singers["segments"]:
            check(
                last <= turn["start"] < turn["end"] <= detail["duration"] + 0.05,
                f"Invalid lead timeline for {s['title']}",
            )
            last = turn["end"]
            parts.add(turn["singer"])
        check(
            parts == set(range(1, count + 1)), f"Invalid lead labels for {s['title']}"
        )
    lyrics = detail["lyrics"]
    check(
        all(0 <= line["start"] <= line["end"] for line in lyrics),
        f"Invalid lyrics for {s['title']}",
    )
    if detail.get("alignmentModel"):
        original = detail["catalogLyrics"]
        check(
            [line["text"] for line in lyrics] == [line["text"] for line in original],
            f"Catalog text changed for {s['title']}",
        )
        for line, source in zip(lyrics, original):
            check(
                source["start"] <= line["start"] < line["end"] <= source["end"],
                f"Out of bounds timing for {s['title']}",
            )
            if words := line.get("words"):
                check(
                    [w["text"] for w in words] == line["text"].split(),
                    f"Word mismatch for {s['title']}",
                )
                last = line["start"]
                for word in words:
                    check(
                        last <= word["start"] < word["end"] <= line["end"],
                        f"Invalid word order for {s['title']}",
                    )
                    last = word["end"]
            else:
                check(line == source, f"Unsupported line changed for {s['title']}")
    print(
        f"{s['title']} · {detail['duration']:.1f} s · {len(lyrics)} lines · {len(streams)} audio streams OK"
    )
print(f"{len(ready)} playable, {len(songs) - len(ready)} pending or failed")
