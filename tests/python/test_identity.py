"""Identity end to end through the API against real Postgres (as codify_app) and Redis.

Covers ADR 0006 and design section 12: no enumeration, generic errors, rate limits (fail closed),
refresh rotation with reuse detection, immediate revocation, MFA with replay protection and
single-use recovery codes, password reset, invitations, RBAC, API keys (scoped, rotatable,
logged), idempotency, and vault key rotation.
"""

from __future__ import annotations

import logging
import os
import uuid
from collections.abc import Iterator
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest
import redis
from fastapi.testclient import TestClient
from pydantic import SecretStr
from sqlalchemy import Engine, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session, sessionmaker

from codify_api.main import create_app
from codify_core.config import Settings
from codify_core.identity import account
from codify_core.identity.service import Identity
from codify_core.security import totp
from codify_core.security.keys import Keyring
from codify_core.security.ratelimit import RateLimiter
from codify_core.security.tokens import TokenSigner
from codify_core.security.vault import Vault, VaultKeyRetiredError

pytestmark = [pytest.mark.db, pytest.mark.redis]

PW = "correct horse battery staple"
KEYS = {k: (k * 32).encode()[:32] for k in ("k1", "k2", "s1")}
SIGNER = TokenSigner(Keyring({"s1": KEYS["s1"]}, ("s1",)))


def _redis_url() -> str:
    base = os.environ.get("CODIFY_REDIS_URL", "")
    if not base:
        pytest.skip("CODIFY_REDIS_URL not set")
    return base.rsplit("/", 1)[0] + "/15"


def vault(*kids: str, retired: frozenset[str] = frozenset()) -> Vault:
    return Vault(Keyring({k: KEYS[k] for k in kids}, kids), retired=retired)


@pytest.fixture
def rclient() -> Iterator[redis.Redis]:
    r = redis.Redis.from_url(_redis_url())
    r.flushdb()
    yield r
    r.close()


def make_identity(
    factory: sessionmaker[Session], rclient: redis.Redis, v: Vault | None = None, **overrides: Any
) -> Identity:
    base: dict[str, Any] = {"refresh_reuse_grace_seconds": 0, "rl_mfa_per_user": 50}
    settings = Settings(
        redis_url=SecretStr(_redis_url()), public_web_url="https://app.test", **{**base, **overrides}
    )
    return Identity(settings, factory, RateLimiter(rclient), rclient, signer=SIGNER, vault=v or vault("k1"))


def make_client(app_engine: Engine, idn: Identity) -> TestClient:
    return TestClient(
        create_app(idn.settings, engine=app_engine, identity=idn), raise_server_exceptions=False
    )


@pytest.fixture
def idn(factory: sessionmaker[Session], rclient: redis.Redis) -> Identity:
    return make_identity(factory, rclient)


@pytest.fixture
def client(app_engine: Engine, idn: Identity) -> TestClient:
    return make_client(app_engine, idn)


def addr() -> str:
    return f"u-{uuid.uuid4().hex[:12]}@example.test"


def auth(token: str) -> dict[str, str]:
    return {"authorization": f"Bearer {token}"}


_SUPER: Engine | None = None


def _super_engine() -> Engine:
    global _SUPER  # noqa: PLW0603 - one inspection engine for helpers
    if _SUPER is None:
        url = os.environ.get("CODIFY_TEST_SUPERUSER_URL", "")
        if not url:
            pytest.skip("CODIFY_TEST_SUPERUSER_URL not set")
        from codify_core.db.engine import make_engine

        _SUPER = make_engine(url, pool_size=1)
    return _SUPER


def request_signup(
    c: TestClient, email: str, *, workspace: str = "Acme Workspace", password: str = PW
) -> None:
    r = c.post(
        "/v1/auth/signup",
        json={"name": "Priya", "email": email, "password": password, "workspace_name": workspace},
    )
    assert r.status_code == 202, r.text


def activation_token(email: str) -> str:
    return link_token(last_email(_super_engine(), email, "signup_verify")["url"])


def signup(c: TestClient, email: str, *, workspace: str = "Acme Workspace") -> None:
    """Sign up and open the activation link, as a real user does."""
    request_signup(c, email, workspace=workspace)
    r = c.post("/v1/auth/signup/activate", json={"token": activation_token(email), "password": PW})
    assert r.status_code == 200, r.text


def login(c: TestClient, email: str, password: str = PW) -> dict[str, Any]:
    r = c.post("/v1/auth/login", json={"email": email, "password": password})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "ok", r.json()
    tokens: dict[str, Any] = r.json()["tokens"]
    return tokens


def new_user(c: TestClient, *, workspace: str = "Acme Workspace") -> tuple[str, dict[str, Any]]:
    email = addr()
    signup(c, email, workspace=workspace)
    return email, login(c, email)


def me(c: TestClient, access: str) -> dict[str, Any]:
    r = c.get("/v1/me", headers=auth(access))
    assert r.status_code == 200, r.text
    body: dict[str, Any] = r.json()
    return body


def last_email(super_engine: Engine, to: str, template: str) -> dict[str, Any]:
    with super_engine.connect() as conn:
        row = conn.execute(
            text(
                "SELECT params FROM codify.email_outbox WHERE to_address = :t AND template = :tpl"
                " ORDER BY created_at DESC LIMIT 1"
            ),
            {"t": to, "tpl": template},
        ).first()
    assert row is not None, f"no {template} email to {to}"
    params: dict[str, Any] = row.params
    return params


def link_token(url: str) -> str:
    return parse_qs(urlsplit(url).query)["token"][0]


def enable_mfa(c: TestClient, access: str) -> tuple[str, list[str]]:
    assert (
        c.post(
            "/v1/me/mfa/enroll", headers=auth(access), json={"password": "wrong password here"}
        ).status_code
        == 401
    )
    e = c.post("/v1/me/mfa/enroll", headers=auth(access), json={"password": PW})
    assert e.status_code == 200, e.text
    secret = e.json()["secret"]
    a = c.post(
        "/v1/me/mfa/activate", headers=auth(access), json={"code": totp.code_at(secret, totp.current_step())}
    )
    assert a.status_code == 200, a.text
    codes: list[str] = a.json()["recovery_codes"]
    return secret, codes


# ---------------------------------------------------------------- signup and login


