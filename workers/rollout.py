"""Retire only proven predecessors of the standalone Mac installation."""

import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import stat
from tempfile import NamedTemporaryFile

from workers import acquisition


REVISION = re.compile("[0-9a-f]{40}")
BACKUP = re.compile(r"before-(?:(opus|instrumental|provider)-)?([0-9a-f]{10,40})")


def _lock_file(path):
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    return os.fdopen(fd, "rb")


def _private_dir(path):
    info = path.lstat()
    return (stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()
            and not info.st_mode & 0o077 and path.resolve() == path)


def _read(path):
    info = path.lstat()
    if not (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and info.st_size <= 65536 and not info.st_mode & 0o022):
        raise ValueError("Invalid rollout metadata")
    return path.read_text().strip()


def _version(base, argv):
    """Derive a single managed version from the local command, never the job."""
    versions = set()
    for arg in argv:
        path = Path(arg)
        if path.is_relative_to(base):
            parts = path.relative_to(base).parts
            if len(parts) < 2 or not REVISION.fullmatch(parts[0]) or ".." in parts:
                return None
            versions.add(parts[0])
    return versions.pop() if len(versions) == 1 else None


def _referenced(path, commands):
    # A virtualenv interpreter may resolve outside the installation. Protect
    # both the configured path and its target, including cross-provider uses.
    for argv in commands.values():
        for arg in argv:
            p = Path(arg)
            if p.is_absolute() and (Path(os.path.normpath(p)).is_relative_to(path)
                                    or p.resolve().is_relative_to(path)):
                return True
    return False


def _code_backup(path):
    if not (path / "REVISION").is_file():
        return None
    previous = _read(path / "REVISION")
    if not REVISION.fullmatch(previous):
        return None
    # Historical snapshots are flat native.py or subsets of workers/ and tools/.
    has_code = False
    for entry in path.rglob("*"):
        rel = entry.relative_to(path)
        if entry.is_symlink() or entry.lstat().st_uid != os.getuid():
            return None
        if rel.as_posix() == "REVISION":
            continue
        if rel.as_posix() == "native.py" and entry.is_file():
            has_code = True
            continue
        if rel.parts[0] not in ("tools", "workers"):
            return None
        if len(rel.parts) == 1 and entry.is_dir():
            continue
        if (len(rel.parts) != 2 or entry.suffix != ".py" or not entry.is_file()
                or not (path.parent.parent / rel).is_file()):
            return None
        has_code = True
    return previous if has_code else None


class Rollout:
    def __init__(self, root):
        self.root = root
        if not _private_dir(root):
            raise ValueError("Invalid processor directory")
        # Pin the installation before reading the configuration used by jobs.
        self.lock = _lock_file(root / ".rollout.lock")
        try:
            fcntl.flock(self.lock, fcntl.LOCK_SH)
            self._snapshot()
        except Exception:
            self.lock.close()
            raise

    def _snapshot(self):
        self.commands = acquisition.commands()
        self.revision = _read(self.root / "REVISION")
        if not REVISION.fullmatch(self.revision):
            raise ValueError("Invalid processor installation")
        backups = self.root / "backups"
        self.snapshots = {}
        if backups.exists() and _private_dir(backups):
            for path in backups.iterdir():
                match = BACKUP.fullmatch(path.name)
                if match and _private_dir(path):
                    self.snapshots[path] = (match.groups(), path.stat())
        self.checked = set()

    def _chain(self, current, previous, *, provider=False):
        # A failed rollout may leave a chain of snapshots. Follow only the
        # chain ending at this healthy release, oldest first for safe retries.
        chain = []
        pending = [current]
        seen = {current}
        while pending:
            revision = pending.pop()
            for path, ((label, prefix), original) in self.snapshots.items():
                if (label == "provider") != provider or not revision.startswith(prefix):
                    continue
                try:
                    info = path.lstat()
                    if (not _private_dir(path) or not os.path.samestat(original, info)
                            or original.st_ctime_ns != info.st_ctime_ns
                            or _referenced(path, self.commands)):
                        continue
                    prior = previous(path)
                except (OSError, ValueError, RuntimeError):
                    continue  # Malformed or changed backups are never candidates.
                if prior and prior not in seen:
                    seen.add(prior)
                    pending.append(prior)
                    chain.append((path, prior))
        return reversed(chain)

    def _provider(self, key):
        # key must be an operator-configured ID validated by acquisition.commands.
        argv = self.commands[key]
        base = self.root / "providers" / key
        current = _version(base, argv)
        if not current or not _private_dir(base) or not _private_dir(base / current):
            return
        # Remember only a revision, never the command or its credentials.
        record = base / ".last-good"
        old = {_read(record)} if record.exists() else set()

        def predecessor(path):
            config = path / "acquisition.json"
            if set(path.iterdir()) != {config}:
                return None
            prior = json.loads(_read(config))
            if (not isinstance(prior, dict) or key not in prior
                    or prior | {key: argv} != self.commands):
                return None
            if not isinstance(prior[key], list) or not all(isinstance(a, str) for a in prior[key]):
                return None
            return _version(base, prior[key])

        backups = list(self._chain(current, predecessor, provider=True))
        old.update(previous for _, previous in backups)
        removable = []
        for version in old - {current}:
            if not REVISION.fullmatch(version):
                return
            path = base / version
            if not path.exists():
                continue
            if (not _private_dir(path) or _referenced(path, self.commands)
                    or any(p.name not in {"bin", "env", "worker", "tools"}
                           or p.is_symlink() or not p.is_dir() for p in path.iterdir())):
                return
            removable.append(path)
        for path in removable:
            shutil.rmtree(path)
        if old != {current}:
            file = NamedTemporaryFile(dir=base, delete=False)
            try:
                with file:
                    file.write((current + "\n").encode())
                Path(file.name).replace(record)
            finally:
                Path(file.name).unlink(missing_ok=True)
        for path, _ in backups:
            shutil.rmtree(path)
        if removable or backups:
            print(f"Retired {len(removable)} provider versions and {len(backups)} backups", flush=True)

    def published(self, provider=None):
        if provider in self.checked:
            return
        try:
            # flock upgrades can briefly drop a shared lock. Serialize them
            # so two publishers cannot both relinquish their pins at once.
            with _lock_file(self.root / ".rollout.guard") as guard:
                fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
                try:
                    fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self._retire(provider)
                finally:
                    fcntl.flock(self.lock, fcntl.LOCK_SH)
        except (OSError, ValueError, TypeError, RuntimeError) as error:
            print("Rollout cleanup deferred:", type(error).__name__, flush=True)

    def _retire(self, provider):
        if (_read(self.root / "REVISION") != self.revision
                or acquisition.commands() != self.commands):
            return
        if None not in self.checked:
            backups = list(self._chain(self.revision, _code_backup))
            for path, _ in backups:
                shutil.rmtree(path)
            if backups:
                print(f"Retired {len(backups)} processor backups", flush=True)
            self.checked.add(None)
        if provider in self.commands:
            self._provider(provider)
            self.checked.add(provider)


def installed():
    root = Path.home() / "Library/Application Support/Pjevo Processor"
    if Path(__file__).absolute() != root / "workers/rollout.py":
        return None
    try:
        return Rollout(root)
    except (OSError, ValueError, RuntimeError) as error:
        print("Rollout cleanup disabled:", type(error).__name__, flush=True)
        return None
