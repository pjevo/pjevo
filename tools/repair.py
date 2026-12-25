"""Generate repair candidates. Audio stays local. Astra reviews lyric text only."""

import copy
import json
import math
import os
import re
import sys
import unicodedata
from difflib import SequenceMatcher
from pathlib import Path
from statistics import median

from lyric_context import for_repair, hints, restore_spelling
from rate_limits import RateLimited, check_cooldown
from repair_words import review_words
from transcribe import TURBO_LABEL, lines_from_segments, require_turbo
from whisper_runtime import decode_vocals, run_whisper


def progress(step):
    """Send only fixed milestone names and counts. Keep stdout exclusively JSON."""
    enabled = os.getenv("PJEVO_REPAIR_PROGRESS") == "1"
    previous = -2
    milestone = None

    def report(percent, detail):
        nonlocal previous, milestone
        if not enabled:
            return
        value = max(0, min(100, int(percent)))
        # Bound events per step even on long recordings. Out-of-order segment
        # timestamps must not move the display backwards.
        if value <= previous or (value < previous + 2 and detail == milestone):
            return
        previous, milestone = value, detail
        try:
            print(f"pjevo-repair {step} {value} {detail}", file=sys.stderr, flush=True)
        except OSError:
            pass  # The progress reader is optional.

    return report


def _collect_segments(segments, duration, report):
    """Advance with segments actually returned by the lazy Whisper decoder."""
    decoded = []
    for segment in segments:
        decoded.append(segment)
        if duration > 0 and math.isfinite(segment.end):
            fraction = min(1.0, max(0.0, segment.end / duration))
            report(20 + 60 * fraction, "transcribe")
    return decoded


def norm(s):
    return "".join(
        x
        for x in unicodedata.normalize("NFKD", s.casefold().replace("đ", "d"))
        if x.isalnum()
    )


def words(lines):
    return [
        (i, w)
        for i, l in enumerate(lines)
        for w in (
            l.get("words")
            or [dict(text=t, start=l["start"], end=l["end"]) for t in l["text"].split()]
        )
        if norm(w["text"])
    ]


def inspect_vocals(song, folder, context="", sheet=None, *, target_language=None):
    report = progress("lyrics")
    report(6, "read")
    import soundfile as sf
    from scipy.signal import resample_poly

    root = folder.resolve()

    def read(stem):
        path = (root / Path(song["audio"][stem]).name).resolve()
        if path.parent != root:
            raise ValueError("Invalid stem")
        with sf.SoundFile(path) as f:
            if f.samplerate != 44100 or len(f) > 1201 * 44100:
                raise ValueError("Unsupported recording")
            return resample_poly(
                f.read(always_2d=True, dtype="float32").mean(axis=1), 160, 441
            )

    sample = read("lead") + 0.65 * read("backing")
    report(12, "model")
    model_path = require_turbo()
    label = TURBO_LABEL
    if sheet and not any(l.get("words") for l in sheet["lyrics"]):
        from align_lyrics import align

        report(20, "align")
        try:
            data = {"lyrics": sheet["lyrics"], "duration": song["duration"]}
            sheet["lyrics"] = run_whisper(
                model_path, lambda net: align(data, sample, net)
            )
        except Exception:
            pass  # The recording already has verified line times.
    if sheet:
        # Catalog wording outranks both ASR and suggested rewrites.
        return [], [], label
    hint = context[:320] or " ".join(l["text"] for l in song["lyrics"][:4])[:190]
    # Some South Slavic recordings are otherwise detected as Italian or English.
    lang = target_language or os.getenv("PJEVO_WHISPER_LANGUAGE") or (
        "hr" if re.search("[ćčđšž]", hint.casefold()) else None
    )
    report(20, "transcribe")

    segments = run_whisper(
        model_path,
        lambda model: decode_vocals(
            model,
            sample,
            language=lang,
            hints=hints(context),
            vad=False,
            collect=lambda items: _collect_segments(items, song["duration"], report),
        ),
    )
    draft = lines_from_segments(segments, song["duration"])
    restore_spelling(draft, context)
    evidence = [
        dict(
            text=w.word.strip(),
            start=round(w.start, 3),
            end=round(w.end, 3),
            confidence=w.probability,
        )
        for l in segments
        if l.avg_logprob > -1.15 and l.compression_ratio < 2.5
        for w in l.words or []
        if norm(w.word) and w.end > w.start and math.isfinite(w.start + w.end)
    ]
    return draft, evidence, label