def test_signup_and_login_do_not_enumerate_accounts(
    client: TestClient, super_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    email = addr()
    body = {"name": "A", "email": email, "password": PW, "workspace_name": "Acme"}
    first = client.post("/v1/auth/signup", json=body)
    # Nothing exists until the link is opened: signing in looks exactly like an unknown account.
    pending = client.post("/v1/auth/login", json={"email": email, "password": PW})
    assert pending.status_code == 401 and pending.json()["error"]["code"] == "invalid_credentials"
    assert (
        client.post(
            "/v1/auth/signup/activate", json={"token": activation_token(email), "password": PW}
        ).status_code
        == 200
    )
    login(client, email)
    second = client.post("/v1/auth/signup", json={**body, "password": "another long passphrase"})
    assert first.status_code == second.status_code == 202
    assert first.json() == second.json()
    assert last_email(super_engine, email, "signup_existing")["url"] == "https://app.test/login"
    login(client, email)  # the second signup did not change the password

    wrong = client.post("/v1/auth/login", json={"email": email, "password": "wrong password here"})
    nobody = client.post("/v1/auth/login", json={"email": addr(), "password": "wrong password here"})
    garbage = client.post("/v1/auth/login", json={"email": "not-an-email", "password": "wrong password here"})
    for r in (wrong, nobody, garbage):
        assert r.status_code == 401
        assert r.json()["error"]["code"] == "invalid_credentials"
        assert r.json()["error"]["message"] == "Email or password is incorrect."

    weak = client.post("/v1/auth/signup", json={**body, "email": addr(), "password": "short"})
    assert weak.status_code == 400 and "password" in weak.json()["error"]["fields"]
    extra = client.post("/v1/auth/signup", json={**body, "email": addr(), "role": "owner"})
    assert extra.status_code == 400
    assert PW not in caplog.text and email not in caplog.text


def test_activation_links_are_single_use_and_the_first_wins(client: TestClient, super_engine: Engine) -> None:
    email = addr()
    request_signup(client, email, workspace="First")
    first = activation_token(email)
    request_signup(client, email, workspace="Second", password="a different long passphrase")
    second = activation_token(email)
    assert first != second
    other_pw = "a different long passphrase"
    # Holding the link is not enough: the activator must know the password chosen at signup.
    wrong = client.post("/v1/auth/signup/activate", json={"token": second, "password": PW})
    assert wrong.status_code == 400 and "password" in wrong.json()["error"]["fields"]
    assert (
        client.post("/v1/auth/signup/activate", json={"token": second, "password": other_pw}).status_code
        == 200
    )
    reuse = client.post("/v1/auth/signup/activate", json={"token": second, "password": other_pw})
    other = client.post("/v1/auth/signup/activate", json={"token": first, "password": PW})
    assert reuse.status_code == other.status_code == 400
    assert other.json()["error"]["code"] == "invalid_token"
    t = login(client, email, "a different long passphrase")
    assert me(client, t["access_token"])["workspace"]["name"] == "Second"
    with super_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE codify.pending_signups SET expires_at = now() - interval '1 second' WHERE email_norm = :e"
            ),
            {"e": email},
        )
    late = addr()
    request_signup(client, late)
    token = activation_token(late)
    with super_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE codify.pending_signups SET expires_at = now() - interval '1 second' WHERE email_norm = :e"
            ),
            {"e": late},
        )
    assert client.post("/v1/auth/signup/activate", json={"token": token, "password": PW}).status_code == 400


def test_login_rate_limit_and_redis_outage_fail_closed(
    client: TestClient, factory: sessionmaker[Session], app_engine: Engine
) -> None:
    statuses = [
        client.post("/v1/auth/login", json={"email": addr(), "password": "wrong password here"}).status_code
        for _ in range(32)
    ]
    assert 429 in statuses
    limited = client.post("/v1/auth/login", json={"email": addr(), "password": "wrong password here"})
    assert limited.status_code == 429 and int(limited.headers["retry-after"]) >= 1

    dead = redis.Redis.from_url("redis://127.0.0.1:1/0", socket_connect_timeout=0.2)
    broken = Identity(Settings(), factory, RateLimiter(dead), dead, signer=SIGNER, vault=vault("k1"))
    r = make_client(app_engine, broken).post("/v1/auth/login", json={"email": addr(), "password": PW})
    assert r.status_code == 503 and r.json()["error"]["code"] == "temporarily_unavailable"


def test_session_lifecycle_refresh_rotation_and_reuse_detection(client: TestClient) -> None:
    email, t1 = new_user(client)
    profile = me(client, t1["access_token"])
    assert profile["user"]["email"] == email and profile["workspace"]["role"] == "owner"

    r = client.post("/v1/auth/refresh", json={"refresh_token": t1["refresh_token"]})
    assert r.status_code == 200, r.text
    t2 = r.json()
    assert t2["refresh_token"] != t1["refresh_token"] and t2["session_id"] == t1["session_id"]
    me(client, t2["access_token"])

    # Replaying the rotated token (grace window 0 here) revokes the whole session family.
    reuse = client.post("/v1/auth/refresh", json={"refresh_token": t1["refresh_token"]})
    assert reuse.status_code == 401
    assert client.get("/v1/me", headers=auth(t2["access_token"])).status_code == 401
    assert client.post("/v1/auth/refresh", json={"refresh_token": t2["refresh_token"]}).status_code == 401


def test_refresh_retry_inside_grace_window_gets_the_same_successor(
    app_engine: Engine, factory: sessionmaker[Session], rclient: redis.Redis
) -> None:
    c = make_client(app_engine, make_identity(factory, rclient, refresh_reuse_grace_seconds=30))
    _, t1 = new_user(c)
    first = c.post("/v1/auth/refresh", json={"refresh_token": t1["refresh_token"]})
    assert first.status_code == 200
    # A parallel request or a lost response retries with the old token: same successor, no logout.
    again = c.post("/v1/auth/refresh", json={"refresh_token": t1["refresh_token"]})
    assert again.status_code == 200, again.text
    assert again.json()["refresh_token"] == first.json()["refresh_token"]
    me(c, again.json()["access_token"])
    # The successor keeps rotating normally.
    third = c.post("/v1/auth/refresh", json={"refresh_token": first.json()["refresh_token"]})
    assert third.status_code == 200 and third.json()["refresh_token"] != first.json()["refresh_token"]


def test_logout_revokes_immediately_and_logout_all_revokes_every_session(client: TestClient) -> None:
    email, a = new_user(client)
    b = login(client, email)
    sessions = client.get("/v1/me/sessions", headers=auth(a["access_token"])).json()
    assert {s["id"] for s in sessions} >= {a["session_id"], b["session_id"]}
    assert client.post("/v1/auth/logout", headers=auth(a["access_token"])).status_code == 200
    assert client.get("/v1/me", headers=auth(a["access_token"])).status_code == 401
    me(client, b["access_token"])
    c = login(client, email)
    assert (
        client.delete(f"/v1/me/sessions/{c['session_id']}", headers=auth(b["access_token"])).status_code
        == 200
    )
    assert client.get("/v1/me", headers=auth(c["access_token"])).status_code == 401
    assert client.post("/v1/auth/logout-all", headers=auth(b["access_token"])).status_code == 200
    assert client.get("/v1/me", headers=auth(b["access_token"])).status_code == 401
    assert client.get("/v1/me", headers={"authorization": "Bearer nonsense"}).status_code == 401
    assert client.get("/v1/me").status_code == 401


