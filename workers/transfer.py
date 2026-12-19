"""Wire format shared by the gateway and the Mac. No executable or destination paths."""

import asyncio
import hashlib
import json
import re
from pathlib import Path

ROLES = ("split", "parts", "speech", "repair")
STEMS = ("original", "lead", "backing", "instrumental")
OUTPUTS = {
    "split": {"lead.wav", "backing.wav", "instrumental.wav"},
    "parts": {"singers.json", "backing.flac", "doubles.flac"},
    "speech": set(),
    "repair": {"lead.flac", "backing.flac", "instrumental.flac"},
}
CHUNK = 256 * 1024
LIMIT = 8 * 1024 * 1024
OPTIONS = dict(compression=None, max_size=LIMIT + 4096, max_queue=4,
               ping_interval=15, ping_timeout=30, close_timeout=3)
PROGRESS = re.compile(r"(?:voc|kara|pjevo-device|pjevo-repair) [ -~]{1,230}")


def check(condition):
    if not condition:
        raise ValueError("Invalid processor message")


def encode(message):
    data = json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    check(len(data.encode()) <= LIMIT + 4096)
    return data


def decode(raw):
    check(type(raw) is str)
    obj = json.loads(raw)
    check(type(obj) is dict)
    return obj


def inputs(role, body, names):
    # All keys are matched against constants *before* opening any file.
    if role == "split":
        check(names == {"original.wav"} and body == {})
        return
    if role == "repair":
        names = names - {"catalog-timing.json"}
        required = {"original"}
        optional = set(STEMS)
    else:
        task = body.get("task")
        check(task in (("align", "transcribe") if role == "speech" else ("parts",)))
        required = {"lead"} if task == "transcribe" else {"lead", "backing"}
        optional = required
    stems = {Path(name).stem for name in names}
    check(required <= stems <= optional and len(stems) == len(names))
    check(all(name in {stem + ext for stem in optional for ext in (".wav", ".flac")}
              for name in names))


def outputs(role, result, names):
    check(names <= OUTPUTS[role])
    check(isinstance(result, dict) if role in ("speech", "repair") else result is None)
    if role == "parts":
        check(("backing.flac" in names) == ("doubles.flac" in names))
    if role == "split" or role == "repair" and result.get("audio"):
        check(names == OUTPUTS[role])
    if role == "repair" and not result.get("audio"):
        check(not names)


def valid_size(name, size):
    limit = 2 * 1024**2 if name.endswith(".json") else 432 * 1024**2
    check(type(size) is int and 0 < size <= limit)


async def send(ws, header, files):
    sizes = {name: path.stat().st_size for name, path in files.items()}
    for name, size in sizes.items():
        valid_size(name, size)
    await ws.send(encode(dict(header, files=sizes)))
    # JSON object member order isn't part of the transfer protocol.
    for name in sorted(files):
        digest = hashlib.sha256()
        with files[name].open("rb") as stream:
            remaining = sizes[name]
            while remaining:
                block = await asyncio.to_thread(stream.read, min(remaining, CHUNK))
                check(block)
                remaining -= len(block)
                digest.update(block)
                await ws.send(block)
        await ws.send(digest.hexdigest())


async def receive(ws, sizes, directory):
    # Caller already checked role-specific file sets. Still reject paths here.
    for name, size in sizes.items():
        check(name == Path(name).name and name not in ("", ".", ".."))
        valid_size(name, size)
    for name in sorted(sizes):
        digest = hashlib.sha256()
        with (directory / name).open("xb") as stream:
            remaining = sizes[name]
            while remaining:
                block = await ws.recv()
                check(type(block) is bytes and len(block) == min(CHUNK, remaining))
                remaining -= len(block)
                digest.update(block)
                stream.write(block)
        check(await ws.recv() == digest.hexdigest())
