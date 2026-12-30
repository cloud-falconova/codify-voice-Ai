"""Security primitives without services: TOTP, tokens, vault, passwords, RBAC, egress, keyrings."""

from __future__ import annotations

import base64
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import jwt
import pytest

from codify_core.identity.rbac import ForbiddenError, Principal, can, key_role, require
from codify_core.security import egress, passwords, totp
from codify_core.security.keys import KeyConfigError, Keyring, b64url_encode, parse_keyring
from codify_core.security.tokens import InvalidTokenError, TokenSigner
from codify_core.security.vault import Vault, VaultError, VaultKeyRetiredError

RFC_SECRET = base64.b32encode(b"12345678901234567890").decode()


@pytest.mark.parametrize(
    ("t", "code"), [(59, "287082"), (1111111109, "081804"), (1234567890, "005924"), (2000000000, "279037")]
)
def test_totp_matches_rfc6238_sha1_vectors(t: int, code: str) -> None:
    assert totp.code_at(RFC_SECRET, t // 30) == code
    assert totp.match_step(RFC_SECRET, code, now=t) == t // 30


def test_totp_window_and_rejections() -> None:
    secret = totp.new_secret()
    now = 1_700_000_000.0
    step = totp.current_step(now)
    assert totp.match_step(secret, totp.code_at(secret, step - 1), now=now) == step - 1
    assert totp.match_step(secret, totp.code_at(secret, step + 1), now=now) == step + 1
    assert totp.match_step(secret, totp.code_at(secret, step + 3), now=now) is None
    assert totp.match_step(secret, "12345", now=now) is None
    assert totp.match_step(secret, "abcdef", now=now) is None
    uri = totp.provisioning_uri(secret, account="a@b.co")
    assert uri.startswith("otpauth://totp/Codify%20Voice%3Aa%40b.co?") and f"secret={secret}" in uri


def test_recovery_codes_are_unique_and_normalised() -> None:
    codes = totp.new_recovery_codes()
    assert len(codes) == len(set(codes)) == 10
    assert all(len(c) == 11 and c[5] == "-" for c in codes)
    assert totp.normalise_recovery_code(codes[0].upper().replace("-", " ")) == codes[0]


def _ring(*kids: str) -> Keyring:
    return Keyring({k: (k * 32).encode()[:32] for k in kids}, kids)


def test_access_tokens_roundtrip_and_reject_tampering() -> None:
    signer = TokenSigner(_ring("k1"))
    u, sid, org = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    tok = signer.access_token(user_id=u, session_id=sid, org_id=org, ttl=60)
    c = signer.verify_access(tok)
    assert (c.user_id, c.session_id, c.org_id) == (u, sid, org)
    with pytest.raises(InvalidTokenError):
        signer.verify_access(tok[:-2] + ("A" if tok[-2] != "A" else "B") + tok[-1])
    # An MFA challenge token is never accepted as an access token, and vice versa.
    with pytest.raises(InvalidTokenError):
        signer.verify_access(signer.mfa_challenge(user_id=u))
    with pytest.raises(InvalidTokenError):
        signer.verify_mfa_challenge(tok)
    # alg=none and foreign keys are rejected.
    claims = jwt.decode(tok, options={"verify_signature": False})
    unsigned = jwt.encode(claims, key="", algorithm="none", headers={"kid": "k1"})
    with pytest.raises(InvalidTokenError):
        signer.verify_access(unsigned)
    with pytest.raises(InvalidTokenError):
        TokenSigner(_ring("k2")).verify_access(tok)


def test_access_tokens_expire() -> None:
    signer = TokenSigner(_ring("k1"))
    tok = signer.access_token(user_id=uuid.uuid4(), session_id=uuid.uuid4(), org_id=uuid.uuid4(), ttl=-30)
    with pytest.raises(InvalidTokenError):
        signer.verify_access(tok)


def test_signing_key_rotation_grace_window() -> None:
    old = TokenSigner(_ring("k1"))
    tok = old.access_token(user_id=uuid.uuid4(), session_id=uuid.uuid4(), org_id=uuid.uuid4(), ttl=60)
    both = TokenSigner(_ring("k2", "k1"))
    both.verify_access(tok)  # still valid during the grace window
    assert (
        jwt.get_unverified_header(
            both.access_token(user_id=uuid.uuid4(), session_id=uuid.uuid4(), org_id=uuid.uuid4(), ttl=60)
        )["kid"]
        == "k2"
    )
    with pytest.raises(InvalidTokenError):
        TokenSigner(_ring("k2")).verify_access(tok)  # rejected once the old key is removed


def test_vault_envelope_binding_rotation_and_retirement() -> None:
    v1 = Vault(_ring("k1"))
    blob = v1.seal(b"top secret", aad="user:1:totp")
    assert v1.open(blob, aad="user:1:totp") == b"top secret"
    assert b"top secret" not in blob.encode()
    with pytest.raises(VaultError):
        v1.open(blob, aad="user:2:totp")  # bound to its owner
    parts = blob.split(".")
    parts[3] = parts[3][:-2] + ("A" if parts[3][-2] != "A" else "B") + parts[3][-1]
    with pytest.raises(VaultError):
        v1.open(".".join(parts), aad="user:1:totp")
    rotated = Vault(_ring("k2", "k1"))
    assert rotated.open(blob, aad="user:1:totp") == b"top secret"  # no downtime
    new_blob = rotated.rewrap(blob)
    assert Vault.kid_of(new_blob) == "k2" and new_blob.split(".")[3] == blob.split(".")[3]
    retired = Vault(_ring("k2", "k1"), retired=frozenset({"k1"}))
    assert retired.open(new_blob, aad="user:1:totp") == b"top secret"
    with pytest.raises(VaultKeyRetiredError):
        retired.open(blob, aad="user:1:totp")
    with pytest.raises(VaultError):
        Vault(_ring("k1"), retired=frozenset({"k1"}))


def test_keyring_parsing() -> None:
    k = b64url_encode(b"x" * 32)
    ring = parse_keyring(f"a={k};b={k}", purpose="t", allow_ephemeral=False)
    assert ring.primary == "a" and set(ring.keys) == {"a", "b"}
    for bad in ("a", f"A={k}", f"a={k};a={k}", "a=" + b64url_encode(b"short")):
        with pytest.raises(KeyConfigError):
            parse_keyring(bad, purpose="t", allow_ephemeral=False)
    with pytest.raises(KeyConfigError):
        parse_keyring("", purpose="t", allow_ephemeral=False)
    assert parse_keyring("", purpose="t", allow_ephemeral=True).primary == "ephemeral"


def test_password_policy_and_hashing() -> None:
    assert passwords.policy_error("short") is not None
    assert passwords.policy_error("password1234") is not None
    assert passwords.policy_error("aaaaaaaaaaaaaaa") is not None
    assert passwords.policy_error("priya-secret-words", email="priya@example.test") is not None
    assert passwords.policy_error("correct horse battery") is None
    h = passwords.hash_password("correct horse battery")
    assert h.startswith("$argon2id$")
    assert passwords.verify_password(h, "correct horse battery")
    assert not passwords.verify_password(h, "wrong horse battery")
    assert not passwords.verify_password(None, "anything at all")
    assert not passwords.verify_password("not-a-hash", "anything at all")


def test_rbac_and_api_key_role_capping() -> None:
    assert can("owner", "members.manage") and not can("admin", "members.manage")
    assert can("viewer", "org.read") and not can("viewer", "developers.manage")
    with pytest.raises(KeyError):
        can("owner", "nope")
    p = Principal(uuid.uuid4(), uuid.uuid4(), "operator")
    with pytest.raises(ForbiddenError):
        require(p, "developers.manage")
    assert key_role(frozenset({"read"}), "owner") == "viewer"
    assert key_role(frozenset({"read", "agents:write"}), "owner") == "admin"
    assert key_role(frozenset({"read", "agents:write"}), "operator") == "operator"


@pytest.mark.parametrize(
    "url",
    [
        "http://example.com/",
        "ftp://example.com/",
        "https://user:pw@example.com/",
        "https://127.0.0.1/",
        "https://10.1.2.3/",
        "https://169.254.169.254/latest/meta-data",
        "https://[::1]/",
        "https://[::ffff:127.0.0.1]/",
        "https://[fd00::1]/",
        "https://100.64.0.1/",
        "https:///nohost",
    ],
)
def test_egress_rejects_unsafe_urls(url: str) -> None:
    with pytest.raises(egress.EgressBlockedError):
        egress.check_url(url)


def test_egress_accepts_public_https() -> None:
    assert egress.check_url("https://93.184.215.14/x") == ("93.184.215.14", 443)
    assert egress.check_url("https://example.com:8443/x") == ("example.com", 8443)


class _Hello(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        self.send_response(302 if self.path == "/redirect" else 200)
        self.send_header("location", "http://127.0.0.1:1/")
        self.end_headers()
        self.wfile.write(b"hello")

    def log_message(self, *_: Any) -> None:
        return


def test_egress_blocks_names_resolving_to_private_addresses_at_connect_time() -> None:
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Hello)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_address[1]
    try:
        # "localhost" passes the URL-shape check (it is a name) but resolves to loopback.
        with egress.client(allow_http=True) as c, pytest.raises(egress.EgressBlockedError):
            c.get(f"http://localhost:{port}/")
        # The same transport works when private addresses are explicitly allowed, and never
        # follows redirects.
        with egress.client(allow_http=True, allow_private=True) as c:
            assert c.get(f"http://localhost:{port}/").content == b"hello"
            r = c.get(f"http://localhost:{port}/redirect")
            assert r.status_code == 302
    finally:
        server.shutdown()


def test_rate_limit_error_carries_retry_after() -> None:
    from codify_core.security.ratelimit import RateLimitedError, RateLimiter, RateLimitUnavailableError

    class Broken:
        def pipeline(self, transaction: bool = True) -> Any:
            raise ConnectionError("down")

    with pytest.raises(RateLimitUnavailableError):
        RateLimiter(Broken()).hit("b", "s", limit=1, window_seconds=60)
    assert RateLimitedError(7).retry_after == 7
    assert time.time() > 0


def test_dashboard_catalog_is_well_formed() -> None:
    from codify_core.dashboard.catalog import CATALOG, DEFAULT_LAYOUT
    from codify_core.identity.rbac import PERMISSIONS

    ids = [w.id for w in CATALOG]
    assert len(ids) == len(set(ids)) and len(ids) >= 30
    for w in CATALOG:
        assert w.permission in PERMISSIONS, w.id
        if w.available:
            assert w.measurement, f"{w.id} must document how it is measured"
        if w.kind == "ratio" and w.available:
            assert w.denominator, f"{w.id} must name its denominator"
    available = {w.id for w in CATALOG if w.available}
    for profile in DEFAULT_LAYOUT.values():
        assert {i for i, _ in profile} <= available


def test_preference_migration_and_validation() -> None:
    from codify_core.identity.preferences import migrate

    assert migrate("dashboard", {"items": ["members_total"], "schema": 0}) == {
        "schema": 1,
        "items": [{"id": "members_total", "size": "s"}],
    }
    assert migrate("dashboard", {"schema": 1, "items": [{"id": "BAD ID"}]}) == {"schema": 1, "items": []}
    assert migrate("shell", {"sidebar": "collapsed"}) == {"sidebar": "collapsed"}
    assert migrate("shell", {"sidebar": 5}) == {"sidebar": "expanded"}


def test_email_templates_are_plain_text_and_bounded() -> None:
    from codify_core.identity.email import render

    reset = render("password_reset", {"url": "https://app.test/reset-password?token=t"})
    assert "expires in 30 minutes" in reset.body and "https://app.test/reset-password?token=t" in reset.body
    existing = render("signup_existing", {"url": "https://app.test/login"})
    assert existing.subject.startswith("Someone tried") and "https://app.test/login" in existing.body
    invite = render("invitation", {"org_name": "Acme\nInjected: header", "role": "viewer", "url": "u"})
    assert "\n" not in invite.subject and "Acme Injected: header" in invite.subject
    long = render("invitation", {"org_name": "x" * 500, "role": "admin", "url": "u"})
    assert len(long.subject) < 200
    with pytest.raises(ValueError, match="unknown template"):
        render("nope", {})


def test_vault_rejects_malformed_and_unknown_keys() -> None:
    v = Vault(_ring("k1"))
    for bad in ("", "v1.k1.only-three", "v2.k1.a.b", "v1.k1.!!!.###"):
        with pytest.raises(VaultError):
            v.open(bad, aad="a")
    blob = v.seal(b"x", aad="a")
    with pytest.raises(VaultError):
        Vault(_ring("k9")).open(blob, aad="a")
    assert Vault.kid_of("not-a-blob") == ""
    assert v.rewrap(blob) == blob  # already under the active key
    with pytest.raises(VaultError):
        Vault(_ring("k1"), active="k2")


def test_egress_dns_failures_ports_and_response_limits() -> None:
    with pytest.raises(egress.EgressBlockedError):
        egress.resolve_public("does-not-exist.invalid", 443)
    with pytest.raises(egress.EgressBlockedError):
        egress.check_url("https://example.com:99999/")
    with pytest.raises(egress.EgressBlockedError):
        egress.check_url("http://example.com/", allow_http=False)
    assert egress.check_url("http://example.com/", allow_http=True) == ("example.com", 80)

    class Big:
        def iter_bytes(self) -> Any:
            yield b"x" * 600_000
            yield b"x" * 600_000

    with pytest.raises(egress.EgressBlockedError):
        egress.read_limited(Big())  # type: ignore[arg-type]

    class Small:
        def iter_bytes(self) -> Any:
            yield b"ok"

    assert egress.read_limited(Small()) == b"ok"  # type: ignore[arg-type]


def test_tokens_reject_unknown_key_ids_and_malformed_claims() -> None:
    signer = TokenSigner(_ring("k1"))
    forged = jwt.encode(
        {
            "sub": "not-a-uuid",
            "sid": "x",
            "org": "y",
            "typ": "access",
            "aud": "codify-api",
            "iss": "codify-api",
            "iat": int(time.time()),
            "exp": int(time.time()) + 60,
        },
        (b"k1" * 32)[:32],
        algorithm="HS256",
        headers={"kid": "k1"},
    )
    with pytest.raises(InvalidTokenError):
        signer.verify_access(forged)
    with pytest.raises(InvalidTokenError):
        signer.verify_access("not.a.jwt")


def test_rate_limit_subjects_group_ipv6_by_64() -> None:
    from codify_core.security.ratelimit import ip_subject

    assert ip_subject("2001:db8:1:2::10") == ip_subject("2001:db8:1:2:ffff::1") == "2001:db8:1:2::/64"
    assert ip_subject("2001:db8:1:3::10") != ip_subject("2001:db8:1:2::10")
    assert ip_subject("203.0.113.5") == "203.0.113.5"
    assert ip_subject("::ffff:203.0.113.5") == "203.0.113.5"
    assert ip_subject("testclient") == "testclient"
    assert ip_subject(None) is None
    assert ip_subject("  ") is None