# ---------------------------------------------------------------- MFA


def test_mfa_codes_are_single_use_per_step_and_recovery_codes_once(
    client: TestClient, super_engine: Engine
) -> None:
    email, t = new_user(client)
    secret, codes = enable_mfa(client, t["access_token"])
    assert len(codes) == 10
    with super_engine.connect() as conn:
        stored = conn.execute(
            text("SELECT mfa_totp_secret, mfa_last_step FROM codify.users WHERE email_norm = :e"),
            {"e": email},
        ).one()
    assert secret not in stored.mfa_totp_secret and stored.mfa_totp_secret.startswith("v1.k1.")
    activation_step = stored.mfa_last_step

    step1 = client.post("/v1/auth/login", json={"email": email, "password": PW}).json()
    assert step1["status"] == "mfa_required" and step1["tokens"] is None
    # The activation code's step was consumed: the same code cannot sign in (replay).
    same = totp.code_at(secret, activation_step)
    assert (
        client.post("/v1/auth/mfa/verify", json={"mfa_token": step1["mfa_token"], "code": same}).status_code
        == 401
    )
    nxt = totp.code_at(secret, activation_step + 1)
    ok = client.post("/v1/auth/mfa/verify", json={"mfa_token": step1["mfa_token"], "code": nxt})
    assert ok.status_code == 200, ok.text
    assert me(client, ok.json()["access_token"])["session"]["auth_level"] == "mfa"
    # The challenge token is single use.
    assert (
        client.post("/v1/auth/mfa/verify", json={"mfa_token": step1["mfa_token"], "code": nxt}).status_code
        == 401
    )

    step2 = client.post("/v1/auth/login", json={"email": email, "password": PW}).json()
    replay = client.post("/v1/auth/mfa/verify", json={"mfa_token": step2["mfa_token"], "code": nxt})
    assert replay.status_code == 401 and replay.json()["error"]["code"] == "invalid_code"
    rc = client.post("/v1/auth/mfa/verify", json={"mfa_token": step2["mfa_token"], "recovery_code": codes[0]})
    assert rc.status_code == 200, rc.text
    step3 = client.post("/v1/auth/login", json={"email": email, "password": PW}).json()
    again = client.post(
        "/v1/auth/mfa/verify", json={"mfa_token": step3["mfa_token"], "recovery_code": codes[0]}
    )
    assert again.status_code == 401
    with super_engine.connect() as conn:
        failures = conn.execute(
            text(
                "SELECT count(*) FROM codify.auth_events e JOIN codify.users u ON u.id = e.user_id"
                " WHERE u.email_norm = :e AND e.kind = 'mfa.failed'"
            ),
            {"e": email},
        ).scalar_one()
    assert failures >= 3


def test_mfa_attempts_are_rate_limited(
    app_engine: Engine, factory: sessionmaker[Session], rclient: redis.Redis
) -> None:
    client = make_client(app_engine, make_identity(factory, rclient, rl_mfa_per_user=5))
    email, t = new_user(client)
    enable_mfa(client, t["access_token"])
    challenge = client.post("/v1/auth/login", json={"email": email, "password": PW}).json()["mfa_token"]
    statuses = [
        client.post("/v1/auth/mfa/verify", json={"mfa_token": challenge, "code": "000000"}).status_code
        for _ in range(7)
    ]
    assert statuses[:4] == [401] * 4 and statuses[-1] == 429


def test_mfa_disable_needs_password_and_code(client: TestClient) -> None:
    email, t = new_user(client)
    secret, _ = enable_mfa(client, t["access_token"])
    nxt = totp.code_at(secret, totp.current_step() + 1)
    bad = client.post(
        "/v1/me/mfa/disable", headers=auth(t["access_token"]), json={"password": "wrong pw here", "code": nxt}
    )
    assert bad.status_code == 401
    ok = client.post(
        "/v1/me/mfa/disable", headers=auth(t["access_token"]), json={"password": PW, "code": nxt}
    )
    assert ok.status_code == 200, ok.text
    assert client.post("/v1/auth/login", json={"email": email, "password": PW}).json()["status"] == "ok"


# ---------------------------------------------------------------- password reset / account recovery


def test_password_reset_is_single_use_revokes_sessions_and_keeps_mfa(
    client: TestClient, super_engine: Engine
) -> None:
    email, t = new_user(client)
    secret, _ = enable_mfa(client, t["access_token"])
    known = client.post("/v1/auth/password-reset/request", json={"email": email})
    unknown = client.post("/v1/auth/password-reset/request", json={"email": addr()})
    assert known.status_code == unknown.status_code == 202 and known.json() == unknown.json()
    url = last_email(super_engine, email, "password_reset")["url"]
    assert url.startswith("https://app.test/reset-password?token=")
    token = link_token(url)

    weak = client.post("/v1/auth/password-reset/confirm", json={"token": token, "password": "short"})
    assert weak.status_code == 400  # rejected without consuming the link
    new_pw = "a brand new long passphrase"
    assert (
        client.post("/v1/auth/password-reset/confirm", json={"token": token, "password": new_pw}).status_code
        == 200
    )
    reuse = client.post(
        "/v1/auth/password-reset/confirm", json={"token": token, "password": "yet another passphrase"}
    )
    assert reuse.status_code == 400 and reuse.json()["error"]["code"] == "invalid_token"
    assert client.get("/v1/me", headers=auth(t["access_token"])).status_code == 401  # sessions revoked
    assert client.post("/v1/auth/refresh", json={"refresh_token": t["refresh_token"]}).status_code == 401
    assert client.post("/v1/auth/login", json={"email": email, "password": PW}).status_code == 401
    after = client.post("/v1/auth/login", json={"email": email, "password": new_pw}).json()
    assert after["status"] == "mfa_required"  # MFA is still required after a reset
    assert secret


