"""Long-lived MusicBrainz client. One NDJSON request and reply per line."""

import argparse
import http.client
import json
import math
import os
import sys
import time
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlencode

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from tools.musicbrainz.catalog import match
from tools.rate_limits import retry_after


USER_AGENT = "Pjevo/1.0 ( https://github.com/pjevo/pjevo )"
MAX_RESPONSE = 2_000_000
MAX_REQUEST = 16_384


class Busy(Exception):
    pass


class Client:
    """All requests, including manual choices, share a single serial queue."""

    def __init__(self):
        self.next_request = self.cooldown = 0

    def get(self, resource, **params):
        if os.getenv("PJEVO_OFFLINE") == "1":
            raise OSError("offline")
        path = "/ws/2/" + resource + "?" + urlencode({"fmt": "json", **params})
        # Bound both memory and staleness. Cache bytes, not expanded objects.
        return json.loads(self._fetch(path, int(time.monotonic() // 86400)))

    @lru_cache(maxsize=32)
    def _fetch(self, path, day):
        now = time.monotonic()
        if self.cooldown > now:
            raise Busy(math.ceil(self.cooldown - now))
        if self.next_request > now:
            time.sleep(self.next_request - now)
        conn = http.client.HTTPSConnection("musicbrainz.org", timeout=5)
        self.next_request = time.monotonic() + 1.05
        try:
            conn.request("GET", path, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
            with conn.getresponse() as response:
                if response.status in (429, 503):
                    wait = retry_after(response.getheader("Retry-After"))
                    delay = max(1, wait) if wait is not None else 60
                    self.cooldown = time.monotonic() + delay
                    raise Busy(delay)
                if response.status == 404:
                    return b"{}"
                if response.status != 200:
                    raise OSError("upstream status")
                body = response.read(MAX_RESPONSE + 1)
                if len(body) > MAX_RESPONSE:
                    raise OSError("upstream payload")
                try:
                    data = json.loads(body)
                except ValueError as exc:
                    raise OSError("upstream payload") from exc
                if not isinstance(data, dict) or data.get("error"):
                    raise OSError("upstream payload")
                if path.startswith("/ws/2/recording?") and not isinstance(data.get("recordings"), list):
                    raise OSError("upstream search")
                return body
        finally:
            conn.close()


def serve(source, output):
    client = Client()
    while line := source.readline(MAX_REQUEST + 1):
        try:
            if len(line) > MAX_REQUEST:
                while line and not line.endswith(b"\n"):
                    line = source.readline(MAX_REQUEST + 1)
                raise ValueError
            result = match(json.loads(line), client.get)
        except Busy as exc:
            result = {"error": "rate_limited", "retryAfter": exc.args[0]}
        except ValueError:
            result = {"error": "invalid_request"}
        except (OSError, http.client.HTTPException, RecursionError):
            result = {"error": "unavailable"}
        print(json.dumps(result, separators=(",", ":"), ensure_ascii=False), file=output, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stdio", action="store_true", required=True)
    parser.parse_args()
    serve(sys.stdin.buffer, sys.stdout)
