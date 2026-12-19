"""Constrain text-only Astra corrections to the local timed transcription."""

import copy
from difflib import SequenceMatcher
import os
import unicodedata

from review import request_edits

INSTRUCTION = """Check these karaoke lyrics against the alternative words heard by
a local transcription model. Each row is [index, proposed text, nearby vocal
transcription]. Use the surrounding lines as context. Correct misheard words,
spelling and diacritics in the original language, including local slang. Prefer
the existing text when uncertain. Keep repetitions and the same number and order
of space-separated words. Do not invent lyrics, translate, add lines, change
timing, normalize dialect or make purely stylistic changes. Only return changed
lines. Each edit has an integer line index and the entire corrected text."""


def normalized(text):
    return "".join(
        c for c in unicodedata.normalize("NFKC", text.casefold()) if c.isalnum()
    )


def allowed(before, after, evidence):
    old, new = normalized(before), normalized(after)
    if old == new:
        return True
    if not new or not old:
        return False
    if new in evidence:
        return True
    # Spelling or diacritic changes can be valuable even when the recognizer
    # made the same error twice. Never accept unrelated words from a text model.
    return len(old) >= 3 and SequenceMatcher(None, old, new).ratio() >= 0.66


def review_words(lines, observed, position=None, context=""):
    provider = os.getenv("PJEVO_ASTRA", "codex")
    if os.getenv("PJEVO_OFFLINE") == "1" or provider == "off":
        return lines, None
    data = []
    evidence = {}
    for i, line in enumerate(lines):
        start, end = line["start"], line["end"]
        if position is not None and not start - 16 <= position <= end + 16:
            continue
        heard = [
            w["text"]
            for w in observed
            if start - 0.35 <= w["start"] <= end + 0.15 and w["confidence"] >= 0.4
        ]
        data.append([i, line["text"], " ".join(heard)])
        evidence[i] = {normalized(word) for word in heard}
    if not data:
        return lines, None
    payload = {"lines": data}
    if context:
        # Share only reference lines relevant to the selected excerpt.
        heard = {word for group in evidence.values() for word in group}
        ref = [
            row
            for row in context.splitlines()
            if len(heard.intersection(normalized(w) for w in row.split())) >= 2
        ]
        payload["reference"] = "\n".join(ref)[:18000]
    edits = request_edits(INSTRUCTION, payload, provider)
    if not isinstance(edits, list) or len(edits) > len(lines):
        raise ValueError("Invalid review")
    revised = copy.deepcopy(lines)
    changed = set()
    for edit in edits:
        i, text = edit.get("line"), edit.get("text")
        if type(i) is not int or i not in evidence or i in changed:
            continue
        if not isinstance(text, str) or not text.isprintable():
            continue
        row = revised[i]
        text = text.strip()
        source = row["text"]
        before, after = source.split(), text.split()
        if (
            not text
            or source == text
            or len(text) > min(500, len(source) + 32)
            or len(before) != len(after)
            or any(not allowed(a, b, evidence[i]) for a, b in zip(before, after))
            or [normalized(t) for t in before] == [normalized(t) for t in after]
        ):
            continue
        timed = row.get("words")
        if timed:
            if len(timed) != len(after):
                continue
            for w, value in zip(timed, after):
                w["text"] = value
        row["text"] = text
        changed.add(i)
    return revised, len(changed)
