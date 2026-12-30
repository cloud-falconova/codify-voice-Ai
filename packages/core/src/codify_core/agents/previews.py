"""Signed, expiring, single-use preview tokens for consequential agent actions.

A preview (publish or rollback) returns a token bound to the workspace, the acting principal, the
action, a hash of the normalised parameters and the state version the preview was computed from.
Executing the action requires ``confirm: true`` plus the token; the service re-checks the current
state, and the token's nonce is recorded in the same transaction as the action, so a token works
at most once. Tokens are HMAC-SHA256 signed with a key derived from the auth signing keys (kid
rotation applies).
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import secrets
import time
from dataclasses import dataclass
from typing import Any

from codify_core.errors import ConflictError
from codify_core.security.keys import Keyring

TTL_SECONDS = 600


class PreviewInvalidError(ConflictError):
    code = "preview_invalid"

    def __init__(self, why: str) -> None:
        super().__init__(f"Preview is no longer valid: {why}. Preview again.")


@dataclass(frozen=True)
class PreviewClaims:
    org: str
    actor: str
    action: str
    params: str
    expected: str
    exp: int
    nonce: str


def _b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _b64d(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def params_hash(params: dict[str, Any]) -> str:
    canonical = json.dumps(params, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(canonical.encode()).hexdigest()


class PreviewTokens:
    def __init__(self, keyring: Keyring, ttl_seconds: int = TTL_SECONDS) -> None:
        self._ring = keyring
        self._ttl = ttl_seconds

    def _mac(self, kid: str, body: str) -> str:
        return _b64e(hmac.new(self._ring.keys[kid], body.encode(), hashlib.sha256).digest())

    def issue(
        self,
        *,
        org: str,
        actor: str,
        action: str,
        params: dict[str, Any],
        expected: str,
        now: int | None = None,
    ) -> str:
        kid = self._ring.primary
        payload = {
            "v": 1,
            "kid": kid,
            "org": org,
            "actor": actor,
            "action": action,
            "params": params_hash(params),
            "expected": expected,
            "exp": (now if now is not None else int(time.time())) + self._ttl,
            "nonce": secrets.token_urlsafe(12),
        }
        body = _b64e(json.dumps(payload, separators=(",", ":")).encode())
        return f"{body}.{self._mac(kid, body)}"

    def verify(
        self,
        token: object,
        *,
        org: str,
        actor: str,
        action: str,
        params: dict[str, Any],
        now: int | None = None,
    ) -> PreviewClaims:
        """Check signature, binding and expiry. Single use is enforced by the caller's nonce insert."""
        if not isinstance(token, str) or token.count(".") != 1 or len(token) > 2000:
            raise PreviewInvalidError("missing token")
        body, sig = token.split(".")
        # Signature first (every configured key, so rotation never strands a fresh preview), then parse.
        if not any(hmac.compare_digest(sig, self._mac(kid, body)) for kid in self._ring.order):
            raise PreviewInvalidError("signature mismatch")
        try:
            p = json.loads(_b64d(body))
        except (ValueError, binascii.Error):
            raise PreviewInvalidError("malformed") from None
        if not isinstance(p, dict):
            raise PreviewInvalidError("malformed")
        try:
            claims = PreviewClaims(
                org=str(p["org"]),
                actor=str(p["actor"]),
                action=str(p["action"]),
                params=str(p["params"]),
                expected=str(p["expected"]),
                exp=int(p["exp"]),
                nonce=str(p["nonce"]),
            )
        except (KeyError, TypeError, ValueError):
            raise PreviewInvalidError("malformed") from None
        if claims.org != org or claims.actor != actor:
            raise PreviewInvalidError("issued to a different user or workspace")
        if claims.action != action:
            raise PreviewInvalidError("different action")
        if claims.params != params_hash(params):
            raise PreviewInvalidError("parameters changed")
        if claims.exp < (now if now is not None else int(time.time())):
            raise PreviewInvalidError("expired")
        return claims
