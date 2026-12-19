"""Short-lived processor workspaces shared by the Mac agent and the backfill."""

from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import shutil
import stat
import tempfile


LEASE = ".pjevo-scratch-v1"


def discard(path):
    """Release a large intermediate early. Workspace teardown will retry."""
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _remove(root):
    # Keep the lease until all audio is gone. A partial cleanup is retryable
    # and must not turn a successfully published recording into a failed job.
    try:
        work = root / "work"
        if work.exists():
            shutil.rmtree(work)
        (root / LEASE).unlink(missing_ok=True)
        root.rmdir()
    except OSError as error:
        print("Scratch cleanup deferred:", type(error).__name__, flush=True)


@contextmanager
def workspace():
    root = Path(tempfile.mkdtemp(prefix="pjevo-model-"))
    try:
        lease = (root / LEASE).open("xb")
    except OSError:
        root.rmdir()
        raise
    with lease:
        try:
            fcntl.flock(lease, fcntl.LOCK_EX)
            # Only publish the marker once locked, before creating any audio.
            lease.write(root.name.encode())
            lease.flush()
            work = root / "work"
            work.mkdir(mode=0o700)
            yield work
        finally:
            _remove(root)


def _recover(root):
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        return
    marker = root / LEASE
    fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as lease:
        meta = os.fstat(fd)
        if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_nlink != 1:
            return
        if lease.read(256) != os.fsencode(root.name):
            return
        # An active job owns this lock for its whole lifetime, even during
        # long inference or slow transfers. Process exit releases it.
        fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if os.path.samestat(meta, marker.lstat()) and os.path.samestat(info, root.lstat()):
            _remove(root)


def recover():
    with os.scandir(tempfile.gettempdir()) as entries:
        for entry in entries:
            if entry.name.startswith("pjevo-model-"):
                try:
                    _recover(Path(entry.path))
                except (FileNotFoundError, BlockingIOError):
                    pass  # Unmarked, already removed or still running.
                except OSError as error:
                    print("Scratch check skipped:", type(error).__name__, flush=True)


def require_space(gib):
    if shutil.disk_usage(tempfile.gettempdir()).free < gib * 1024**3:
        raise OSError("Insufficient scratch space")