def estimate(anchors, duration):
    # Median pairwise slopes resist outliers from repeated or misrecognized choruses.
    if len(anchors) < 5:
        return None
    original = anchors[:: max(1, len(anchors) // 170)]
    spans = [
        (y2 - y) / (x2 - x)
        for i, (x, y) in enumerate(original)
        for x2, y2 in original[i + 1 :]
        if x2 - x > max(5, duration * 0.20)
    ]
    slope = median(spans) if len(spans) >= 5 else 0
    if abs(slope) > 0.045:
        return None
    intercept = median(y - slope * x for x, y in original)
    if abs(intercept) > 4:
        return None
    errors = [abs(y - intercept - slope * x) for x, y in original]
    if median(errors) > 0.38:
        return None
    if abs(slope) * duration < 0.24:
        slope, intercept = 0, median(y for _, y in original)
    return slope, intercept


def adjust(rows, slope, intercept, duration):
    def warp(value):
        return round(min(duration, max(0, value * (1 + slope) + intercept)), 3)

    shifted = copy.deepcopy(rows)
    for line in shifted:
        for unit in [line] + line.get("words", []):
            unit["start"], unit["end"] = warp(unit["start"]), warp(unit["end"])
            if unit["end"] <= unit["start"]:
                return None
    return shifted


def propose(song, reasons, draft, observed, position=None):
    original = song["lyrics"]
    duration = song["duration"]
    if not draft or not observed:
        return None, "No confident vocal transcription. Kept the current version."
    if not original:
        return (
            draft,
            "Generated a local draft with timed words. Check it against the recording.",
        )
    rows = copy.deepcopy(original)
    ref = words(original)
    a = [norm(w["text"]) for _, w in ref]
    b = [norm(w["text"]) for w in observed]
    matcher = SequenceMatcher(None, a, b, autojunk=False)
    notes = []
    if reasons.intersection({"early", "late", "drift", "other"}):
        by_line = {}
        for i, j, n in matcher.get_matching_blocks():
            if n < 2:
                continue
            for k in range(n):
                li, w = ref[i + k]
                if (
                    not original[li].get("words")
                    and i + k > 0
                    and ref[i + k - 1][0] == li
                ):
                    continue
                match = observed[j + k]
                delta = match["start"] - w["start"]
                if abs(delta) < 5 and match["confidence"] > 0.18:
                    by_line.setdefault(li, []).append(delta)
        anchors = [(rows[i]["start"], median(ds)) for i, ds in by_line.items()]
        fit = estimate(anchors, duration)
        if fit:
            slope, intercept = fit
            start = intercept
            end = duration * slope + intercept
            at = position if position is not None else duration / 2
            expected = intercept + slope * at
            relevant = ("early" not in reasons or expected > 0) and (
                "late" not in reasons or expected < 0
            )
            if "drift" in reasons and max(abs(start), abs(end)) > 0.24:
                relevant = True
            before = median(abs(y) for x, y in anchors)
            after = median(abs(y - intercept - slope * x) for x, y in anchors)
            candidate = adjust(rows, slope, intercept, duration)
            if (
                relevant
                and candidate
                and before - after > 0.075
                and max(abs(start), abs(end)) >= 0.14
            ):
                rows = candidate
                notes.append(
                    f"Matched {len(anchors)} lines. Timing shift from {start:+.2f}s at the start to {end:+.2f}s at the end."
                )
        if not notes:
            notes.append(
                "No consistent timing correction was supported by the vocal track."
            )
    if "wrong_words" in reasons:
        # Restrict suggestions to high-confidence substitutions bracketed by matching words.
        edits = 0
        for tag, i, z, j, k in matcher.get_opcodes():
            if (
                tag != "replace"
                or z != i + 1
                or k != j + 1
                or i == 0
                or j == 0
                or z >= len(a)
                or k >= len(b)
            ):
                continue
            if a[i - 1] != b[j - 1] or a[z] != b[k] or observed[j]["confidence"] < 0.85:
                continue
            li, old = ref[i]
            if abs(observed[j]["start"] - old["start"]) > 1.3:
                continue
            if position is not None and abs(old["start"] - position) > 16:
                continue
            line = rows[li]
            if not line.get("words") or len(observed[j]["text"].split()) != 1:
                continue
            idx = next(
                (x for x, w in enumerate(original[li]["words"]) if w is old), None
            )
            if idx is None:
                continue
            line["words"][idx]["text"] = observed[j]["text"]
            line["text"] = " ".join(w["text"] for w in line["words"])
            edits += 1
        notes.append(f"{edits} high-confidence word changes found.")
    if "missing_lyrics" in reasons:
        extra = []
        for l in draft:
            if len(l.get("words", [])) < 2:
                continue
            if any(
                l["start"] < r["end"] + 0.2 and l["end"] > r["start"] - 0.2
                for r in rows
            ):
                continue
            if any(
                norm(l["text"]) == norm(r["text"]) and abs(r["start"] - l["start"]) < 5
                for r in rows
            ):
                continue
            extra.append(l)
        rows = sorted(rows + extra, key=lambda x: x["start"])
        notes.append(f"{len(extra)} possible missing lines found in vocal gaps.")
    return (rows if rows != original else None), " ".join(notes)


def repair(body):
    song = body["song"]
    folder, output = Path(body["folder"]), Path(body["output"])
    output.mkdir(exist_ok=True, parents=True)
    reasons = set(body["reasons"])
    note = (body.get("note") or "").lower()
    target = body.get("targetLanguage")
    # The desktop feedback protocol only carries reasons and notes. Hosted
    # jobs must always use the validated field supplied by the scheduler.
    if "targetLanguage" not in body:
        marker = re.match(r"^\[language=([a-z]{2})\](?:\s|$)", note)
        if marker and reasons.intersection({"wrong_words", "missing_lyrics", "other"}):
            target = marker[1]
    if target is not None and target not in (
        "hr en bs sr sl mk de it es fr pt nl pl cs sk hu ro bg sq el tr ru uk sv da no fi ar hi ja ko zh"
    ).split():
        raise ValueError("Invalid transcription language")
    if "wrong_language" in reasons and not target:
        raise ValueError("Missing transcription language")
    if target:
        reasons.add("wrong_words")
    if "other" in reasons:
        for key, pattern in [
            ("lead_bleed", "bleed|leak|residual|glavni vokal"),
            ("backing", "backing|choir|prateć"),
            ("artifacts", "artifact|crackle|distort|šum"),
            ("missing_lyrics", "missing|omitted|nedostaj"),
            ("wrong_words", "wrong word|typo|krive riječi"),
        ]:
            if re.search(pattern, note):
                reasons.add(key)
    result = {}
    reports = []
    # A generic note (including "missing bass") must not start a transcription
    # on an instrumental. Require an explicit correction from the singer.
    if song.get("instrumental") and not target and not {"missing_lyrics", "wrong_words"}.intersection(body["reasons"]):
        reasons.difference_update({"other", "early", "late", "drift", "missing_lyrics", "wrong_words"})
        if not reasons:
            return {"summary": "Kept the instrumental recording."}
    if "wrong_part" in reasons:
        parts_progress = progress("parts")
        parts_progress(0, "read")
        try:
            from repair_parts import repair_parts

            parts, summary = repair_parts(
                {**song, "lyrics": body.get("partLyrics", song["lyrics"])},
                folder,
                body["partPositions"],
            )
            if parts is not None:
                result["singers"] = parts
            reports.append(summary)
            parts_progress(100, "done")
        except Exception as e:
            reports.append("Local vocal part analysis failed.")
            print(type(e).__name__, file=sys.stderr)
    # User edits and existing synced sheets can be retimed, but a generated
    # transcription must never displace their words.
    protected = song.get("lyricsEdited") or (
        song["lyrics"] and not song.get("lyricsDraft")
    )
    lyrics_progress = progress("lyrics")
    if protected and reasons.intersection({"wrong_words", "missing_lyrics"}):
        if target:
            # A combined language report must leave protected text and timing
            # intact. Separately reported mix and vocal part work still runs.
            reasons.difference_update({"early", "late", "drift", "other"})
        target = None
        reasons.difference_update({"wrong_words", "missing_lyrics"})
        reports.append("Kept the current verified or edited lyrics.")
        if not reasons.intersection({"early", "late", "drift", "other"}):
            lyrics_progress(0, "compare")
            lyrics_progress(100, "done")
    if reasons.intersection(
        {"early", "late", "drift", "wrong_words", "missing_lyrics", "other"}
    ):
        catalog = (
            not target and not protected
            and song.get("externalId")
            and body.get(
                "allowCatalog", body.get("allowLookup") or body.get("lyricContext")
            )
        )
        lyrics_progress(0, "catalog" if catalog else "read")
        sheet = None
        try:
            checks_words = not protected and set(body["reasons"]).intersection(
                {"wrong_words", "missing_lyrics"}
            )
            # The existing sheet and its spelling hints may be in the wrong
            # language. Decode the stored vocal stems without either of them.
            source, sheet = for_repair(body) if not protected and not target else (None, None)
            online_review = (
                checks_words
                and not target
                and not sheet
                and os.getenv("PJEVO_OFFLINE") != "1"
                and os.getenv("PJEVO_ASTRA") != "off"
            )
            if online_review:
                # Verified catalog matches above need no review. Otherwise wait
                # before starting a transcription that cannot yet be used.
                check_cooldown(body, "astra")
            if source and source != body.get("lyricContext"):
                result["lyricContext"] = source
            context = source["context"] if source else ""
            draft, observed, model = inspect_vocals(
                song, folder, context, sheet, target_language=target
            )
            lyrics_progress(84, "compare")
            position = body.get("position")
            credit = "Lyrics repair · " + model
            if target:
                # The timestamp still pins any simultaneous mix or part issue.
                # Never splice isolated words across languages or apply a fragment.
                lyrics = None
                msg = "Too little clear singing to replace the entire draft."
                if draft and observed and len(words(draft)) >= max(3, len(words(song["lyrics"])) * 0.6):
                    lyrics = draft
                    result["transcribedLanguage"] = target
                    credit += " · " + target
                    msg = "Re-transcribed the entire song in the requested language."
            else:
                lyrics, msg = propose(song, reasons, draft, observed, position)
            if source:
                name = "LRCLIB" if "LRCLIB" in source["credit"] else "Music catalog"
                credit += " · " + name
                context_source = "LRCLIB" if name == "LRCLIB" else "the music catalog"
                msg += f" Used {context_source} as lyric context."
            if checks_words and observed and not sheet and not target:
                # A full-song report on an old machine draft can need a new
                # transcription. Never replace a catalog sheet or a user's edits.
                if (
                    not sheet
                    and position is None
                    and song.get("lyricsDraft")
                    and not song.get("lyricsEdited")
                    and draft
                    and "wrong_words" in reasons
                    and len(words(draft)) >= max(3, len(words(song["lyrics"])) * 0.6)
                ):
                    lyrics = draft
                    msg = "Re-transcribed the reported draft from the isolated vocals."
                try:
                    if online_review:
                        lyrics_progress(90, "review")
                    candidate, changed = review_words(
                        lyrics or song["lyrics"], observed, position, context
                    )
                    if changed is not None:
                        credit += " · GPT-6.3 Astra"
                        msg += f" GPT-6.3 Astra reviewed the text. It corrected {changed} line{'s' if changed != 1 else ''}."
                        lyrics = candidate
                except RateLimited:
                    raise
                except (Exception, SystemExit):
                    msg += (
                        " GPT-6.3 Astra was unavailable. The local review is complete."
                    )
            if (
                sheet
                and not song.get("lyricsEdited")
                and (song.get("lyricsDraft") or not song["lyrics"])
            ):
                # Prefer verified catalog wording over all generated alternatives.
                lyrics = sheet["lyrics"]
                provider = "LRCLIB" if "LRCLIB" in sheet["credit"] else "Music catalog"
                partner = next(
                    (
                        name
                        for name in ("LyricFind", "Musixmatch")
                        if name in sheet["credit"]
                    ),
                    None,
                )
                credit = " · ".join(
                    filter(None, ["Lyrics repair", provider, partner, model])
                )
                result["catalogVerified"] = True
                if sheet.get("rateLimit"):
                    result.update(RateLimited.from_result(sheet).result())
                location = "on LRCLIB" if provider == "LRCLIB" else "in the music catalog"
                msg = f"Found timed lyrics for this recording {location}. Preserved the catalog wording."
            if protected and lyrics:
                # Retiming preserves the existing catalog credit.
                credit = song.get("repairCredit") or credit
            if lyrics and lyrics != song["lyrics"]:
                result["lyrics"] = lyrics
                result["repairCredit"] = credit
            reports.append(f"{model}. {msg}")
            lyrics_progress(100, "done")
        except RateLimited as error:
            # Do not publish even a successful partial fix. Rust retries the
            # whole report against the same source after the cooldown.
            return error.result()
        except Exception as e:
            if sheet and sheet.get("rateLimit"):
                return RateLimited.from_result(sheet).result()
            reports.append("Local lyric analysis failed.")
            print(type(e).__name__, file=sys.stderr)
    if reasons.intersection({"lead_bleed", "backing", "artifacts"}):
        audio_progress = progress("audio")
        audio_progress(0, "read")
        try:
            from repair_audio import repair_audio

            audio = repair_audio(
                song, sorted(reasons), folder, output, body.get("position")
            )
            if audio.get("audio"):
                result["audio"] = audio["audio"]
            reports.append(audio["summary"])
            audio_progress(100, "done")
        except Exception as e:
            reports.append("Local audio analysis failed.")
            print(type(e).__name__, file=sys.stderr)
    if not reports or all("analysis failed." in t for t in reports):
        raise SystemExit(
            "Local repair could not finish. Check the installed models and audio files."
        )
    result["summary"] = " ".join(reports)
    return result


if __name__ == "__main__":
    print(json.dumps(repair(json.load(sys.stdin)), allow_nan=False))
