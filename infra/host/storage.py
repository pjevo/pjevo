"""One private R2 checkpoint plus immutable audio chunks. Only one live library."""

from contextlib import closing
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import threading
import time
from zipfile import ZipFile, ZIP_DEFLATED

import requests

CHUNK = 16 * 1024**2
BLOB = re.compile(r"songs/[A-Za-z0-9_-]{1,96}/(source|[A-Za-z0-9_-]{1,160}\.flac)")
DB = "library.sqlite3"


class Bucket:
    """The Durable Object intercepts this hostname. No S3 credentials in the container."""

    def __init__(self):
        self.http = requests.Session()
        self.http.trust_env = False
        self.last_publish = 0

    def request(self, method, name, **kwargs):
        for delay in (1, 2, 0):
            res = self.http.request(method, "http://storage.internal/v1/" + name,
                                    timeout=(5, 90), allow_redirects=False, **kwargs)
            if res.status_code != 429 or not delay:
                break
            time.sleep(delay)
        if res.status_code == 404 and name == "current" and method == "GET":
            return None
        if not 200 <= res.status_code < 300:
            raise OSError(f"Storage returned {res.status_code}")
        return res

    def load(self):
        res = self.request("GET", "current")
        return (None, None) if res is None else (res.content, res.headers["ETag"])

    def publish(self, data, etag):
        headers = {"If-Match": etag} if etag else {"If-None-Match": "*"}
        # R2 allows one write per key each second. Multiple waiting callers
        # share a checkpoint if the files and WAL haven't changed.
        time.sleep(max(0, self.last_publish + 1.05 - time.monotonic()))
        self.last_publish = time.monotonic()
        try:
            return self.request("PUT", "current", data=data, headers=headers).headers["ETag"]
        except OSError:
            # A network failure can lose the response after a successful CAS.
            saved, actual = self.load()
            if saved == data:
                return actual
            raise

    def put(self, digest, data):
        self.request("PUT", "chunks/" + digest, data=data)

    def get(self, digest):
        return self.request("GET", "chunks/" + digest).content


def stamp(path):
    stat = path.stat(follow_symlinks=False)
    if path.is_symlink() or not path.is_file():
        raise ValueError("Invalid library file")
    return stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def populate(path, record, blocks):
    # All replacements are atomic. Existing open readers retain the full inode.
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, prefix=".restore-") as tmp:
        tmp_path = Path(tmp.name)
        try:
            if blocks is None:
                # The app only needs FLAC STREAMINFO for its lyrics and singer cache.
                tmp.write(bytes.fromhex(record["header"]))
                tmp.truncate(record["size"])
            else:
                for block in blocks:
                    tmp.write(block)
                if tmp.tell() != record["size"]:
                    raise ValueError("Incomplete recording")
            tmp.close()
            os.utime(tmp_path, ns=(record["mtime"], record["mtime"]))
            os.replace(tmp_path, path)
        finally:
            tmp_path.unlink(missing_ok=True)


