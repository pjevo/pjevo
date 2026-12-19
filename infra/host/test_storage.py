"""Cloud storage and restart checks on disposable files."""

from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from .storage import Library, DB


class MemoryBucket:
    def __init__(self):
        self.chunks = {}
        self.current = None
        self.etag = None
        self.reads = 0

    def get(self, digest):
        self.reads += 1
        return self.chunks[digest]

    def put(self, digest, block):
        self.chunks[digest] = block

    def load(self):
        return self.current, self.etag

    def publish(self, data, etag):
        if etag != self.etag:
            raise OSError("Stale writer")
        self.etag = (self.etag or 0) + 1
        self.current = data
        return self.etag


class Checkpoint(unittest.TestCase):
    def new(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        result = Library(root, self.bucket)
        result.restore()
        return result

    def setUp(self):
        self.bucket = MemoryBucket()
        self.original = self.new()
        self.db = self.enterContext(closing(sqlite3.connect(self.original.root / DB)))
        self.db.executescript("PRAGMA journal_mode=WAL; CREATE TABLE test(x); INSERT INTO test VALUES(1);")
        self.song = self.original.root / "songs/one"
        self.song.mkdir(parents=True)
        (self.song / "lead.flac").write_bytes(b"fLaC" * 100)
        (self.song / "source").write_bytes(b"source" * 100)
        (self.song / "catalog-timing.json").write_text("{}")
        (self.song / "_decoded.wav").write_bytes(b"scratch")
        (self.original.root / "processing-rates-v1-123.json").write_text("[]")
        with patch("infra.host.storage.CHUNK", 100):
            self.original.checkpoint()

    def test_wal_restore_and_eviction(self):
        new = self.new()
        with closing(sqlite3.connect(new.root / DB)) as db:
            self.assertEqual(db.execute("SELECT * FROM test").fetchall(), [(1,)])
        self.assertEqual(self.bucket.reads, 0)
        self.assertFalse((new.root / "songs/one/_decoded.wav").exists())
        self.assertEqual((new.root / "processing-rates-v1-123.json").read_text(), "[]")
        self.assertEqual((new.root / "songs/one/catalog-timing.json").read_text(), "{}")
        for file in ("source", "lead.flac"):
            name = "songs/one/" + file
            target, original = new.root / name, self.song / file
            self.assertEqual(target.stat().st_size, original.stat().st_size)
            self.assertEqual(target.stat().st_mtime_ns, original.stat().st_mtime_ns)
            self.assertEqual(target.read_bytes()[:42], original.read_bytes()[:42])
            new.hydrate(name)
            self.assertEqual(target.read_bytes(), original.read_bytes())
            with target.open("rb") as old:
                new.hot[name] -= 301
                new.evict()
                self.assertEqual(old.read(), original.read_bytes())
            new.checkpoint()
            new.hydrate(name)
            self.assertEqual(target.read_bytes(), original.read_bytes())

    def test_bad_chunks_stale_hosts_and_path_traversal(self):
        stale = self.new()
        active = self.new()
        active.checkpoint()
        with self.assertRaises(OSError):
            stale.checkpoint()
        with self.assertRaises(ValueError):
            active.hydrate("songs/../library.sqlite3")
        name = "songs/one/lead.flac"
        previous = (active.root / name).read_bytes()
        with patch.object(self.bucket, "get", return_value=b"corruption"):
            with self.assertRaises(ValueError):
                active.hydrate(name)
        self.assertEqual((active.root / name).read_bytes(), previous)

    def test_interrupted_upload_never_replaces_checkpoint(self):
        previous = self.bucket.current
        (self.song / "source").write_bytes(b"replacement")
        with patch.object(self.bucket, "put", side_effect=OSError):
            with self.assertRaises(OSError):
                self.original.checkpoint()
        self.assertEqual(self.bucket.current, previous)
        self.original.checkpoint()
        restored = self.new()
        restored.hydrate("songs/one/source")
        self.assertEqual((restored.root / "songs/one/source").read_bytes(), b"replacement")