def test_reset_links_expire_and_only_the_newest_works(client: TestClient, super_engine: Engine) -> None:
    email, _ = new_user(client)
    client.post("/v1/auth/password-reset/request", json={"email": email})
    first = link_token(last_email(super_engine, email, "password_reset")["url"])
    client.post("/v1/auth/password-reset/request", json={"email": email})
    second = link_token(last_email(super_engine, email, "password_reset")["url"])
    body = {"password": "a brand new long passphrase"}
    assert client.post("/v1/auth/password-reset/confirm", json={"token": first, **body}).status_code == 400
    with super_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE codify.password_resets SET expires_at = now() - interval '1 second'"
                " WHERE user_id = (SELECT id FROM codify.users WHERE email_norm = :e)"
            ),
            {"e": email},
        )
    assert client.post("/v1/auth/password-reset/confirm", json={"token": second, **body}).status_code == 400


# ---------------------------------------------------------------- workspaces, members, invitations


def test_workspace_create_and_switch_check_membership(client: TestClient) -> None:
    _, a = new_user(client, workspace="Alpha")
    _, b = new_user(client, workspace="Beta")
    b_org = me(client, b["access_token"])["workspace"]["id"]
    created = client.post("/v1/me/workspaces", headers=auth(a["access_token"]), json={"name": "Alpha Two"})
    assert created.status_code == 201, created.text
    two = created.json()["access_token"]
    assert client.get("/v1/workspace", headers=auth(two)).json()["name"] == "Alpha Two"
    assert {w["name"] for w in me(client, two)["workspaces"]} == {"Alpha", "Alpha Two"}
    denied = client.post("/v1/auth/switch", headers=auth(a["access_token"]), json={"org_id": b_org})
    assert denied.status_code == 404 and denied.json()["error"]["message"] == "Not found."
    # Refresh keeps the switched workspace.
    r = client.post("/v1/auth/refresh", json={"refresh_token": a["refresh_token"]}).json()
    assert client.get("/v1/workspace", headers=auth(r["access_token"])).json()["name"] == "Alpha Two"


def test_invitation_flow_roles_and_last_owner_protection(client: TestClient, super_engine: Engine) -> None:
    _, owner = new_user(client, workspace="Team")
    oh = auth(owner["access_token"])
    invitee = addr()
    inv = client.post("/v1/workspace/invitations", headers=oh, json={"email": invitee, "role": "operator"})
    assert inv.status_code == 201, inv.text
    token = link_token(last_email(super_engine, invitee, "invitation")["url"])
    assert (
        client.post(
            "/v1/workspace/invitations", headers=oh, json={"email": addr(), "role": "owner"}
        ).status_code
        == 403
    )

    _, stranger = new_user(client)
    wrong = client.post(
        "/v1/invitations/accept", headers=auth(stranger["access_token"]), json={"token": token}
    )
    assert wrong.status_code == 403
    signup(client, invitee)
    it = login(client, invitee)
    accepted = client.post("/v1/invitations/accept", headers=auth(it["access_token"]), json={"token": token})
    assert accepted.status_code == 200, accepted.text
    op = auth(accepted.json()["access_token"])
    assert client.get("/v1/workspace", headers=op).json() == {
        **client.get("/v1/workspace", headers=oh).json(),
        "role": "operator",
    }
    assert (
        client.post(
            "/v1/invitations/accept", headers=auth(it["access_token"]), json={"token": token}
        ).status_code
        == 400
    )

    # Operators can read members but not manage them, create API keys, or read audit.
    assert client.get("/v1/workspace/members", headers=op).status_code == 200
    assert client.get("/v1/workspace/invitations", headers=op).status_code == 403
    assert client.post("/v1/workspace/api-keys", headers=op, json={"name": "k1"}).status_code == 403
    assert client.get("/v1/workspace/audit", headers=op).status_code == 403

    members = client.get("/v1/workspace/members", headers=oh).json()
    owner_id = next(m["user_id"] for m in members if m["role"] == "owner")
    op_id = next(m["user_id"] for m in members if m["role"] == "operator")
    last = client.patch(f"/v1/workspace/members/{owner_id}", headers=oh, json={"role": "admin"})
    assert last.status_code == 409
    assert (
        client.patch(f"/v1/workspace/members/{op_id}", headers=oh, json={"role": "viewer"}).status_code == 200
    )
    assert client.get("/v1/workspace", headers=op).json()["role"] == "viewer"  # re-read every request
    assert client.delete(f"/v1/workspace/members/{op_id}", headers=oh).status_code == 200
    gone = client.get("/v1/workspace", headers=op)
    assert gone.status_code == 403 and gone.json()["error"]["code"] == "no_workspace"
    actions = [e["action"] for e in client.get("/v1/workspace/audit", headers=oh).json()]
    for expected in ("invitation.created", "invitation.accepted", "member.role_changed", "member.removed"):
        assert expected in actions


# ---------------------------------------------------------------- API keys and idempotency


def test_api_keys_scoped_logged_rotated_and_revoked(client: TestClient, super_engine: Engine) -> None:
    _, owner = new_user(client)
    oh = auth(owner["access_token"])
    no_attest = client.post(
        "/v1/workspace/api-keys", headers=oh, json={"name": "Calls", "scopes": ["calls:write"]}
    )
    assert no_attest.status_code == 400
    created = client.post(
        "/v1/workspace/api-keys", headers=oh, json={"name": "Reader", "expires_in_days": 30}
    )
    assert created.status_code == 201, created.text
    key = created.json()
    assert key["scopes"] == ["read"] and key["token"].startswith(f"cvk_{key['prefix']}_")
    listed = client.get("/v1/workspace/api-keys", headers=oh).json()
    assert listed[0]["token"] is None and key["token"] not in str(listed)

    kh = auth(key["token"])
    ws = client.get("/v1/workspace", headers=kh)
    assert ws.status_code == 200 and ws.json()["role"] == "viewer"
    for path in ("/v1/workspace/members", "/v1/workspace/api-keys", "/v1/me"):
        assert client.get(path, headers=kh).status_code == 403, path
    with super_engine.connect() as conn:
        logged = conn.execute(
            text("SELECT path, status FROM codify.api_request_log WHERE key_id = :k ORDER BY id"),
            {"k": key["id"]},
        ).all()
    # Every request the key authenticated is logged with its outcome. /v1/me refuses API keys before
    # resolving them (account routes are BFF-only), so it has no workspace to log against.
    assert [(r.path, r.status) for r in logged] == [
        ("/v1/workspace", 200),
        ("/v1/workspace/members", 403),
        ("/v1/workspace/api-keys", 403),
    ]

    rotated = client.post(f"/v1/workspace/api-keys/{key['id']}/rotate", headers=oh)
    assert rotated.status_code == 200
    assert client.get("/v1/workspace", headers=kh).status_code == 401  # old secret dead immediately
    nh = auth(rotated.json()["token"])
    assert client.get("/v1/workspace", headers=nh).status_code == 200
    assert client.delete(f"/v1/workspace/api-keys/{key['id']}", headers=oh).status_code == 200
    assert client.get("/v1/workspace", headers=nh).status_code == 401
    with super_engine.connect() as conn:
        stored = conn.execute(
            text("SELECT key_hash FROM codify.api_keys WHERE id = :k"), {"k": key["id"]}
        ).scalar_one()
    assert rotated.json()["token"] not in stored


