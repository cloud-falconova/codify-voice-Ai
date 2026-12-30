"""Fixed-window rate limits in Redis. Subjects (emails, IPs, user ids) are keyed with HMAC under a
server secret, so Redis never holds them in clear and its keys cannot be matched offline.

Fail closed: if Redis is unreachable, :meth:`RateLimiter.hit` raises
:class:`RateLimitUnavailableError` and auth endpoints answer 503 instead of running unthrottled.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
import uuid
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
    def __init__(self, client: _Redis, *, secret: bytes | None = None, namespace: str = "rl") -> None:
        """``secret`` must be shared by every process that enforces the same limits. Without it a
        random per-process secret is used (development and tests)."""
        self._r = client
        self._ns = namespace
        self._secret = secret or secrets.token_bytes(32)

    def _key(self, bucket: str, subject: str) -> str:
        h = hmac.new(self._secret, f"{bucket}\x00{subject}".encode(), hashlib.sha256).hexdigest()[:32]
        return f"{self._ns}:{bucket}:{h}"

    def hit(self, bucket: str, subject: str, *, limit: int, window_seconds: int) -> None:
        """Count one attempt for a sensitive subject (email, IP); raise once over the limit."""
        self._count(self._key(bucket, subject), limit, window_seconds)

    def hit_id(self, bucket: str, ident: uuid.UUID, *, limit: int, window_seconds: int) -> None:
        """Same, for an opaque internal id (not sensitive, so it is used as is)."""
        self._count(f"{self._ns}:{bucket}:id:{ident}", limit, window_seconds)

    def _count(self, key: str, limit: int, window_seconds: int) -> None:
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


def limiter_secret(signing_keys: str) -> bytes | None:
    """Derive the shared rate-limit key from the configured signing keyring (first key)."""
    first = signing_keys.split(";", 1)[0].strip()
    if not first:
        return None
    return hmac.new(first.encode(), b"codify-rate-limit-v1", hashlib.sha256).digest()
