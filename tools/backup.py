"""Create a private, uncompressed library archive without overwriting existing files."""

import argparse
import json
import os
import re
import sqlite3
import tempfile
import zipfile
from contextlib import closing
from datetime import datetime
from pathlib import Path


def backup(root, target):
    db = root / "library.sqlite3"
    songs = root / "songs"
    if not db.is_file() or not songs.is_dir() or songs.is_symlink():
        raise ValueError(f"No Pjevo library at {root}")
    if target.is_relative_to(root):
        raise ValueError("Choose a backup location outside the active library")
    if target.exists():
        raise FileExistsError(f"Will not overwrite {target}")
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as temp:
        snapshot = Path(temp) / "library.sqlite3"
        with (
            closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as src,
            closing(sqlite3.connect(snapshot)) as dest,
        ):
            version = src.execute("PRAGMA data_version").fetchone()
            src.backup(dest)
            if dest.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise ValueError("SQLite integrity check failed")
            if (
                dest.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='repairs'"
                ).fetchone()
                and dest.execute(
                    "SELECT 1 FROM repairs WHERE status IN ('queued','processing') LIMIT 1"
                ).fetchone()
            ):
                raise ValueError(
                    "Wait until all song repairs have finished and try again."
                )
            items = dest.execute("SELECT id, body FROM songs ORDER BY id").fetchall()
            dest.execute("PRAGMA journal_mode=DELETE")
            dest.close()
            temp_zip = Path(temp) / "archive.zip"
            with zipfile.ZipFile(temp_zip, "x") as archive:
                archive.write(snapshot, "data/library.sqlite3")
                for key, raw in items:
                    record = json.loads(raw)
                    if record["status"] == "processing":
                        raise ValueError(
                            "Wait until all processing has finished and try again."
                        )
                    if not re.fullmatch(r"[a-zA-Z0-9_-]+", key):
                        raise ValueError("Unexpected library ID")
                    folder = songs / key
                    if folder.is_symlink():
                        raise ValueError(f"Unexpected symlink for {key}")
                    paths = [] if not folder.exists() else sorted(folder.iterdir())
                    names = {
                        p.name for p in paths if not p.is_symlink() and p.is_file()
                    }
                    if record["status"] == "ready":
                        for url in record["audio"].values():
                            if Path(url).name not in names:
                                raise ValueError(f"Missing audio file for {key}")
                    for path in paths:
                        if path.name in names:
                            archive.write(path, "data/songs/" + key + "/" + path.name)
            if version != src.execute("PRAGMA data_version").fetchone():
                raise ValueError("Library changed during backup. Try again while idle.")
        with zipfile.ZipFile(temp_zip) as archive:
            corrupt = archive.testzip()
            if corrupt:
                raise ValueError(f"Archive integrity check failed for {corrupt}")
        temp_zip.chmod(0o600)
        os.link(temp_zip, target)
    print(f"Verified backup of {len(items)} library entries at {target}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "archive",
        nargs="?",
        type=Path,
        default=Path("backups") / datetime.now().strftime("pjevo-%Y-%m-%d-%H%M%S.zip"),
    )
    args = parser.parse_args()
    try:
        backup(
            Path(os.environ.get("PJEVO_DATA", "data")).resolve(),
            args.archive.expanduser().resolve(),
        )
    except (OSError, sqlite3.Error, ValueError, zipfile.BadZipFile) as error:
        raise SystemExit(f"Backup failed. {error}")