def test_idempotency_keys_replay_without_secrets_and_reject_mismatches(client: TestClient) -> None:
    _, owner = new_user(client)
    h = {**auth(owner["access_token"]), "idempotency-key": f"create-key-{uuid.uuid4().hex}"}
    first = client.post("/v1/workspace/api-keys", headers=h, json={"name": "Once"})
    second = client.post("/v1/workspace/api-keys", headers=h, json={"name": "Once"})
    assert first.status_code == second.status_code == 201
    assert first.json()["id"] == second.json()["id"]
    assert first.json()["token"] and second.json()["token"] is None
    assert second.headers["idempotent-replayed"] == "true"
    assert len(client.get("/v1/workspace/api-keys", headers=auth(owner["access_token"])).json()) == 1
    mismatch = client.post("/v1/workspace/api-keys", headers=h, json={"name": "Different"})
    assert mismatch.status_code == 422 and mismatch.json()["error"]["code"] == "idempotency_key_reused"


# ---------------------------------------------------------------- cross-tenant matrix


def test_cross_tenant_route_matrix_returns_404_for_every_foreign_id(
    client: TestClient, super_engine: Engine
) -> None:
    _, a = new_user(client, workspace="Victim")
    ah = auth(a["access_token"])
    a_org = me(client, a["access_token"])["workspace"]["id"]
    a_user = me(client, a["access_token"])["user"]["id"]
    a_key = client.post("/v1/workspace/api-keys", headers=ah, json={"name": "Victim key"}).json()
    invitee = addr()
    a_inv = client.post(
        "/v1/workspace/invitations", headers=ah, json={"email": invitee, "role": "viewer"}
    ).json()
    _, b = new_user(client, workspace="Attacker")
    bh = auth(b["access_token"])

    matrix: list[tuple[str, str, dict[str, Any] | None]] = [
        ("DELETE", f"/v1/me/sessions/{a['session_id']}", None),
        ("PATCH", f"/v1/workspace/members/{a_user}", {"role": "viewer"}),
        ("DELETE", f"/v1/workspace/members/{a_user}", None),
        ("DELETE", f"/v1/workspace/invitations/{a_inv['id']}", None),
        ("POST", f"/v1/workspace/api-keys/{a_key['id']}/rotate", None),
        ("DELETE", f"/v1/workspace/api-keys/{a_key['id']}", None),
        ("POST", "/v1/auth/switch", {"org_id": a_org}),
    ]
    # Enumerated from the OpenAPI document, which lists every route the app serves.
    paths: dict[str, dict[str, Any]] = client.get("/v1/openapi.json").json()["paths"]
    templated = {(method.upper(), path) for path, ops in paths.items() for method in ops if "{" in path}
    assert templated, "no templated routes found"
    covered = {(m, p) for m, p, _ in matrix}
    # Path parameters that are not resource ids (a fixed enum scoped to the caller) cannot name another
    # tenant's data; their isolation is tested in test_preferences_are_isolated_per_user_and_workspace.
    not_ids = {"/v1/workspace/preferences/{key}"}
    # Agent, knowledge and rehearsal routes have their own matrix in test_agents.py.
    phase3 = ("/v1/agents", "/v1/rehearsals")
    templated = {(m, p) for m, p in templated if p not in not_ids and not p.startswith(phase3)}
    for method, path in templated:
        assert any(m == method and p.startswith(path.split("{", 1)[0]) for m, p in covered), (
            f"{method} {path} is missing from the cross-tenant matrix"
        )
    for method, path, body in matrix:
        r = client.request(method, path, headers=bh, json=body)
        assert r.status_code == 404, f"{method} {path} -> {r.status_code} {r.text}"
        assert r.json()["error"] == {**r.json()["error"], "code": "not_found", "message": "Not found."}
    # Nothing of A's changed, and B's lists never include A's ids.
    assert client.get("/v1/workspace", headers=auth(a_key["token"])).status_code == 200
    me(client, a["access_token"])
    assert a_key["id"] not in client.get("/v1/workspace/api-keys", headers=bh).text
    assert a_user not in client.get("/v1/workspace/members", headers=bh).text
    accept = client.post("/v1/invitations/accept", headers=bh, json={"token": "cvi_" + "x" * 43})
    assert accept.status_code == 400


# ---------------------------------------------------------------- vault key rotation (design §12)


def test_vault_rotation_rewraps_without_downtime_then_rejects_the_retired_key(
    app_engine: Engine, factory: sessionmaker[Session], rclient: redis.Redis, super_engine: Engine
) -> None:
    c1 = make_client(app_engine, make_identity(factory, rclient, vault("k1")))
    email, t = new_user(c1)
    secret, _ = enable_mfa(c1, t["access_token"])

    def stored_blob() -> str:
        with super_engine.connect() as conn:
            blob: str = conn.execute(
                text("SELECT mfa_totp_secret FROM codify.users WHERE email_norm = :e"), {"e": email}
            ).scalar_one()
        return blob

    old_blob = stored_blob()
    assert Vault.kid_of(old_blob) == "k1"

    rotating = make_identity(factory, rclient, vault("k2", "k1"))
    c2 = make_client(app_engine, rotating)
    # Re-wrapping is a worker job: it runs as codify_worker (the API role may not list stale secrets).
    worker_url = os.environ.get("CODIFY_TEST_WORKER_URL", "")
    if not worker_url:
        pytest.skip("CODIFY_TEST_WORKER_URL not set")
    from codify_core.db.engine import make_engine

    worker_engine = make_engine(worker_url, pool_size=1)
    worker_idn = make_identity(
        sessionmaker(worker_engine, expire_on_commit=False), rclient, vault("k2", "k1")
    )

    def mfa_login(c: TestClient, offset: int) -> int:
        ch = c.post("/v1/auth/login", json={"email": email, "password": PW}).json()["mfa_token"]
        code = totp.code_at(secret, totp.current_step() + offset)
        return int(c.post("/v1/auth/mfa/verify", json={"mfa_token": ch, "code": code}).status_code)

    assert mfa_login(c2, 1) == 200  # old blobs still open while the new key is active
    try:
        while account.rewrap_stale_secrets(worker_idn):
            pass
    finally:
        worker_engine.dispose()
    new_blob = stored_blob()
    assert Vault.kid_of(new_blob) == "k2"
    assert new_blob.split(".")[3] == old_blob.split(".")[3]  # value not re-encrypted, only re-wrapped

    retired = vault("k2", "k1", retired=frozenset({"k1"}))
    uid = me(c1, t["access_token"])["user"]["id"]
    assert retired.open(new_blob, aad=f"user:{uid}:totp") == secret.encode()
    with pytest.raises(VaultKeyRetiredError):
        retired.open(old_blob, aad=f"user:{uid}:totp")
    # Allow a fresh sign-in code in this time step, then prove the app works with k1 retired.
    with super_engine.begin() as conn:
        conn.execute(text("UPDATE codify.users SET mfa_last_step = NULL WHERE email_norm = :e"), {"e": email})
    c3 = make_client(app_engine, make_identity(factory, rclient, retired))
    assert mfa_login(c3, 0) == 200


