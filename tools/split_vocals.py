"""Create optional, regenerable layers and timed parts from an existing local mix."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys

if __package__:
    from .singers import analyze
    from .vocal_doubles import split_doubles
else:
    from singers import analyze
    from vocal_doubles import split_doubles


def main(lead, backing, output):
    if not output.is_dir() or any(output.iterdir()):
        raise ValueError("An empty output directory is required.")
    # Both branches read immutable stems. Join before publishing any timeline.
    with ThreadPoolExecutor(max_workers=1) as pool:
        doubles = pool.submit(split_doubles, lead, backing, output)
        singers = analyze(lead, backing)
        doubles.result()
    if singers:
        (output / "singers.json").write_text(
            json.dumps(singers, allow_nan=False), encoding="utf-8"
        )


if __name__ == "__main__":
    main(*(Path(p) for p in sys.argv[1:]))
