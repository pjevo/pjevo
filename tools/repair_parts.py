"""Recheck reported lead changes and discover missed parts within this recording."""

import math
import os
import re
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np
import singers
from repair import progress
from scipy.ndimage import uniform_filter1d

UNCHANGED = (
    "No clear missed vocal change was found near the report. Kept the current parts."
)
STEP = 25  # centiseconds between observations, versus 125 in the normal pass


class _Windows(list):
    """Observe the batches read by the existing embedder, without splitting
    inference into extra sessions or changing the detector's cache key.
    """

    def __init__(self, positions, report):
        super().__init__(positions)
        self.report = report

    def __getitem__(self, index):
        # A request for the next slice means all earlier batches completed.
        if isinstance(index, slice) and index.start:
            self.report(20 + 60 * index.start / len(self), "analyze")
        return super().__getitem__(index)


def _scores(model, wave, energy, level, segments, reports):
    """Build references well inside established turns, away from disputed audio."""
    report = progress("parts")
    report(8, "sample")
    # Anchor the quarter-second grid to the recording. Multiple reports of the
    # same phrase cannot manufacture extra independent observations.
    grid = {round(p * 100 / STEP) * STEP for p in reports}
    refs = {}
    groups = []
    for s in segments:
        a, b = round(s["start"] * 100), round(s["end"] * 100)
        if s.get("ensemble"):
            groups.append((a, b))
            continue
        refs.setdefault(s["singer"], []).extend(range(a + 185, b - 184, 175))
    if not refs:
        return None

    def voiced(t):
        # A window centered in a pause often identifies a voice at either edge.
        return (
            np.mean(energy[t - 150 : t + 150] > level - 22) >= 0.45
            and singers._power(energy[t - 20 : t + 20]) > level - 15
        )

    roles = sorted(refs)
    anchors = []
    for role in roles:
        # Pick an evenly spaced pool before excluding the reported section.
        # Moving the mark by one second shouldn't replace the entire reference.
        candidates = [t for t in refs[role] if voiced(t)]
        if len(roles) == 1 and len(candidates) > 24:
            candidates = [
                candidates[i]
                for i in np.linspace(0, len(candidates) - 1, 24, dtype=int)
            ]
        samples = [t for t in candidates if all(abs(t - p) > 1500 for p in grid)]
        if len(samples) < 3 and len(roles) > 1:
            # Keep short established turns usable for ordinary handoff repairs.
            samples = [t for t in candidates if all(abs(t - p) > 900 for p in grid)]
        if len(samples) < 3:
            return None
        if len(roles) > 1 and len(samples) > 16:
            samples = [
                samples[i] for i in np.linspace(0, len(samples) - 1, 16, dtype=int)
            ]
        anchors.append(samples)

    local = sorted(
        {
            t
            for p in grid
            for t in range(p - 1800, p + 1801, STEP)
            if 150 <= t < len(energy) - 152
            and not any(a - 150 <= t <= b + 150 for a, b in groups)
            and voiced(t)
        }
    )
    if len(local) < 8:
        return None
    positions = _Windows(
        (t - 150 for group in [*anchors, local] for t in group), report
    )
    bank = singers._features(wave)
    report(20, "analyze")
    vectors = singers._embed(model, bank, positions)
    report(80, "match")
    if not np.isfinite(vectors).all():
        return None
    *reference, observed = np.split(vectors, np.cumsum([len(x) for x in anchors]))
    if len(roles) == 1:
        # A missed guest can also have been labelled as the only singer elsewhere.
        # Use the most consistent group of examples as the reference voice.
        samples = reference[0]
        neighbors = samples @ samples.T >= 0.39
        core = neighbors[neighbors.sum(axis=1).argmax()]
        if core.sum() < max(3, len(samples) / 2):
            return None
        reference = [samples[core]]
    centers = np.stack([singers._center(z) for z in reference])
    # Do not force a decision between similar or internally inconsistent parts.
    if np.max(centers @ centers.T - np.eye(len(roles))) >= 0.65:
        return None
    for i, z in enumerate(reference):
        scores = z @ centers.T
        other = np.delete(scores, i, axis=1).max(axis=1, initial=0)
        if np.median(scores[:, i]) < 0.55 or np.median(scores[:, i] - other) < 0.12:
            return None
    return (
        np.array(local) / 100,
        np.array(roles),
        observed @ centers.T,
        observed,
        centers,
    )


