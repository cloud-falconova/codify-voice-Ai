"""Argon2id password hashing (RFC 9106 parameters via argon2-cffi defaults) and password policy."""

from __future__ import annotations

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError

_hasher = PasswordHasher()  # Argon2id, t=3, m=64 MiB, p=4
# Verified against when the account does not exist, so both paths cost one Argon2 verification.
_DUMMY_HASH = _hasher.hash("codify-dummy-password-for-timing-equalisation")

MIN_LENGTH = 12
MAX_LENGTH = 128
_COMMON = frozenset(
    {
        "password1234",
        "passwordpassword",
        "123456789012",
        "qwertyuiopas",
        "letmein12345",
        "welcome12345",
        "codifyvoice1",
        "iloveyou1234",
        "adminadmin12",
        "changeme1234",
    }
)


def policy_error(password: str, *, email: str = "") -> str | None:
    """Return a user-facing problem with the password, or None when acceptable."""
    if len(password) < MIN_LENGTH:
        return f"Use at least {MIN_LENGTH} characters."
    if len(password) > MAX_LENGTH:
        return f"Use at most {MAX_LENGTH} characters."
    lowered = password.lower()
    if lowered in _COMMON or len(set(password)) < 5:
        return "This password is too easy to guess."
    local = email.split("@", 1)[0].lower()
    if len(local) >= 4 and local in lowered:
        return "Don't include your email address in the password."
    return None


def hash_password(password: str) -> str:
    return _hasher.hash(password)


def verify_password(stored_hash: str | None, password: str) -> bool:
    """Constant-work verification: an unknown account still costs one Argon2 verification."""
    try:
        return _hasher.verify(stored_hash or _DUMMY_HASH, password) and stored_hash is not None
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False


def needs_rehash(stored_hash: str) -> bool:
    return _hasher.check_needs_rehash(stored_hash)