class Library:
    def __init__(self, root, bucket):
        self.root = root
        self.bucket = bucket
        self.lock = threading.Lock()
        self.etag = None
        self.blobs = {}
        self.stamps = {}
        self.hot = {}
        self.previous = None

    def restore(self):
        data, self.etag = self.bucket.load()
        if data is None:
            return
        with ZipFile(io.BytesIO(data)) as archive:
            self.blobs = json.loads(archive.read("blobs.json"))
            for entry in archive.namelist():
                if entry == "blobs.json":
                    continue
                path = self.root / entry
                if path.resolve() != path or self.root not in path.parents:
                    raise ValueError("Invalid checkpoint path")
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("xb") as stream:
                    stream.write(archive.read(entry))
        with closing(sqlite3.connect(f"file:{self.root / DB}?mode=ro", uri=True)) as db:
            if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
                raise ValueError("Invalid SQLite checkpoint")
        for name, record in self.blobs.items():
            if not BLOB.fullmatch(name):
                raise ValueError("Invalid recording key")
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            populate(path, record, None)
            self.stamps[name] = stamp(path)

    def hydrate(self, name):
        if not BLOB.fullmatch(name):
            raise ValueError("Invalid recording key")
        with self.lock:
            path = self.root / name
            if path.resolve() != path:
                raise ValueError("Unexpected symlink")
            original = stamp(path)
            if name not in self.blobs or self.stamps[name] != original:
                return  # New or replaced on disk since the last checkpoint.
            if name not in self.hot:
                def blocks():
                    for digest in self.blobs[name]["chunks"]:
                        if not re.fullmatch("[a-f0-9]{64}", digest):
                            raise ValueError("Invalid chunk key")
                        block = self.bucket.get(digest)
                        if hashlib.sha256(block).hexdigest() != digest:
                            raise ValueError("Recording checksum mismatch")
                        yield block
                    if stamp(path) != original:
                        raise ValueError("Recording changed during restore")
                populate(path, self.blobs[name], blocks())
                self.stamps[name] = stamp(path)
            self.hot[name] = time.monotonic()

    def evict(self):
        with self.lock:
            for name, touched in list(self.hot.items()):
                if time.monotonic() - touched < 300:
                    continue
                path = self.root / name
                if path.is_file() and self.stamps[name] == stamp(path):
                    populate(path, self.blobs[name], None)
                    self.stamps[name] = stamp(path)
                del self.hot[name]

    def save_audio(self, name, before):
        if self.stamps.get(name) == before:
            return self.blobs[name]
        path = self.root / name
        digests = []
        with path.open("rb") as stream:
            header = stream.read(42)
            stream.seek(0)
            while block := stream.read(CHUNK):
                digest = hashlib.sha256(block).hexdigest()
                self.bucket.put(digest, block)
                digests.append(digest)
        if not digests or before != stamp(path):
            raise ValueError("Recording changed while uploading")
        return dict(chunks=digests, size=before[1], mtime=before[2], header=header.hex())

    def files(self):
        for path in self.root.glob("processing-rates-v1-*.json"):
            yield path
        for folder in (self.root / "songs").iterdir():
            if not re.fullmatch("[A-Za-z0-9_-]{1,96}", folder.name) or folder.is_symlink():
                continue
            for path in folder.iterdir():
                if (path.is_file() and not path.name.startswith((".", "_"))
                        and not path.name.endswith(".tmp")):
                    yield path

    def checkpoint(self):
        with self.lock:
            source = self.root / DB
            paths = {str(p.relative_to(self.root)): stamp(p) for p in self.files()}
            wal = self.root / (DB + "-wal")
            signature = (stamp(source), stamp(wal) if wal.exists() else None, paths)
            if signature == self.previous:
                return
            # Copy live WAL pages through SQLite. Avoid holding a read transaction
            # open during network I/O. Only publish after every chunk is durable.
            with tempfile.TemporaryDirectory() as tmp:
                snapshot = Path(tmp) / DB
                with closing(sqlite3.connect(f"file:{source}?mode=ro", uri=True)) as reader, \
                        closing(sqlite3.connect(snapshot)) as target:
                    reader.backup(target)
                blobs = {}
                data = io.BytesIO()
                with ZipFile(data, "w", compression=ZIP_DEFLATED, compresslevel=2) as archive:
                    archive.write(snapshot, DB)
                    for name, current in paths.items():
                        if BLOB.fullmatch(name):
                            blobs[name] = self.save_audio(name, current)
                        else:
                            archive.write(self.root / name, name)
                    archive.writestr("blobs.json", json.dumps(blobs))
            # A concurrent deletion/replacement invalidates this generation.
            if paths != {str(p.relative_to(self.root)): stamp(p) for p in self.files()}:
                raise ValueError("Library changed during checkpoint")
            self.etag = self.bucket.publish(data.getvalue(), self.etag)
            self.previous = signature
            self.hot = {name: self.hot.get(name, time.monotonic()) for name in blobs
                        if name in self.hot or self.stamps.get(name) != paths[name]}
            self.blobs = blobs
            self.stamps = {name: paths[name] for name in blobs}