def _distinct(times, vectors, known, centers):
    """Compare independent samples. Adjacent three-second windows share most of their audio."""
    if len(times) < 12 or times[-1] - times[0] < 3.5:
        return None
    center = singers._center(vectors)
    if (centers @ center).max() >= 0.58:
        return None
    # Each side of the phrase must independently match the other side better
    # than it matches the strongest existing reference. Ignore overlapping frames.
    separate = np.abs(times[:, None] - times) >= 3
    supported = separate.sum(axis=1) >= 2
    if supported.sum() < 6:
        return None
    held_out = singers._unit(separate[supported] @ vectors)
    match = np.sum(held_out * vectors[supported], axis=1)
    # Short, layered harmonies can briefly change the apparent lead timbre.
    # Demand stronger independent matches when there is little audio to compare.
    length = times[-1] - times[0]
    if np.median(known) >= 0.43:
        # A long guest verse can resemble an existing voice on some notes.
        # Require much stronger consistency across the verse in that case.
        if length < 8 or np.median(known) >= 0.46:
            return None
        minimum, margin = 0.70, 0.28
    elif length < 6:
        minimum, margin = 0.56, 0.23
    else:
        minimum, margin = 0.50, 0.15
    if np.median(match) < minimum or np.median(match - known[supported]) < margin:
        return None
    return center


def _insert_turn(segments, role, start, end):
    """Overlay a new turn on a missed phrase, preserving gaps and other roles elsewhere."""
    updated = []
    for s in segments:
        if s["end"] <= start or s["start"] >= end:
            updated.append(s)
            continue
        if s.get("ensemble") or s["singer"] == role:
            return None
        if s["start"] < start:
            updated.append(dict(s, end=start))
        if s["end"] > end:
            updated.append(dict(s, start=end))
    for old in {s["singer"] for s in segments if not s.get("ensemble")}:
        if not any(s["singer"] == old and not s.get("ensemble") for s in updated):
            return None
    updated.append({"start": start, "end": end, "singer": role})
    return sorted(updated, key=lambda s: s["start"])


def _discover(parts, evidence, energy, level, lyrics, reports):
    """Find a sustained unmatched voice at the mark, bounded by real vocal changes."""
    times, _, scores, vectors, centers = evidence
    known = scores.max(axis=1)
    unknown = np.flatnonzero(known < 0.53)
    if not len(unknown):
        return None
    # Bridge a short breath but never jump over a return to a familiar singer.
    familiar = np.cumsum(known >= 0.57)
    gaps = (
        (np.diff(times[unknown]) > 3.25)
        | (np.diff(unknown) > 3)
        | (np.diff(familiar[unknown]) > 0)
    )
    runs = np.split(unknown, np.flatnonzero(gaps) + 1)
    envelope = uniform_filter1d(np.maximum(energy, -65), 7)
    segments = parts["segments"]
    role = parts["count"] + 1
    found = []
    for p in reports:
        for run in sorted(runs, key=lambda r: abs(times[r].mean() - p)):
            a, b = times[run[0]], times[run[-1]]
            if a > p + 4 or b < p - 4 or a < p - 18 or b > p + 18:
                continue
            center = _distinct(times[run], vectors[run], known[run], centers)
            if center is None or any(center @ previous < 0.6 for previous in found):
                continue
            # Windows at a handoff often contain both voices. Anchor the cut
            # on unambiguous frames rather than drifting into the returning lead.
            strong = run[(vectors[run] @ center - known[run]) >= 0.10]
            if len(strong) < 8 or times[strong[-1]] - times[strong[0]] < 3:
                continue
            a, b = times[strong[0]], times[strong[-1]]
            # A reference on one side must confirm an actual handoff. On the
            # other side allow a return to a known lead or a sustained pause.
            left = (times < a) & (times >= a - 6)
            right = (times > b) & (times <= b + 6)
            neighbors = [vectors[side & (known >= 0.52)] for side in (left, right)]
            anchored = [len(z) >= 3 for z in neighbors]
            if not any(anchored) or any(
                len(z) >= 3 and singers._center(z) @ center >= 0.55 for z in neighbors
            ):
                continue
            if (
                not anchored[0] and (a - p < -13 or np.any(left & (times > a - 2)))
            ) or (not anchored[1] and (b - p > 13 or np.any(right & (times < b + 2)))):
                continue
            start = _edge(a, -1, envelope, level, lyrics, segments)
            end = _edge(b, 1, envelope, level, lyrics, segments)
            if start is None or end is None or end - start < 4:
                continue
            if not (p - 15 <= start <= p + 3 and p - 3 <= end <= p + 15):
                continue
            updated = _insert_turn(segments, role, start, end)
            if updated is not None:
                segments = updated
                found.append(center)
                break
    if found:
        return {"count": role, "segments": segments}
    return None