# ---------------------------------------------------------------- RLS on identity tables


USER_TABLES = (
    "users",
    "auth_sessions",
    "refresh_tokens",
    "mfa_recovery_codes",
    "password_resets",
    "auth_events",
)
ORG_TABLES = ("memberships", "invitations", "api_keys", "api_request_log", "idempotency_keys")


def test_identity_tables_fail_closed_without_context(client: TestClient, app_engine: Engine) -> None:
    new_user(client)
    with app_engine.connect() as conn:
        for t in (*USER_TABLES, *ORG_TABLES):
            assert conn.execute(text(f"SELECT count(*) FROM {t}")).scalar_one() == 0, t
        with pytest.raises(DBAPIError, match="permission denied"):
            conn.execute(text("SELECT count(*) FROM email_outbox"))
        conn.rollback()
        with pytest.raises(DBAPIError, match="permission denied"):
            conn.execute(text("SELECT count(*) FROM ops_audit_log"))
        conn.rollback()
        with pytest.raises(DBAPIError, match="row-level security"):
            conn.execute(
                text(
                    "INSERT INTO users (id, email, email_norm, name, password_hash)"
                    " VALUES (gen_random_uuid(), 'x@y.zz', 'x@y.zz', 'X', 'h')"
                )
            )
        conn.rollback()


def test_ops_role_reads_only_through_audited_functions(
    client: TestClient, ops_engine: Engine, app_engine: Engine, super_engine: Engine
) -> None:
    new_user(client, workspace="Ops visible")
    with ops_engine.connect() as conn:
        with pytest.raises(DBAPIError, match="permission denied"):
            conn.execute(text("SELECT count(*) FROM organizations"))
        conn.rollback()
        with pytest.raises(DBAPIError, match="reason"):
            conn.execute(text("SELECT * FROM ops_org_overview('short')"))
        conn.rollback()
        reason = f"support ticket {uuid.uuid4().hex[:8]}"
        rows = conn.execute(text("SELECT * FROM ops_org_overview(:r)"), {"r": reason}).all()
        conn.commit()
    assert any(r.name == "Ops visible" for r in rows)
    with super_engine.connect() as conn:
        audited = conn.execute(
            text("SELECT db_user FROM codify.ops_audit_log WHERE reason = :r"), {"r": reason}
        ).scalar_one()
    assert audited == "codify_ops"
    with app_engine.connect() as conn, pytest.raises(DBAPIError, match="permission denied"):
        conn.execute(text("SELECT * FROM ops_org_overview('a valid looking reason')"))


# ---------------------------------------------------------------- preferences, dashboard, search (v1.1 U3, U5)


def test_preferences_are_isolated_per_user_and_workspace_with_optimistic_concurrency(
    client: TestClient,
) -> None:
    _, a = new_user(client, workspace="Prefs A")
    ah = auth(a["access_token"])
    first = client.get("/v1/workspace/preferences/shell", headers=ah).json()
    assert first == {"key": "shell", "value": None, "version": 0}
    saved = client.put(
        "/v1/workspace/preferences/shell", headers=ah, json={"value": {"sidebar": "collapsed"}, "version": 0}
    )
    assert saved.status_code == 200 and saved.json()["version"] == 1
    stale = client.put(
        "/v1/workspace/preferences/shell", headers=ah, json={"value": {"sidebar": "expanded"}, "version": 0}
    )
    assert stale.status_code == 409 and stale.json()["error"]["code"] == "preference_conflict"
    bad = client.put(
        "/v1/workspace/preferences/shell", headers=ah, json={"value": {"sidebar": "huge"}, "version": 1}
    )
    assert bad.status_code == 400
    extra = client.put(
        "/v1/workspace/preferences/shell",
        headers=ah,
        json={"value": {"sidebar": "collapsed", "x": 1}, "version": 1},
    )
    assert extra.status_code == 400
    assert client.get("/v1/workspace/preferences/nope", headers=ah).status_code == 400

    # Same user, other workspace: separate preferences.
    other = client.post("/v1/me/workspaces", headers=ah, json={"name": "Prefs A2"}).json()["access_token"]
    assert client.get("/v1/workspace/preferences/shell", headers=auth(other)).json()["version"] == 0
    # Other user: never sees A's row.
    _, b = new_user(client, workspace="Prefs B")
    assert (
        client.get("/v1/workspace/preferences/shell", headers=auth(b["access_token"])).json()["value"] is None
    )


def test_dashboard_values_are_exact_authorized_and_never_invented(
    client: TestClient, super_engine: Engine
) -> None:
    _, owner = new_user(client, workspace="Dash")
    oh = auth(owner["access_token"])
    client.post("/v1/workspace/invitations", headers=oh, json={"email": addr(), "role": "viewer"})
    key = client.post("/v1/workspace/api-keys", headers=oh, json={"name": "Dash key"}).json()
    kh = auth(key["token"])
    assert client.get("/v1/workspace", headers=kh).status_code == 200
    assert client.get("/v1/workspace/members", headers=kh).status_code == 403

    r = client.get("/v1/workspace/dashboard", headers=oh)
    assert r.status_code == 200, r.text
    body = r.json()
    w = {x["id"]: x for x in body["widgets"]}
    assert len(w) >= 30 and body["timezone"] == "Asia/Kolkata" and body["simulated"] is False
    assert w["members_total"]["data"] == {"value": 1}
    assert w["invitations_pending"]["data"] == {"value": 1}
    assert w["mfa_coverage"]["data"] == {"numerator": 0, "denominator": 1, "value": 0.0}
    assert w["api_keys_active"]["data"] == {"value": 1}
    assert w["api_requests_7d"]["data"]["value"] == 2 and len(w["api_requests_7d"]["data"]["series"]) == 7
    assert w["api_error_rate_7d"]["data"] == {"numerator": 1, "denominator": 2, "value": 50.0}
    readiness = w["workspace_readiness"]["data"]
    assert readiness["denominator"] == 3 and readiness["numerator"] == 2  # invited + key, MFA still off
    alerts = [a["label"] for a in w["operational_alerts"]["data"]["items"]]
    assert "Your account has no two-step verification" in alerts
    assert {a["action"] for a in w["recent_activity"]["data"]["items"]} >= {
        "invitation.created",
        "api_key.created",
    }
    # Widgets without data yet are honest about it.
    assert w["calls_total"]["status"] == "unavailable" and w["calls_total"]["data"] is None
    assert w["wallet_balance"]["available_in"]
    assert body["layout"]["is_default"] is True and body["layout"]["items"][0]["id"] == "workspace_readiness"

    # A fresh workspace with no API traffic has no error rate (not 0 %).
    _, empty = new_user(client, workspace="Dash empty")
    ew = {
        x["id"]: x
        for x in client.get("/v1/workspace/dashboard", headers=auth(empty["access_token"])).json()["widgets"]
    }
    assert ew["api_error_rate_7d"]["data"] == {"numerator": 0, "denominator": 0, "value": None}

    # API keys cannot read the dashboard (account surface).
    assert client.get("/v1/workspace/dashboard", headers=kh).status_code == 403


