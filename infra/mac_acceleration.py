"""Enable automatic device selection on an existing background Mac processor."""

import os
from pathlib import Path
import plistlib
from tempfile import NamedTemporaryFile


LABEL = "com.pjevo.processor"
DEVICES = ("PJEVO_ACCELERATOR", "PJEVO_SINGER_DEVICE", "PJEVO_WHISPER_DEVICE")


def configure(path: Path) -> bool:
    if path.is_symlink() or not path.is_file() or path.stat().st_uid != os.getuid():
        raise ValueError("Expected an owned processor LaunchAgent file")
    original = path.read_bytes()
    agent = plistlib.loads(original)
    if agent.get("Label") != LABEL or agent.get("ProcessType") != "Background":
        raise ValueError("Expected the Pjevo background processor LaunchAgent")
    env = agent.setdefault("EnvironmentVariables", {})
    if all(env.get(key) == "auto" for key in DEVICES):
        return False
    env.update(dict.fromkeys(DEVICES, "auto"))
    # Keep private settings out of logs and replace the plist atomically.
    file = NamedTemporaryFile(dir=path.parent, delete=False)
    temp = Path(file.name)
    try:
        with file:
            plistlib.dump(agent, file, sort_keys=False)
        if path.read_bytes() != original:
            raise RuntimeError("LaunchAgent changed during update")
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)
    return True


if __name__ == "__main__":
    changed = configure(Path.home() / "Library/LaunchAgents" / (LABEL + ".plist"))
    if changed:
        print("Updated processor configuration. Reload the LaunchAgent when idle.")
    else:
        print("Automatic device selection already configured.")