def _edge(t, direction, envelope, level, lyrics, segments):
    """Locate a breath near the transition, preferring intact words and turns."""
    target = t + direction * 0.85
    quiet = singers._quiet(envelope, target, 1.15)
    if envelope[round(quiet * 100)] > level - 9:
        return None
    # A quiet lead-in to a timed line is a better turn boundary than a deeper
    # breath partway through it. Leave a small margin for the initial consonant.
    onsets = [
        round(line["start"] - 0.05, 3)
        for line in lyrics
        if line.get("words") and abs(line["start"] - quiet) <= 1.5
    ]
    for onset in sorted(onsets, key=lambda x: abs(x - target)):
        if (
            0 <= onset < len(envelope) / 100
            and envelope[int(onset * 100)] <= level - 10
        ):
            quiet = onset
            break
    edges = [s[key] for s in segments for key in ("start", "end")]
    close = min(edges, key=lambda x: abs(x - quiet))
    if abs(close - quiet) < 0.65:
        return close
    for line in lyrics:
        for word in line.get("words") or [line]:
            if word["start"] <= quiet < word.get("end", word["start"]):
                candidate = word.get("end") if direction > 0 else word["start"]
                if abs(candidate - quiet) < 0.35:
                    return candidate
    return round(quiet, 3)


def _repair(segments, times, roles, scores, energy, level, lyrics, position):
    """Move a late or early handoff, or restore a short return inside one turn."""
    nearby = np.abs(times - position) <= 12
    times, scores = times[nearby], scores[nearby]
    if len(times) < 8:
        return None
    ranked = np.sort(scores, axis=1)
    margin = ranked[:, -1] - ranked[:, -2]
    best = roles[scores.argmax(axis=1)]
    clear = np.where((ranked[:, -1] >= 0.5) & (margin >= 0.12), best, 0)
    # Adjacent views of a phrase must agree for at least one full second.
    breaks = (np.diff(clear) != 0) | (np.diff(times) > 0.5)
    runs = np.split(np.arange(len(times)), np.flatnonzero(breaks) + 1)
    envelope = uniform_filter1d(np.maximum(energy, -65), 7)
    starts = [w["start"] for line in lyrics for w in line.get("words") or [line]]

    def cut(t):
        quiet = singers._quiet(envelope, t, 0.9)
        if envelope[round(quiet * 100)] > level - 9:
            return None
        # A trusted word onset just before the trough should stay intact.
        near = min(starts, key=lambda x: abs(x - quiet), default=None)
        if near is not None and abs(near - quiet) < 0.12:
            quiet = min(quiet, near - 0.02)
        return round(float(quiet), 3)

    def supports(s, left, right):
        at = (times >= max(left, s["start"])) & (times < min(right, s["end"]))
        return np.count_nonzero(at & (clear == s["singer"])) >= 2

    def inside(*bounds):
        return all(abs(t - position) <= 15 for t in bounds)

    for run in sorted(runs, key=lambda g: abs(times[g].mean() - position)):
        k = int(clear[run[0]])
        a, b = times[run[0]], times[run[-1]]
        if (
            not k
            or len(run) < 5
            or np.median(ranked[run, -1]) < 0.56
            or np.median(margin[run]) < 0.15
            or b < position - 8
            or a > position + 8
        ):
            continue
        for i, s in enumerate(segments):
            if s.get("ensemble") or s["singer"] == k:
                continue
            start, end = s["start"], s["end"]
            # Ignore a few mixed frames on a correctly placed boundary.
            within = (times[run] > start + 0.25) & (times[run] < end - 0.25)
            if np.count_nonzero(within) < 2:
                continue
            prev = segments[i - 1] if i else None
            nxt = segments[i + 1] if i + 1 < len(segments) else None
            left = cut(a - 0.65)
            right = cut(b + 0.65)
            before = (
                left is not None
                and start + 1.5 < left < end - 0.6
                and supports(s, left - 5, left)
            )
            after = (
                right is not None
                and start + 0.6 < right < end - 1.5
                and supports(s, right, right + 5)
            )
            if (
                before
                and nxt
                and nxt["singer"] == k
                and not nxt.get("ensemble")
                and nxt["start"] - b < 4
                and inside(left, nxt["start"])
                and supports(nxt, nxt["start"], nxt["start"] + 5)
                and not supports(s, b + 0.5, end)
            ):
                s["end"] = nxt["start"] = left
                return left
            if (
                after
                and prev
                and prev["singer"] == k
                and not prev.get("ensemble")
                and a - prev["end"] < 4
                and inside(prev["end"], right)
                and supports(prev, prev["end"] - 5, prev["end"])
                and not supports(s, start, a - 0.5)
            ):
                s["start"] = prev["end"] = right
                return right
            if (
                before
                and after
                and inside(left, right)
                and right - left >= 1.5
                and np.count_nonzero(within) >= 5
            ):
                segments[i : i + 1] = [
                    dict(s, end=left),
                    {"start": left, "end": right, "singer": k},
                    dict(s, start=right),
                ]
                return left
    return None


