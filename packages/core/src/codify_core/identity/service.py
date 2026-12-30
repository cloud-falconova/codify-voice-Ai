"""Authentication use cases (ADR 0006): signup, login, MFA, refresh rotation, logout, password
reset, workspace switching and request authentication.

Tenant context is only ever set from authenticated values: a verified access token, or ids
returned by the credential resolution functions for a presented secret.
"""

from __future__ import annotations

import re
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from codify_core.config import Settings
from codify_core.db.engine import global_transaction, tenant_transaction, user_transaction
from codify_core.errors import NotFoundError
from codify_core.identity import audit, email
from codify_core.identity.errors import (
    FieldError,
    InactiveApiKeyError,
    InvalidCodeError,
    InvalidCredentialsError,
    InvalidLinkError,
    RefreshInProgressError,
    UnauthenticatedError,
)
from codify_core.identity.rbac import Principal, Role, Scope, key_role
from codify_core.security import passwords, totp
from codify_core.security.keys import parse_keyring
from codify_core.security.ratelimit import RateLimiter, ip_subject
from codify_core.security.tokens import InvalidTokenError, TokenSigner, digest, new_secret
from codify_core.security.vault import Vault

NIL = uuid.UUID(int=0)
_EMAIL = re.compile(r"^[^\s@<>()\[\]\\,;:\"]+@[^\s@<>()\[\]\\,;:\"]+\.[^\s@<>()\[\]\\,;:\"]{2,}$")
RESET_TTL = timedelta(minutes=30)


def normalise_email(value: str) -> str:
    e = value.strip().lower()
    if len(e) > 254 or not _EMAIL.match(e):
        raise FieldError("email", "Enter a valid email address.")
    return e


def totp_aad(user_id: uuid.UUID) -> str:
    return f"user:{user_id}:totp"


@dataclass(frozen=True)
class Tokens:
    access_token: str
    refresh_token: str
    expires_in: int
    session_id: uuid.UUID


@dataclass(frozen=True)
class LoginResult:
    status: Literal["ok", "mfa_required"]
    tokens: Tokens | None = None
    mfa_token: str | None = None


@dataclass(frozen=True)
class Actor:
    """An authenticated user session. ``org_id``/``role`` are None when no workspace is active."""

    user_id: uuid.UUID
    session_id: uuid.UUID
    org_id: uuid.UUID | None
    role: Role | None

    def principal(self) -> Principal | None:
        if self.org_id is None or self.role is None:
            return None
        return Principal(self.user_id, self.org_id, self.role, session_id=self.session_id)