def test_dashboard_permissions_and_layout_persistence(client: TestClient, super_engine: Engine) -> None:
    _, owner = new_user(client, workspace="Layout")
    oh = auth(owner["access_token"])
    viewer_email = addr()
    client.post("/v1/workspace/invitations", headers=oh, json={"email": viewer_email, "role": "viewer"})
    token = link_token(last_email(super_engine, viewer_email, "invitation")["url"])
    signup(client, viewer_email)
    vt = login(client, viewer_email)
    vh = auth(
        client.post("/v1/invitations/accept", headers=auth(vt["access_token"]), json={"token": token}).json()[
            "access_token"
        ]
    )

    vw = {x["id"]: x for x in client.get("/v1/workspace/dashboard", headers=vh).json()["widgets"]}
    for hidden in (
        "mfa_coverage",
        "invitations_pending",
        "api_keys_active",
        "api_requests_7d",
        "recent_activity",
    ):
        assert vw[hidden]["status"] == "forbidden" and vw[hidden]["data"] is None, hidden
    assert vw["members_total"]["status"] == "ok"
    vlayout = client.get("/v1/workspace/dashboard", headers=vh).json()["layout"]
    assert all(vw[i["id"]]["status"] == "ok" for i in vlayout["items"])

    # Owner saves a layout; widgets the viewer cannot see are dropped from the viewer's own saves.
    saved = client.put(
        "/v1/workspace/dashboard/layout",
        headers=oh,
        json={
            "items": [{"id": "api_requests_7d", "size": "l"}, {"id": "members_total", "size": "s"}],
            "version": 0,
        },
    )
    assert saved.status_code == 200 and saved.json()["version"] == 1
    again = client.get("/v1/workspace/dashboard", headers=oh).json()["layout"]
    assert again == {
        "items": [{"id": "api_requests_7d", "size": "l"}, {"id": "members_total", "size": "s"}],
        "version": 1,
        "is_default": False,
    }
    conflict = client.put("/v1/workspace/dashboard/layout", headers=oh, json={"items": [], "version": 0})
    assert conflict.status_code == 409
    dup = client.put(
        "/v1/workspace/dashboard/layout",
        headers=oh,
        json={
            "items": [{"id": "members_total", "size": "s"}, {"id": "members_total", "size": "m"}],
            "version": 1,
        },
    )
    assert dup.status_code == 400
    vsave = client.put(
        "/v1/workspace/dashboard/layout",
        headers=vh,
        json={
            "items": [
                {"id": "api_requests_7d", "size": "l"},
                {"id": "members_total", "size": "m"},
                {"id": "calls_total", "size": "s"},
            ],
            "version": 0,
        },
    )
    assert vsave.json()["items"] == [{"id": "members_total", "size": "m"}]
    reset = client.delete("/v1/workspace/dashboard/layout", headers=oh).json()
    assert reset["items"][0]["id"] == "workspace_readiness" and reset["version"] == 2


def test_workspace_search_is_scoped_escaped_and_permissioned(client: TestClient) -> None:
    email_a, a = new_user(client, workspace="Search A")
    ah = auth(a["access_token"])
    client.post("/v1/workspace/api-keys", headers=ah, json={"name": "Billing sync"})
    _, b = new_user(client, workspace="Search B")
    bh = auth(b["access_token"])
    client.post("/v1/workspace/api-keys", headers=bh, json={"name": "Billing secret"})

    found = client.get("/v1/workspace/search", headers=ah, params={"q": "billing"}).json()
    assert [r["title"] for r in found if r["type"] == "api_key"] == ["Billing sync"]
    me_hits = client.get("/v1/workspace/search", headers=ah, params={"q": email_a[:8]}).json()
    assert any(r["type"] == "member" for r in me_hits)
    assert client.get("/v1/workspace/search", headers=ah, params={"q": "%"}).status_code == 400
    assert client.get("/v1/workspace/search", headers=ah, params={"q": "%%"}).json() == []
    assert client.get("/v1/workspace/search", headers=ah, params={"q": "__"}).json() == []
    assert client.get("/v1/workspace/search", headers=ah, params={"q": "x" * 81}).status_code == 400


def test_turning_mfa_on_ends_password_only_sessions(client: TestClient) -> None:
    email, a = new_user(client)
    b = login(client, email)
    enable_mfa(client, a["access_token"])
    me(client, a["access_token"])  # the session that enrolled is now an MFA session
    assert client.get("/v1/me", headers=auth(b["access_token"])).status_code == 401
    assert client.post("/v1/auth/refresh", json={"refresh_token": b["refresh_token"]}).status_code == 401


def test_recovery_codes_unlock_disable_and_regenerate_without_the_device(client: TestClient) -> None:
    email, t = new_user(client)
    _, codes = enable_mfa(client, t["access_token"])
    h = auth(t["access_token"])
    both = client.post(
        "/v1/me/mfa/recovery-codes", headers=h, json={"code": "123456", "recovery_code": codes[0]}
    )
    assert both.status_code == 400
    fresh = client.post("/v1/me/mfa/recovery-codes", headers=h, json={"recovery_code": codes[0]})
    assert fresh.status_code == 200, fresh.text
    new_codes = fresh.json()["recovery_codes"]
    assert set(new_codes).isdisjoint(codes)
    old = client.post("/v1/me/mfa/disable", headers=h, json={"password": PW, "recovery_code": codes[1]})
    assert old.status_code == 401 and old.json()["error"]["code"] == "invalid_code"  # old set is gone
    off = client.post("/v1/me/mfa/disable", headers=h, json={"password": PW, "recovery_code": new_codes[0]})
    assert off.status_code == 200, off.text
    assert client.post("/v1/auth/login", json={"email": email, "password": PW}).json()["status"] == "ok"


