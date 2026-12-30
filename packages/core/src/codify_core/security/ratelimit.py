"""Fixed-window rate limits in Redis. Keys are hashed so emails and IPs never sit in Redis in clear.

Fail closed: if Redis is unreachable, :meth:`RateLimiter.hit` raises
:class:`RateLimitUnavailableError` and auth endpoints answer 503 instead of running unthrottled.
"""

from __future__ import annotations

import hashlib
from typing import Any, Protocol

from codify_core.errors import DomainError


class RateLimitedError(DomainError):
    status = 429
    code = "rate_limited"

    def __init__(self, retry_after: int) -> None:
        super().__init__("Too many attempts. Please wait and try again.")
        self.retry_after = retry_after


class RateLimitUnavailableError(DomainError):
    status = 503
    code = "temporarily_unavailable"

    def __init__(self) -> None:
        super().__init__("This is temporarily unavailable. Please try again shortly.")


class _Redis(Protocol):
    def pipeline(self, transaction: bool = ...) -> Any: ...


class RateLimiter:
    def __init__(self, client: _Redis, *, namespace: str = "rl") -> None:
        self._r = client
        self._ns = namespace

    def _key(self, bucket: str, subject: str) -> str:
        h = hashlib.sha256(f"{bucket}\x00{subject}".encode()).hexdigest()[:32]
        return f"{self._ns}:{bucket}:{h}"

    def hit(self, bucket: str, subject: str, *, limit: int, window_seconds: int) -> None:
        """Count one attempt; raise RateLimitedError once the window's limit is exceeded."""
        key = self._key(bucket, subject)
        try:
            pipe = self._r.pipeline(transaction=True)
            pipe.incr(key)
            pipe.expire(key, window_seconds, nx=True)
            pipe.ttl(key)
            count, _, ttl = pipe.execute()
        except Exception as exc:
            raise RateLimitUnavailableError() from exc
        if int(count) > limit:
            raise RateLimitedError(max(int(ttl), 1))

    def reset(self, bucket: str, subject: str) -> None:
        try:
            pipe = self._r.pipeline(transaction=False)
            pipe.delete(self._key(bucket, subject))
            pipe.execute()
        except Exception:  # noqa: BLE001 - best effort; the window expires anyway
            return