def repair_parts(
    song: dict, folder: Path, positions: list[float]
) -> tuple[dict | None, str]:
    parts = song.get("singers") or {}
    count = parts.get("count", 0)
    segments = parts.get("segments") or []
    if not 1 <= count <= singers.MAX_ROLES or not segments:
        return None, "A lead part is needed to check for a vocal change."
    if {s["singer"] for s in segments} != set(range(1, count + 1)):
        return None, UNCHANGED
    reports = sorted(
        {
            p
            for p in positions
            if type(p) in (float, int)
            and math.isfinite(p)
            and 0 <= p <= song["duration"]
        }
    )
    if not reports:
        return None, "A playback position is needed to check the vocal change."
    model = Path(os.getenv("PJEVO_MODELS", ".runtime/models")) / "singer.onnx"
    name = Path(urlsplit(song.get("audio", {}).get("lead") or "").path).name
    path = folder / name
    if (
        not re.fullmatch(r"[a-zA-Z0-9_-]+\.(?:flac|wav)", name)
        or folder.is_symlink()
        or path.is_symlink()
        or not path.is_file()
        or not model.is_file()
    ):
        return None, "The local lead recording or vocal model is unavailable."
    if not any(not s.get("ensemble") for s in segments):
        return None, UNCHANGED
    report = progress("parts")
    report(3, "read")
    recording = singers._read_stem(path)
    if not recording or abs(recording[2] - song["duration"]) > 0.1:
        return None, UNCHANGED
    wave, energy, _ = recording
    level = np.percentile(energy, 90)
    if not np.isfinite(level) or level < -48:
        return None, UNCHANGED
    evidence = _scores(model, wave, energy, level, segments, reports)
    if evidence is None:
        return None, UNCHANGED
    proposed = [s.copy() for s in segments]
    changed = []
    lyrics = song.get("lyrics") or []
    if len(evidence[1]) >= 2:
        for i, p in enumerate(reports):
            report(83 + 7 * i / len(reports), "match")
            at = _repair(proposed, *evidence[:3], energy, level, lyrics, p)
            if at is not None:
                changed.append(at)
    if not changed or proposed == segments:
        if count < singers.MAX_ROLES:
            report(92, "discover")
            discovered = _discover(parts, evidence, energy, level, lyrics, reports)
            if discovered:
                turn = next(
                    s for s in discovered["segments"] if s["singer"] == count + 1
                )
                minute, second = divmod(round(turn["start"]), 60)
                return discovered, f"Added Part {count + 1} near {minute}:{second:02d}."
        return None, UNCHANGED
    if len(changed) == 1:
        minute, second = divmod(round(changed[0]), 60)
        summary = f"Adjusted the vocal change near {minute}:{second:02d}."
    else:
        summary = f"Adjusted {len(changed)} vocal changes near the reported times."
    return dict(parts, segments=proposed), summary
