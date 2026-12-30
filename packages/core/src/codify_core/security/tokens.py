"""Signed short-lived tokens (JWT, HS256, explicit algorithm, kid rotation) and opaque secrets.

Access tokens live 5 minutes and are bound to user, session and active org. MFA challenge tokens
live 5 minutes and only prove the password step. Opaque secrets (refresh tokens, reset tokens,
invitation tokens, API keys) carry 256 bits of randomness and are stored only as SHA-256 digests.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
import time
import uuid
from dataclasses import dataclass
from typing import Any, Literal

import jwt

from codify_core.security.keys import Keyring

ISSUER = "codify-api"
Purpose = Literal["access", "mfa_challenge"]
_AUDIENCE: dict[Purpose, str] = {"access": "codify-api", "mfa_challenge": "codify-mfa"}


class InvalidTokenError(Exception):
    pass


@dataclass(frozen=True)
class AccessClaims:
    user_id: uuid.UUID
    session_id: uuid.UUID
    org_id: uuid.UUID
    expires_at: int


class TokenSigner:
    def __init__(self, keyring: Keyring) -> None:
        self._ring = keyring

    def _sign(self, purpose: Purpose, claims: dict[str, Any], ttl: int) -> str:
        now = int(time.time())
        payload = {
            **claims,
            "iss": ISSUER,
            "aud": _AUDIENCE[purpose],
            "typ": purpose,
            "iat": now,
            "nbf": now - 5,
            "exp": now + ttl,
            "jti": uuid.uuid4().hex,
        }
        kid = self._ring.primary
        return jwt.encode(payload, self._ring.keys[kid], algorithm="HS256", headers={"kid": kid})

    def _verify(self, purpose: Purpose, token: str) -> dict[str, Any]:
        try:
            kid = jwt.get_unverified_header(token).get("kid")
            key = self._ring.keys.get(kid) if isinstance(kid, str) else None
            if key is None:
                raise InvalidTokenError("unknown key")
            claims: dict[str, Any] = jwt.decode(
                token,
                key,
                algorithms=["HS256"],
                audience=_AUDIENCE[purpose],
                issuer=ISSUER,
                options={"require": ["exp", "iat", "sub", "typ", "aud", "iss"]},
                leeway=5,
            )
        except jwt.PyJWTError as exc:
            raise InvalidTokenError(type(exc).__name__) from exc
        if claims.get("typ") != purpose:
            raise InvalidTokenError("wrong token type")
        return claims

    def access_token(self, *, user_id: uuid.UUID, session_id: uuid.UUID, org_id: uuid.UUID, ttl: int) -> str:
        return self._sign("access", {"sub": str(user_id), "sid": str(session_id), "org": str(org_id)}, ttl)

    def verify_access(self, token: str) -> AccessClaims:
        c = self._verify("access", token)
        try:
            return AccessClaims(uuid.UUID(c["sub"]), uuid.UUID(c["sid"]), uuid.UUID(c["org"]), int(c["exp"]))
        except (KeyError, ValueError, TypeError) as exc:
            raise InvalidTokenError("malformed claims") from exc

    def subkeys(self, label: str) -> Keyring:
        """Purpose-bound keys derived from the signing keys (HMAC-SHA256 of the label), with the same
        key ids and order, so other signed artefacts rotate together with the auth keys."""
        return Keyring(
            {kid: hmac.new(k, label.encode(), hashlib.sha256).digest() for kid, k in self._ring.keys.items()},
            self._ring.order,
        )

    def mfa_challenge(self, *, user_id: uuid.UUID, ttl: int = 300) -> str:
        return self._sign("mfa_challenge", {"sub": str(user_id)}, ttl)

    def verify_mfa_challenge(self, token: str) -> tuple[uuid.UUID, str]:
        """Returns the user id and the token's unique id (used to make the challenge single-use)."""
        c = self._verify("mfa_challenge", token)
        try:
            return uuid.UUID(c["sub"]), str(c["jti"])
        except (KeyError, ValueError, TypeError) as exc:
            raise InvalidTokenError("malformed claims") from exc


def new_secret(prefix: str) -> str:
    return f"{prefix}_{secrets.token_urlsafe(32)}"


def digest(secret: str) -> str:
    return hashlib.sha256(secret.encode()).hexdigest()
