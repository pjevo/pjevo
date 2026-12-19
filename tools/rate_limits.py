"""Small, data-free rate limit messages shared by local worker processes."""

import math
import re
import time
from datetime import timezone
from email.utils import parsedate_to_datetime


def retry_after(value):
    """Retry-After can be a delay in seconds or an absolute HTTP date."""
    if not isinstance(value, str):
        return None
    value = value.strip()
    if re.fullmatch(r"[0-9]{1,18}", value):
        return int(value)
    try:
        date = parsedate_to_datetime(value)
        if date.tzinfo is None:
            date = date.replace(tzinfo=timezone.utc)
        return max(0, math.ceil(date.timestamp() - time.time()))
    except (ValueError, TypeError, OverflowError, OSError):
        return None


class RateLimited(Exception):
    """An incomplete lookup is neither a miss nor a completed repair."""

    def __init__(self, provider, seconds=None, *, known=False, also=()):
        super().__init__(provider)
        self.limit = {"provider": provider, "retryAfter": seconds}
        if known:
            self.limit["known"] = True
        self.also = also

    @classmethod
    def from_result(cls, result):
        primary = result["rateLimit"]
        return cls(
            primary["provider"],
            primary.get("retryAfter"),
            known=primary.get("known", False),
            also=result.get("rateLimits", [])[1:],
        )

    def result(self):
        result = {"rateLimit": self.limit}
        if self.also:
            result["rateLimits"] = [self.limit, *self.also]
        return result


def check_cooldown(body, provider):
    cooldowns = body.get("cooldowns")
    seconds = cooldowns.get(provider) if isinstance(cooldowns, dict) else None
    if type(seconds) in (float, int) and 0 < seconds <= 10**18:
        raise RateLimited(provider, math.ceil(seconds), known=True)


def check_status(provider, status, headers):
    if status == 429:
        value = (headers or {}).get("Retry-After") or (headers or {}).get("retry-after")
        raise RateLimited(provider, retry_after(value))
