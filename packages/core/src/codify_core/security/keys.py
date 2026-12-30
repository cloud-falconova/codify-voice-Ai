"""Parsing of keyrings supplied through configuration.

Format: ``kid=base64url;kid2=base64url``. Key ids are short labels (``[a-z0-9-]{1,32}``); keys are
at least 32 random bytes. Outside production an empty value yields one random, process-local key
so tests and first runs work; production refuses to start without configured keys (see Settings).
"""

from __future__ import annotations

import base64
import logging
import re
import secrets
from dataclasses import dataclass

log = logging.getLogger("codify.security")

_KID = re.compile(r"^[a-z0-9-]{1,32}$")


class KeyConfigError(ValueError):
    pass


@dataclass(frozen=True)
class Keyring:
    keys: dict[str, bytes]
    order: tuple[str, ...]

    @property
    def primary(self) -> str:
        return self.order[0]


def b64url_decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def parse_keyring(value: str, *, purpose: str, allow_ephemeral: bool) -> Keyring:
    value = value.strip()
    if not value:
        if not allow_ephemeral:
            raise KeyConfigError(f"{purpose}: no keys configured")
        log.warning("using an ephemeral process-local key", extra={"fields": {"purpose": purpose}})
        return Keyring({"ephemeral": secrets.token_bytes(32)}, ("ephemeral",))
    keys: dict[str, bytes] = {}
    order: list[str] = []
    for part in value.split(";"):
        kid, sep, encoded = part.strip().partition("=")
        if not sep or not _KID.match(kid):
            raise KeyConfigError(f"{purpose}: malformed entry (expected kid=base64url)")
        if kid in keys:
            raise KeyConfigError(f"{purpose}: duplicate key id {kid}")
        try:
            raw = b64url_decode(encoded.strip())
        except ValueError as exc:
            raise KeyConfigError(f"{purpose}: key {kid} is not base64url") from exc
        if len(raw) < 32:
            raise KeyConfigError(f"{purpose}: key {kid} must be at least 32 bytes")
        keys[kid] = raw
        order.append(kid)
    return Keyring(keys, tuple(order))
