"""Envelope encryption for secrets at rest.

Each value gets a fresh 256-bit data key (DEK). The value is sealed with AES-256-GCM under the DEK
and caller-supplied associated data (binding the ciphertext to its owner and purpose, so a blob
copied to another row does not decrypt). The DEK is wrapped with the active key-encryption key
(KEK) from the keyring. Format: ``v1.<kid>.<wrapped dek>.<sealed value>`` (base64url parts).

Rotation without downtime:
1. Add the new KEK first in ``vault_keys`` and set ``vault_active_kid`` to it. Old blobs still open.
2. Run the re-wrap task: it re-wraps each DEK under the new KEK (values are not re-encrypted).
3. Add the old kid to ``vault_retired_kids``: blobs still under it are rejected from then on.

In production the KEK lives in a KMS/Vault; this class is the local implementation of that port.
"""

from __future__ import annotations

import os

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from codify_core.config import Settings
from codify_core.security.keys import Keyring, b64url_decode, b64url_encode, parse_keyring

VERSION = "v1"


class VaultError(Exception):
    pass


class VaultKeyRetiredError(VaultError):
    pass


class Vault:
    def __init__(self, keyring: Keyring, *, active: str | None = None, retired: frozenset[str] = frozenset()):
        self._keys = {k: v[:32] for k, v in keyring.keys.items()}
        self.active = active or keyring.primary
        if self.active not in self._keys:
            raise VaultError(f"active key {self.active!r} is not in the keyring")
        if self.active in retired:
            raise VaultError("the active key cannot be retired")
        self._retired = retired

    @classmethod
    def from_settings(cls, settings: Settings) -> Vault:
        ring = parse_keyring(
            settings.vault_keys.get_secret_value(),
            purpose="vault",
            allow_ephemeral=settings.env != "production",
        )
        retired = frozenset(k.strip() for k in settings.vault_retired_kids.split(",") if k.strip())
        return cls(ring, active=settings.vault_active_kid or None, retired=retired)

    def _kek(self, kid: str) -> AESGCM:
        if kid in self._retired:
            raise VaultKeyRetiredError(f"key {kid} is retired")
        key = self._keys.get(kid)
        if key is None:
            raise VaultError(f"unknown key {kid}")
        return AESGCM(key)

    @staticmethod
    def _wrap_aad(kid: str) -> bytes:
        return f"codify-dek:{VERSION}:{kid}".encode()

    def seal(self, plaintext: bytes, *, aad: str) -> str:
        dek = AESGCM.generate_key(bit_length=256)
        n1, n2 = os.urandom(12), os.urandom(12)
        wrapped = n1 + self._kek(self.active).encrypt(n1, dek, self._wrap_aad(self.active))
        sealed = n2 + AESGCM(dek).encrypt(n2, plaintext, aad.encode())
        return ".".join((VERSION, self.active, b64url_encode(wrapped), b64url_encode(sealed)))

    def _parts(self, blob: str) -> tuple[str, bytes, bytes]:
        try:
            version, kid, wrapped, sealed = blob.split(".")
            if version != VERSION:
                raise ValueError(version)
            w, v = b64url_decode(wrapped), b64url_decode(sealed)
        except ValueError as exc:
            raise VaultError("malformed blob") from exc
        # nonce (12) + 32-byte key + tag (16); nonce (12) + tag (16) + at least an empty value.
        if len(w) != 12 + 32 + 16 or len(v) < 12 + 16:
            raise VaultError("malformed blob")
        return kid, w, v

    def _unwrap(self, kid: str, wrapped: bytes) -> bytes:
        try:
            return self._kek(kid).decrypt(wrapped[:12], wrapped[12:], self._wrap_aad(kid))
        except InvalidTag as exc:
            raise VaultError("data key failed authentication") from exc

    def open(self, blob: str, *, aad: str) -> bytes:
        kid, wrapped, sealed = self._parts(blob)
        dek = self._unwrap(kid, wrapped)
        try:
            return AESGCM(dek).decrypt(sealed[:12], sealed[12:], aad.encode())
        except InvalidTag as exc:
            raise VaultError("value failed authentication") from exc

    @staticmethod
    def kid_of(blob: str) -> str:
        return blob.split(".", 2)[1] if blob.count(".") == 3 else ""

    def rewrap(self, blob: str) -> str:
        """Re-wrap the data key under the active KEK. The sealed value is unchanged."""
        kid, wrapped, sealed = self._parts(blob)
        if kid == self.active:
            return blob
        dek = self._unwrap(kid, wrapped)
        n1 = os.urandom(12)
        rewrapped = n1 + self._kek(self.active).encrypt(n1, dek, self._wrap_aad(self.active))
        return ".".join((VERSION, self.active, b64url_encode(rewrapped), b64url_encode(sealed)))
