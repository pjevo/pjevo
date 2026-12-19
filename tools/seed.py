"""Install selected CC demo recordings and word timings into the local library."""

import argparse, csv, io, json, math, os, shutil, subprocess, tempfile, time
from pathlib import Path
from urllib.parse import quote

import requests
from mutagen.mp3 import MP3

BASE = "https://huggingface.co/datasets/jamendolyrics/jamendolyrics/resolve/de188c963fd4539bc769b3feb83582e5a9595e36/"
SONGS = ["1556580", "1481500", "1559614", "1839762", "1173749", "1219578", "964535"]
LANGS = dict(English="en", French="fr", German="de", Spanish="es")
ROOT = Path(os.environ.get("PJEVO_DATA", "data")) / "songs"


def fetch(name):
    for attempt in range(3):
        try:
            r = requests.get(BASE + quote(name), timeout=35)
            r.raise_for_status()
            return r.content
        except requests.RequestException:
            if attempt == 2:
                raise
            time.sleep(2**attempt)


def annotations(name):
    word_data = fetch("lyrics/" + name + ".words.txt").decode("utf-8-sig").splitlines()
    data = list(
        csv.DictReader(
            io.StringIO(fetch("annotations/words/" + name + ".csv").decode("utf-8-sig"))
        )
    )
    if len(word_data) != len(data):
        raise ValueError(f"{name} word count mismatch")
    lines, words = [], []
    for w, t in zip(word_data, data):
        t0, t1 = float(t["word_start"]), float(t["word_end"])
        if not math.isfinite(t0) or not math.isfinite(t1):
            continue
        w = w.strip()
        if not words:
            w = w[:1].upper() + w[1:]
        if w == "i":
            w = "I"
        words.append(dict(start=t0, end=max(t0, t1), text=w))
        if math.isfinite(float(t["line_end"])):
            lines.append(
                dict(
                    start=words[0]["start"],
                    end=max(q["end"] for q in words),
                    text=" ".join(q["text"] for q in words),
                    words=words,
                )
            )
            words = []
    return sorted(lines, key=lambda l: l["start"])


def run(*args):
    subprocess.run(args, check=True)


def prepare(r, track, staging, source, when):
    song_id = "jam-" + track
    folder = ROOT / song_id
    if (folder / "song.json").exists():
        return True
    folder.mkdir(exist_ok=True, parents=True)
    name = Path(r["Filepath"]).stem
    audio = folder / "original.mp3"
    if not audio.exists():
        if source:
            shutil.copyfile(Path(source) / (track + ".mp3"), audio)
        else:
            body = fetch("subsets/" + LANGS[r["Language"]] + "/mp3/" + r["Filepath"])
            audio.write_bytes(body)
    obj = MP3(audio)
    license_url = str(obj.tags["TCOP"]).replace("http://", "https://")
    if not license_url.startswith(
        (
            "https://creativecommons.org/licenses/by/",
            "https://creativecommons.org/licenses/by-sa/",
        )
    ):
        raise ValueError(f"Unsupported recording license for {track}")
    cover = folder / "cover.jpg"
    cover.write_bytes(obj.tags.getall("APIC")[0].data)
    cache = folder / "timings.json"
    if not cache.exists():
        cache.write_text(json.dumps(annotations(name), ensure_ascii=False))
    lyrics = json.loads(cache.read_text())
    url = f"/media/{song_id}/"
    sources = dict(original=url + "original.mp3")
    with tempfile.TemporaryDirectory() as temp:
        w = Path(staging) / track if staging else Path(temp)
        if staging:
            if not (w / "instrumental.wav").is_file():
                return False
            if (
                len(
                    set(
                        (w / (stem + ".wav")).stat().st_size
                        for stem in ("lead", "backing", "instrumental")
                    )
                )
                != 1
            ):
                return False
        else:
            run(
                "ffmpeg",
                "-v",
                "error",
                "-i",
                audio,
                "-vn",
                "-ar",
                "44100",
                "-ac",
                "2",
                "-c:a",
                "pcm_f32le",
                w / "input.wav",
            )
            run(os.environ["PJEVO_SPLIT"], w / "input.wav", w)
        for stem in ("lead", "backing", "instrumental"):
            run(
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-i",
                w / (stem + ".wav"),
                "-af",
                "volume=0.8",
                "-sample_fmt",
                "s16",
                folder / (stem + ".flac"),
            )
            sources[stem] = url + stem + ".flac"
    data = dict(
        id=song_id,
        title=r["Title"],
        artist=r["Artist"],
        album=str(obj.tags.get("TALB") or r["Genre"]),
        duration=obj.info.length,
        cover=url + "cover.jpg",
        createdAt=when,
        audio=sources,
        lyrics=lyrics,
        credit=f"{r['Title']} by {r['Artist']} · {r['URL']} · {license_url} · Source and word timings via JamendoLyrics, Durand, Stoller & Ewert (https://huggingface.co/datasets/jamendolyrics/jamendolyrics). Locally separated stems under the same license. Models by Ultimate Vocal Remover contributors.",
    )
    tmp = folder / "song.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False))
    tmp.replace(folder / "song.json")
    print(f"Ready · {r['Title']} · {len(lyrics)} lines", flush=True)
    return True


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--staging")
    p.add_argument("--source")
    p.add_argument("--count", type=int, default=len(SONGS))
    p.add_argument("--watch", action="store_true")
    args = p.parse_args()
    records = {
        r["URL"].split("/")[4]: r
        for r in csv.DictReader(
            io.StringIO(fetch("JamendoLyrics.csv").decode("utf-8-sig"))
        )
    }
    now = int(time.time() * 1000)
    while True:
        results = [
            prepare(records[s], s, args.staging, args.source, now - i * 1000)
            for i, s in enumerate(SONGS[: args.count])
        ]
        if all(results) or not args.watch:
            break
        time.sleep(5)