class Identity:
    def __init__(
        self,
        settings: Settings,
        factory: sessionmaker[Session],
        limiter: RateLimiter,
        redis_client: Any,
        *,
        signer: TokenSigner | None = None,
        vault: Vault | None = None,
    ) -> None:
        self.settings = settings
        self.factory = factory
        self.limiter = limiter
        self.redis = redis_client
        allow_ephemeral = settings.env != "production"
        self.signer = signer or TokenSigner(
            parse_keyring(
                settings.auth_signing_keys.get_secret_value(), purpose="auth", allow_ephemeral=allow_ephemeral
            )
        )
        self.vault = vault or Vault.from_settings(settings)

    # ------------------------------------------------------------------ rate-limit helpers

    def _ip_limit(self, bucket: str, client_ip: str | None, *, limit: int, window_seconds: int) -> str:
        """Count one attempt for the client address and return the subject used. Requests that carry
        no address (BFF without a trusted proxy) share one bucket with a higher limit, which still
        bounds Argon2id CPU and outgoing email."""
        subject = ip_subject(client_ip)
        if subject is None:
            limit *= self.settings.rl_unknown_ip_multiplier
            subject = "unknown-address"
        self.limiter.hit(bucket, subject, limit=limit, window_seconds=window_seconds)
        return subject

    # ------------------------------------------------------------------ signup / login

    def signup(
        self, *, name: str, email_addr: str, password: str, org_name: str, client_ip: str | None
    ) -> None:
        """Start a signup. Nothing is created until the mailbox owner opens the activation link, so an
        address cannot be claimed by someone else and the response never reveals whether it exists."""
        self._ip_limit("signup_ip", client_ip, limit=self.settings.rl_signup_per_ip, window_seconds=3600)
        email_norm = normalise_email(email_addr)
        problem = passwords.policy_error(password, email=email_norm)
        if problem:
            raise FieldError("password", problem)
        # Counted after validation, so fixing a weak password never locks the person out.
        self.limiter.hit(
            "signup_acct", email_norm, limit=self.settings.rl_signup_per_account, window_seconds=3600
        )
        password_hash = passwords.hash_password(password)  # always paid, so both paths cost the same
        token = new_secret("cva")
        with global_transaction(self.factory) as s:
            existing = s.execute(text("SELECT id FROM auth_find_user(:e)"), {"e": email_norm}).first()
            if existing is not None:
                email.enqueue(
                    s,
                    to=email_norm,
                    template="signup_existing",
                    params={"url": f"{self.settings.public_web_url}/login"},
                )
                audit.auth_event(s, "signup.existing", subject=email_norm)
                return
            s.execute(
                text(
                    "INSERT INTO pending_signups (id, email, email_norm, name, org_name, password_hash,"
                    " token_hash, expires_at) VALUES (:id, :email, :norm, :name, :org, :h, :th,"
                    " now() + make_interval(hours => 24))"
                ),
                {
                    "id": uuid.uuid4(),
                    "email": email_addr.strip(),
                    "norm": email_norm,
                    "name": name,
                    "org": org_name,
                    "h": password_hash,
                    "th": digest(token),
                },
            )
            email.enqueue(
                s,
                to=email_addr.strip(),
                template="signup_verify",
                params={"url": f"{self.settings.public_web_url}/activate?token={token}"},
            )
            audit.auth_event(s, "signup.requested", subject=email_norm)

    def activate_signup(self, token: str, password: str) -> None:
        """Create the account from a pending signup. The person opening the link must also know the
        password chosen at signup, so a stranger's pending signup cannot be activated by the mailbox
        owner (who would then hold an account whose password someone else knows). Single use; the
        first activation for an address cancels every other pending signup for it."""
        with global_transaction(self.factory) as s:
            row = s.execute(
                text(
                    "SELECT signup_id, email, email_norm, name, org_name, password_hash"
                    " FROM auth_resolve_signup(:h)"
                ),
                {"h": digest(token)},
            ).first()
        if row is None:
            raise InvalidLinkError()
        self.limiter.hit("activate", digest(token), limit=self.settings.rl_mfa_per_user, window_seconds=900)
        if not passwords.verify_password(row.password_hash, password):
            raise FieldError("password", "That isn't the password chosen when this account was started.")
        user_id, org_id = uuid.uuid4(), uuid.uuid4()
        try:
            with tenant_transaction(self.factory, org_id=org_id, user_id=user_id, role="owner") as s:
                if not s.execute(text("SELECT auth_consume_signup(:id)"), {"id": row.signup_id}).scalar():
                    raise InvalidLinkError()
                s.execute(
                    text(
                        "INSERT INTO users (id, email, email_norm, name, password_hash)"
                        " VALUES (:id, :email, :norm, :name, :h)"
                    ),
                    {
                        "id": user_id,
                        "email": row.email,
                        "norm": row.email_norm,
                        "name": row.name,
                        "h": row.password_hash,
                    },
                )
                s.execute(
                    text("INSERT INTO organizations (id, name) VALUES (:id, :n)"),
                    {"id": org_id, "n": row.org_name},
                )
                s.execute(
                    text("INSERT INTO memberships (org_id, user_id, role) VALUES (:o, :u, 'owner')"),
                    {"o": org_id, "u": user_id},
                )
                p = Principal(user_id, org_id, "owner")
                audit.record(s, p, "org.created", target_type="organization", target_id=str(org_id))
                audit.auth_event(s, "signup.created", user_id=user_id)
        except IntegrityError:
            raise InvalidLinkError() from None  # the address became an account through another link

    def login(
        self, *, email_addr: str, password: str, client_ip: str | None, user_agent: str = ""
    ) -> LoginResult:
        ip = self._ip_limit("login_ip", client_ip, limit=self.settings.rl_login_per_ip, window_seconds=900)
        try:
            email_norm = normalise_email(email_addr)
        except FieldError:
            passwords.verify_password(None, password)
            raise InvalidCredentialsError() from None
        # Per account AND address: guessing from one place is slowed quickly, while a stranger
        # elsewhere cannot lock the owner out; a higher account-wide cap bounds distributed guessing.
        self.limiter.hit(
            "login_acct", f"{email_norm}|{ip}", limit=self.settings.rl_login_per_account, window_seconds=900
        )
        self.limiter.hit(
            "login_acct_any", email_norm, limit=self.settings.rl_login_per_account_any_ip, window_seconds=900
        )
        with global_transaction(self.factory) as s:
            row = s.execute(
                text("SELECT id, password_hash, mfa_enabled, disabled FROM auth_find_user(:e)"),
                {"e": email_norm},
            ).first()
        ok = passwords.verify_password(row.password_hash if row else None, password)
        if row is None or not ok or row.disabled:
            with global_transaction(self.factory) as s:
                audit.auth_event(s, "login.failed", subject=email_norm)
            raise InvalidCredentialsError()
        user_id: uuid.UUID = row.id
        if passwords.needs_rehash(row.password_hash):
            with user_transaction(self.factory, user_id=user_id) as s:
                s.execute(
                    text("UPDATE users SET password_hash = :h WHERE id = :u"),
                    {"h": passwords.hash_password(password), "u": user_id},
                )
        self.limiter.reset("login_acct", f"{email_norm}|{ip}")
        if row.mfa_enabled:
            return LoginResult("mfa_required", mfa_token=self.signer.mfa_challenge(user_id=user_id))
        return LoginResult("ok", tokens=self._new_session(user_id, "password", user_agent))

    def verify_mfa(
        self,
        *,
        mfa_token: str,
        code: str | None,
        recovery_code: str | None,
        user_agent: str = "",
    ) -> Tokens:
        try:
            user_id, jti = self.signer.verify_mfa_challenge(mfa_token)
        except InvalidTokenError:
            raise UnauthenticatedError("Your sign-in expired. Please sign in again.") from None
        self.limiter.hit_id("mfa_signin", user_id, limit=self.settings.rl_mfa_per_user, window_seconds=300)
        # Daily cap on WRONG codes only (successful sign-ins never count against it).
        self.limiter.check_id("mfa_fail_day", user_id, limit=self.settings.rl_mfa_per_user_day)
        accepted = False
        with user_transaction(self.factory, user_id=user_id) as s:
            row = s.execute(
                text(
                    "SELECT mfa_totp_secret, mfa_last_step, disabled_at FROM users WHERE id = :u FOR UPDATE"
                ),
                {"u": user_id},
            ).first()
            if row is not None and row.mfa_totp_secret and row.disabled_at is None:
                if code:
                    accepted = self._consume_totp(s, user_id, row.mfa_totp_secret, row.mfa_last_step, code)
                elif recovery_code:
                    accepted = self.consume_recovery_code(s, user_id, recovery_code)
            if accepted:
                # The challenge token is single use; claiming it inside the transaction means a
                # replayed challenge rolls back the step/recovery-code consumption too.
                if not self.redis.set(f"mfa-challenge:{jti}", "1", nx=True, ex=600):
                    raise UnauthenticatedError("Your sign-in expired. Please sign in again.")
                audit.auth_event(
                    s, "mfa.verified", user_id=user_id, detail={"method": "totp" if code else "recovery"}
                )
            else:
                audit.auth_event(s, "mfa.failed", user_id=user_id)
        if not accepted:
            self.limiter.hit_id(
                "mfa_fail_day", user_id, limit=self.settings.rl_mfa_per_user_day, window_seconds=86400
            )
            raise InvalidCodeError()
        return self._new_session(user_id, "mfa", user_agent)

    def _consume_totp(
        self, s: Session, user_id: uuid.UUID, sealed: str, last_step: int | None, code: str
    ) -> bool:
        secret = self.vault.open(sealed, aad=totp_aad(user_id)).decode()
        step = totp.match_step(secret, code)
        if step is None or (last_step is not None and step <= last_step):
            return False  # wrong, or already used in this (or a later) time step: replay
        done = s.execute(
            text(
                "UPDATE users SET mfa_last_step = :st WHERE id = :u"
                " AND (mfa_last_step IS NULL OR mfa_last_step < :st)"
            ),
            {"st": step, "u": user_id},
        )
        return bool(getattr(done, "rowcount", 0) == 1)

    def consume_recovery_code(self, s: Session, user_id: uuid.UUID, code: str) -> bool:
        candidate = totp.normalise_recovery_code(code)
        rows = s.execute(
            text(
                "SELECT id, code_hash FROM mfa_recovery_codes"
                " WHERE user_id = :u AND used_at IS NULL FOR UPDATE"
            ),
            {"u": user_id},
        ).all()
        for r in rows:
            if passwords.verify_password(r.code_hash, candidate):
                done = s.execute(
                    text("UPDATE mfa_recovery_codes SET used_at = now() WHERE id = :id AND used_at IS NULL"),
                    {"id": r.id},
                )
                return bool(getattr(done, "rowcount", 0) == 1)
        return False

    def _new_session(self, user_id: uuid.UUID, level: str, user_agent: str) -> Tokens:
        session_id = uuid.uuid4()
        refresh = new_secret("crt")
        now = datetime.now(UTC)
        expires = now + timedelta(seconds=self.settings.session_absolute_ttl_seconds)
        with user_transaction(self.factory, user_id=user_id) as s:
            org = s.execute(
                text("SELECT org_id FROM memberships WHERE user_id = :u ORDER BY created_at, org_id LIMIT 1"),
                {"u": user_id},
            ).scalar()
            s.execute(
                text(
                    "INSERT INTO auth_sessions (id, user_id, org_id, auth_level, user_agent, expires_at)"
                    " VALUES (:id, :u, :o, :lvl, :ua, :exp)"
                ),
                {
                    "id": session_id,
                    "u": user_id,
                    "o": org,
                    "lvl": level,
                    "ua": user_agent[:300] or None,
                    "exp": expires,
                },
            )
            self._insert_refresh(s, session_id, user_id, refresh, min(expires, now + self._refresh_ttl))
            audit.auth_event(s, "login.succeeded", user_id=user_id, detail={"level": level})
        return self._tokens(user_id, session_id, org, refresh)

    @property
    def _refresh_ttl(self) -> timedelta:
        return timedelta(seconds=self.settings.refresh_token_ttl_seconds)

    @staticmethod
    def _insert_refresh(
        s: Session, session_id: uuid.UUID, user_id: uuid.UUID, token: str, expires: datetime
    ) -> None:
        s.execute(
            text(
                "INSERT INTO refresh_tokens (id, session_id, user_id, token_hash, expires_at)"
                " VALUES (:id, :sid, :u, :h, :exp)"
            ),
            {"id": uuid.uuid4(), "sid": session_id, "u": user_id, "h": digest(token), "exp": expires},
        )

    def _tokens(
        self, user_id: uuid.UUID, session_id: uuid.UUID, org: uuid.UUID | None, refresh: str
    ) -> Tokens:
        ttl = self.settings.access_token_ttl_seconds
        access = self.signer.access_token(user_id=user_id, session_id=session_id, org_id=org or NIL, ttl=ttl)
        return Tokens(access, refresh, ttl, session_id)

    # ------------------------------------------------------------------ refresh / logout

    def refresh(self, refresh_token: str) -> Tokens:
        with global_transaction(self.factory) as s:
            row = s.execute(
                text(
                    "SELECT token_id, session_id, user_id, used_at, expires_at, session_live"
                    " FROM auth_resolve_refresh(:h)"
                ),
                {"h": digest(refresh_token)},
            ).first()
        if row is None or not row.session_live:
            raise UnauthenticatedError()
        now = datetime.now(UTC)
        reuse = False
        org: uuid.UUID | None = None
        new_refresh = new_secret("crt")
        with user_transaction(self.factory, user_id=row.user_id) as s:
            if row.used_at is not None:
                if now - row.used_at <= timedelta(seconds=self.settings.refresh_reuse_grace_seconds):
                    # A retry inside the grace window (parallel requests, a lost response): hand back
                    # the successor that was issued, instead of ending the session.
                    sealed = s.execute(
                        text("SELECT successor_sealed FROM refresh_tokens WHERE id = :id"),
                        {"id": row.token_id},
                    ).scalar()
                    if not sealed:
                        raise RefreshInProgressError()
                    new_refresh = self.vault.open(sealed, aad=f"refresh-successor:{row.token_id}").decode()
                    org = self._valid_org(
                        s,
                        row.user_id,
                        s.execute(
                            text("SELECT org_id FROM auth_sessions WHERE id = :sid"), {"sid": row.session_id}
                        ).scalar(),
                    )
                else:
                    # Reuse of a rotated token after the window: assume theft, revoke the family.
                    self._revoke_sessions(s, "id = :sid", {"sid": row.session_id}, "refresh_reuse")
                    s.execute(
                        text("UPDATE refresh_tokens SET successor_sealed = NULL WHERE session_id = :sid"),
                        {"sid": row.session_id},
                    )
                    audit.auth_event(
                        s,
                        "refresh.reuse_detected",
                        user_id=row.user_id,
                        detail={"session": str(row.session_id)},
                    )
                    reuse = True
            elif row.expires_at <= now:
                raise UnauthenticatedError()
            else:
                claimed = s.execute(
                    text(
                        "UPDATE refresh_tokens SET used_at = now(), successor_sealed = :succ"
                        " WHERE id = :id AND used_at IS NULL"
                    ),
                    {
                        "id": row.token_id,
                        "succ": self.vault.seal(
                            new_refresh.encode(), aad=f"refresh-successor:{row.token_id}"
                        ),
                    },
                )
                if getattr(claimed, "rowcount", 0) != 1:
                    raise RefreshInProgressError()
                sess = s.execute(
                    text(
                        "SELECT org_id, expires_at FROM auth_sessions"
                        " WHERE id = :sid AND revoked_at IS NULL FOR UPDATE"
                    ),
                    {"sid": row.session_id},
                ).first()
                if sess is None:
                    raise UnauthenticatedError()
                org = self._valid_org(s, row.user_id, sess.org_id)
                s.execute(
                    text("UPDATE auth_sessions SET last_used_at = now(), org_id = :o WHERE id = :sid"),
                    {"o": org, "sid": row.session_id},
                )
                self._insert_refresh(
                    s, row.session_id, row.user_id, new_refresh, min(sess.expires_at, now + self._refresh_ttl)
                )
                # Successors are only needed inside the grace window.
                s.execute(
                    text(
                        "UPDATE refresh_tokens SET successor_sealed = NULL WHERE session_id = :sid"
                        " AND successor_sealed IS NOT NULL AND used_at < now() - make_interval(secs => :g)"
                    ),
                    {"sid": row.session_id, "g": self.settings.refresh_reuse_grace_seconds},
                )
        if reuse:
            raise UnauthenticatedError()
        return self._tokens(row.user_id, row.session_id, org, new_refresh)

    @staticmethod
    def _valid_org(s: Session, user_id: uuid.UUID, org: uuid.UUID | None) -> uuid.UUID | None:
        """The session's org if the user is still a member, else their first remaining membership."""
        if org is not None:
            still = s.execute(
                text("SELECT 1 FROM memberships WHERE user_id = :u AND org_id = :o"), {"u": user_id, "o": org}
            ).first()
            if still:
                return org
        first: uuid.UUID | None = s.execute(
            text("SELECT org_id FROM memberships WHERE user_id = :u ORDER BY created_at, org_id LIMIT 1"),
            {"u": user_id},
        ).scalar()
        return first

    @staticmethod
    def _revoke_sessions(s: Session, where: str, params: dict[str, Any], reason: str) -> int:
        result = s.execute(
            text(
                f"UPDATE auth_sessions SET revoked_at = now(), revoke_reason = :reason "  # noqa: S608 - fixed fragments
                f"WHERE revoked_at IS NULL AND {where}"
            ),
            {**params, "reason": reason},
        )
        s.execute(
            text(
                "UPDATE refresh_tokens SET successor_sealed = NULL WHERE successor_sealed IS NOT NULL"  # noqa: S608
                " AND session_id IN (SELECT id FROM auth_sessions WHERE revoked_at IS NOT NULL"
                f" AND {where})"
            ),
            params,
        )
        return int(getattr(result, "rowcount", 0))

    def logout(self, actor: Actor) -> None:
        with user_transaction(self.factory, user_id=actor.user_id) as s:
            self._revoke_sessions(s, "id = :sid", {"sid": actor.session_id}, "logout")
            audit.auth_event(s, "logout", user_id=actor.user_id)

    def logout_all(self, actor: Actor) -> int:
        with user_transaction(self.factory, user_id=actor.user_id) as s:
            n = self._revoke_sessions(s, "user_id = :u", {"u": actor.user_id}, "logout_all")
            audit.auth_event(s, "logout.all", user_id=actor.user_id, detail={"sessions": n})
        return n

    # ------------------------------------------------------------------ password reset

    def request_password_reset(self, *, email_addr: str, client_ip: str | None) -> None:
        self._ip_limit("reset_ip", client_ip, limit=self.settings.rl_login_per_ip, window_seconds=3600)
        try:
            email_norm = normalise_email(email_addr)
        except FieldError:
            return
        self.limiter.hit(
            "reset_acct", email_norm, limit=self.settings.rl_reset_per_account, window_seconds=3600
        )
        with global_transaction(self.factory) as s:
            row = s.execute(text("SELECT id, disabled FROM auth_find_user(:e)"), {"e": email_norm}).first()
        if row is None or row.disabled:
            return
        token = new_secret("crs")
        with user_transaction(self.factory, user_id=row.id) as s:
            addr = s.execute(text("SELECT email FROM users WHERE id = :u"), {"u": row.id}).scalar_one()
            s.execute(
                text("UPDATE password_resets SET used_at = now() WHERE user_id = :u AND used_at IS NULL"),
                {"u": row.id},
            )
            s.execute(
                text(
                    "INSERT INTO password_resets (id, user_id, token_hash, expires_at)"
                    " VALUES (:id, :u, :h, now() + make_interval(mins => 30))"
                ),
                {"id": uuid.uuid4(), "u": row.id, "h": digest(token)},
            )
            email.enqueue(
                s,
                to=addr,
                template="password_reset",
                params={"url": f"{self.settings.public_web_url}/reset-password?token={token}"},
            )
            audit.auth_event(s, "password_reset.requested", user_id=row.id)

    def confirm_password_reset(self, *, token: str, new_password: str) -> None:
        with global_transaction(self.factory) as s:
            row = s.execute(
                text("SELECT reset_id, user_id FROM auth_resolve_reset(:h)"), {"h": digest(token)}
            ).first()
        if row is None:
            raise InvalidLinkError()
        with user_transaction(self.factory, user_id=row.user_id) as s:
            used = s.execute(
                text(
                    "UPDATE password_resets SET used_at = now()"
                    " WHERE id = :id AND used_at IS NULL AND expires_at > now()"
                ),
                {"id": row.reset_id},
            )
            if getattr(used, "rowcount", 0) != 1:
                raise InvalidLinkError()
            email_norm = s.execute(
                text("SELECT email_norm FROM users WHERE id = :u"), {"u": row.user_id}
            ).scalar_one()
            problem = passwords.policy_error(new_password, email=email_norm)
            if problem:
                raise FieldError("password", problem)  # rolls back: the link still works for a retry
            s.execute(
                text("UPDATE users SET password_hash = :h, password_changed_at = now() WHERE id = :u"),
                {"h": passwords.hash_password(new_password), "u": row.user_id},
            )
            n = self._revoke_sessions(s, "user_id = :u", {"u": row.user_id}, "password_reset")
            audit.auth_event(
                s, "password_reset.completed", user_id=row.user_id, detail={"sessions_revoked": n}
            )

    # ------------------------------------------------------------------ request authentication

    def authenticate_access(self, token: str) -> Actor:
        try:
            claims = self.signer.verify_access(token)
        except InvalidTokenError:
            raise UnauthenticatedError() from None
        with user_transaction(self.factory, user_id=claims.user_id) as s:
            row = s.execute(
                text(
                    "SELECT (s.revoked_at IS NULL AND s.expires_at > now()) AS live, u.disabled_at, m.role,"
                    " (u.mfa_enabled_at IS NULL OR s.auth_level = 'mfa') AS level_ok"
                    " FROM auth_sessions s JOIN users u ON u.id = s.user_id"
                    " LEFT JOIN memberships m ON m.user_id = s.user_id AND m.org_id = :org"
                    " WHERE s.id = :sid"
                ),
                {"sid": claims.session_id, "org": claims.org_id},
            ).first()
        # A password-only session cannot outlive the user turning two-step verification on.
        if row is None or not row.live or row.disabled_at is not None or not row.level_ok:
            raise UnauthenticatedError()
        role: Role | None = row.role
        return Actor(claims.user_id, claims.session_id, claims.org_id if role else None, role)

    def authenticate_api_key(self, token: str) -> Principal:
        with global_transaction(self.factory) as s:
            row = s.execute(
                text("SELECT key_id, org_id, created_by, active FROM auth_lookup_api_key(:h)"),
                {"h": digest(token)},
            ).first()
        if row is None:
            raise UnauthenticatedError("This API key is invalid, expired or revoked.")
        log_as = Principal(row.created_by, row.org_id, "viewer", api_key_id=row.key_id)
        if not row.active:
            raise InactiveApiKeyError(log_as)
        with tenant_transaction(self.factory, org_id=row.org_id, user_id=row.created_by, role="viewer") as s:
            k = s.execute(
                text(
                    "SELECT k.scopes, m.role, u.disabled_at FROM api_keys k"
                    " LEFT JOIN memberships m ON m.org_id = k.org_id AND m.user_id = k.created_by"
                    " LEFT JOIN users u ON u.id = k.created_by WHERE k.id = :id"
                ),
                {"id": row.key_id},
            ).first()
            if k is None or k.role is None or k.disabled_at is not None:
                raise InactiveApiKeyError(log_as)
            s.execute(
                text(
                    "UPDATE api_keys SET last_used_at = now() WHERE id = :id"
                    " AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')"
                ),
                {"id": row.key_id},
            )
        scopes: frozenset[Scope] = frozenset(k.scopes)
        return Principal(
            row.created_by, row.org_id, key_role(scopes, k.role), api_key_id=row.key_id, scopes=scopes
        )

    # ------------------------------------------------------------------ workspaces

    def switch_org(self, actor: Actor, org_id: uuid.UUID) -> str:
        with user_transaction(self.factory, user_id=actor.user_id) as s:
            role = s.execute(
                text("SELECT role FROM memberships WHERE user_id = :u AND org_id = :o"),
                {"u": actor.user_id, "o": org_id},
            ).scalar()
            if role is None:
                raise NotFoundError()
            s.execute(
                text("UPDATE auth_sessions SET org_id = :o WHERE id = :sid"),
                {"o": org_id, "sid": actor.session_id},
            )
        return self.signer.access_token(
            user_id=actor.user_id,
            session_id=actor.session_id,
            org_id=org_id,
            ttl=self.settings.access_token_ttl_seconds,
        )

    def create_org(self, actor: Actor, name: str) -> tuple[uuid.UUID, str]:
        org_id = uuid.uuid4()
        with tenant_transaction(self.factory, org_id=org_id, user_id=actor.user_id, role="owner") as s:
            s.execute(
                text("INSERT INTO organizations (id, name) VALUES (:id, :n)"), {"id": org_id, "n": name}
            )
            s.execute(
                text("INSERT INTO memberships (org_id, user_id, role) VALUES (:o, :u, 'owner')"),
                {"o": org_id, "u": actor.user_id},
            )
            audit.record(
                s,
                Principal(actor.user_id, org_id, "owner"),
                "org.created",
                target_type="organization",
                target_id=str(org_id),
            )
        return org_id, self.switch_org(actor, org_id)