def test_removing_a_member_revokes_their_keys_and_failed_key_calls_are_logged(
    client: TestClient, super_engine: Engine
) -> None:
    _, owner = new_user(client, workspace="Keys team")
    oh = auth(owner["access_token"])
    admin_email = addr()
    client.post("/v1/workspace/invitations", headers=oh, json={"email": admin_email, "role": "admin"})
    token = link_token(last_email(super_engine, admin_email, "invitation")["url"])
    signup(client, admin_email)
    at = login(client, admin_email)
    ah = auth(
        client.post("/v1/invitations/accept", headers=auth(at["access_token"]), json={"token": token}).json()[
            "access_token"
        ]
    )
    key = client.post("/v1/workspace/api-keys", headers=ah, json={"name": "Admin key"}).json()
    kh = auth(key["token"])
    assert client.get("/v1/workspace", headers=kh).status_code == 200
    admin_id = next(
        m["user_id"] for m in client.get("/v1/workspace/members", headers=oh).json() if m["role"] == "admin"
    )
    assert client.delete(f"/v1/workspace/members/{admin_id}", headers=oh).status_code == 200
    assert client.get("/v1/workspace", headers=kh).status_code == 401
    listed = {k["id"]: k for k in client.get("/v1/workspace/api-keys", headers=oh).json()}
    assert listed[key["id"]]["revoked_at"] is not None
    with super_engine.connect() as conn:
        statuses = [
            r.status
            for r in conn.execute(
                text("SELECT status FROM codify.api_request_log WHERE key_id = :k ORDER BY id"),
                {"k": key["id"]},
            )
        ]
    assert statuses == [200, 401]


def test_worker_only_functions_are_not_callable_by_the_api_role(app_engine: Engine) -> None:
    worker_url = os.environ.get("CODIFY_TEST_WORKER_URL", "")
    if not worker_url:
        pytest.skip("CODIFY_TEST_WORKER_URL not set")
    from codify_core.db.engine import make_engine

    with app_engine.connect() as conn:
        for sql in (
            "SELECT * FROM email_claim(1)",
            "SELECT * FROM vault_stale_totp('x', 1)",
            "SELECT count(*) FROM pending_signups",
        ):
            with pytest.raises(DBAPIError, match="permission denied"):
                conn.execute(text(sql))
            conn.rollback()
    worker = make_engine(worker_url, pool_size=1)
    try:
        with worker.connect() as conn:
            conn.execute(text("SELECT * FROM vault_stale_totp('x', 1)")).all()
            conn.rollback()
    finally:
        worker.dispose()


def test_bff_requests_without_an_address_share_a_bounded_bucket(
    app_engine: Engine, factory: sessionmaker[Session], rclient: redis.Redis
) -> None:
    idn = make_identity(
        factory,
        rclient,
        bff_shared_secret=SecretStr("bff-test-secret"),
        rl_login_per_ip=2,
        rl_unknown_ip_multiplier=2,
    )
    c = make_client(app_engine, idn)
    bff = {"x-codify-bff": "bff-test-secret"}
    statuses = [
        c.post(
            "/v1/auth/login", headers=bff, json={"email": addr(), "password": "wrong password here"}
        ).status_code
        for _ in range(5)
    ]
    assert statuses == [401, 401, 401, 401, 429]
    # A trusted address gets its own bucket, and IPv6 neighbours in one /64 share one.
    v6 = {**bff, "x-codify-client-ip": "2001:db8:1:2::10"}
    v6b = {**bff, "x-codify-client-ip": "2001:db8:1:2::99"}
    assert (
        c.post("/v1/auth/login", headers=v6, json={"email": addr(), "password": "x" * 12}).status_code == 401
    )
    assert (
        c.post("/v1/auth/login", headers=v6b, json={"email": addr(), "password": "x" * 12}).status_code == 401
    )
    assert (
        c.post("/v1/auth/login", headers=v6, json={"email": addr(), "password": "x" * 12}).status_code == 429
    )
    # A forged BFF header is ignored: the caller is limited by its own socket address instead.
    forged = {"x-codify-bff": "wrong", "x-codify-client-ip": "198.51.100.7"}
    assert (
        c.post("/v1/auth/login", headers=forged, json={"email": addr(), "password": "x" * 12}).status_code
        == 401
    )


def test_one_address_cannot_lock_the_owner_out_of_sign_in(
    app_engine: Engine, factory: sessionmaker[Session], rclient: redis.Redis
) -> None:
    idn = make_identity(
        factory, rclient, bff_shared_secret=SecretStr("bff-test-secret"), rl_login_per_account=3
    )
    c = make_client(app_engine, idn)
    email, _ = new_user(c)
    attacker = {"x-codify-bff": "bff-test-secret", "x-codify-client-ip": "203.0.113.50"}
    owner = {"x-codify-bff": "bff-test-secret", "x-codify-client-ip": "198.51.100.20"}
    attempts = [
        c.post(
            "/v1/auth/login", headers=attacker, json={"email": email, "password": "wrong password here"}
        ).status_code
        for _ in range(4)
    ]
    assert attempts[-1] == 429
    ok = c.post("/v1/auth/login", headers=owner, json={"email": email, "password": PW})
    assert ok.status_code == 200 and ok.json()["status"] == "ok"


def test_signup_purge_is_worker_only_and_removes_old_rows(super_engine: Engine, client: TestClient) -> None:
    worker_url = os.environ.get("CODIFY_TEST_WORKER_URL", "")
    if not worker_url:
        pytest.skip("CODIFY_TEST_WORKER_URL not set")
    from codify_core.db.engine import make_engine

    old = addr()
    request_signup(client, old)
    with super_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE codify.pending_signups SET expires_at = now() - interval '8 days' WHERE email_norm = :e"
            ),
            {"e": old},
        )
    worker = make_engine(worker_url, pool_size=1)
    try:
        with worker.begin() as conn:
            assert conn.execute(text("SELECT auth_purge_signups()")).scalar_one() >= 1
    finally:
        worker.dispose()
    with super_engine.connect() as conn:
        left = conn.execute(
            text("SELECT count(*) FROM codify.pending_signups WHERE email_norm = :e"), {"e": old}
        ).scalar_one()
    assert left == 0
