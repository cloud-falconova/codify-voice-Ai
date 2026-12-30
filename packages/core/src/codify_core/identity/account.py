"""The signed-in user's own account: profile, workspaces, sessions and MFA."""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from codify_core.db.engine import global_transaction, user_transaction
from codify_core.errors import ConflictError, NotFoundError
from codify_core.identity import audit
from codify_core.identity.errors import InvalidCodeError, InvalidPasswordError
from codify_core.identity.service import Actor, Identity, totp_aad
from codify_core.security import passwords, totp


@dataclass(frozen=True)
class Enrollment:
    secret: str
    otpauth_uri: str


def profile(idn: Identity, actor: Actor) -> dict[str, Any]:
    with user_transaction(idn.factory, user_id=actor.user_id) as s:
        u = s.execute(
            text("SELECT id, name, email, mfa_enabled_at IS NOT NULL AS mfa FROM users WHERE id = :u"),
            {"u": actor.user_id},
        ).one()
        orgs = s.execute(
            text(
                "SELECT o.id, o.name, m.role FROM memberships m JOIN organizations o ON o.id = m.org_id"
                " WHERE m.user_id = :u ORDER BY o.name, o.id"
            ),
            {"u": actor.user_id},
        ).all()
        level = s.execute(
            text("SELECT auth_level FROM auth_sessions WHERE id = :sid"), {"sid": actor.session_id}
        ).scalar()
    current = next((o for o in orgs if o.id == actor.org_id), None)
    return {
        "user": {"id": str(u.id), "name": u.name, "email": u.email, "mfa_enabled": bool(u.mfa)},
        "session": {"id": str(actor.session_id), "auth_level": level},
        "workspace": (
            {"id": str(current.id), "name": current.name, "role": current.role} if current else None
        ),
        "workspaces": [{"id": str(o.id), "name": o.name, "role": o.role} for o in orgs],
    }


def list_sessions(idn: Identity, actor: Actor) -> list[dict[str, Any]]:
    with user_transaction(idn.factory, user_id=actor.user_id) as s:
        rows = s.execute(
            text(
                "SELECT id, auth_level, user_agent, created_at, last_used_at FROM auth_sessions"
                " WHERE user_id = :u AND revoked_at IS NULL AND expires_at > now()"
                " ORDER BY last_used_at DESC LIMIT 50"
            ),
            {"u": actor.user_id},
        ).all()
    return [
        {
            "id": str(r.id),
            "auth_level": r.auth_level,
            "user_agent": r.user_agent,
            "created_at": r.created_at.isoformat(),
            "last_used_at": r.last_used_at.isoformat(),
            "current": r.id == actor.session_id,
        }
        for r in rows
    ]


def revoke_session(idn: Identity, actor: Actor, session_id: uuid.UUID) -> None:
    with user_transaction(idn.factory, user_id=actor.user_id) as s:
        done = s.execute(
            text(
                "UPDATE auth_sessions SET revoked_at = now(), revoke_reason = 'user_revoked'"
                " WHERE id = :sid AND revoked_at IS NULL"
            ),
            {"sid": session_id},
        )
        if getattr(done, "rowcount", 0) != 1:
            raise NotFoundError()
        audit.auth_event(s, "session.revoked", user_id=actor.user_id)


def _user_row(s: Session, user_id: uuid.UUID) -> Any:
    return s.execute(
        text(
            "SELECT email, password_hash, mfa_totp_secret, mfa_pending_secret, mfa_last_step"
            " FROM users WHERE id = :u FOR UPDATE"
        ),
        {"u": user_id},
    ).one()


def _store_recovery_codes(s: Session, user_id: uuid.UUID) -> list[str]:
    codes = totp.new_recovery_codes()
    s.execute(text("DELETE FROM mfa_recovery_codes WHERE user_id = :u"), {"u": user_id})
    for c in codes:
        s.execute(
            text("INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES (:u, :h)"),
            {"u": user_id, "h": passwords.hash_password(c)},
        )
    return codes


def _check_code(
    idn: Identity, s: Session, user_id: uuid.UUID, sealed: str, last: int | None, code: str
) -> int:
    secret = idn.vault.open(sealed, aad=totp_aad(user_id)).decode()
    step = totp.match_step(secret, code)
    if step is None or (last is not None and step <= last):
        raise InvalidCodeError()
    s.execute(text("UPDATE users SET mfa_last_step = :st WHERE id = :u"), {"st": step, "u": user_id})
    return step


def _second_factor(
    idn: Identity, s: Session, user_id: uuid.UUID, u: Any, code: str | None, recovery: str | None
) -> None:
    """A current authenticator code, or one unused recovery code (for people who lost their device)."""
    if code:
        _check_code(idn, s, user_id, u.mfa_totp_secret, u.mfa_last_step, code)
        return
    if recovery and idn.consume_recovery_code(s, user_id, recovery):
        return
    raise InvalidCodeError()


def _manage_limit(idn: Identity, actor: Actor) -> None:
    # Separate from the sign-in bucket, so failed sign-in attempts cannot lock the owner out of
    # managing their own second factor (and vice versa). Management is rare, so every attempt
    # counts towards the daily cap.
    idn.limiter.hit_id("mfa_manage", actor.user_id, limit=idn.settings.rl_mfa_per_user, window_seconds=300)
    idn.limiter.hit_id(
        "mfa_manage_day", actor.user_id, limit=idn.settings.rl_mfa_per_user_day, window_seconds=86400
    )


def begin_mfa(idn: Identity, actor: Actor, *, password: str) -> Enrollment:
    """Starting enrolment needs the account password, so a borrowed session cannot attach an
    attacker's authenticator."""
    _manage_limit(idn, actor)
    secret = totp.new_secret()
    with user_transaction(idn.factory, user_id=actor.user_id) as s:
        u = _user_row(s, actor.user_id)
        if not passwords.verify_password(u.password_hash, password):
            raise InvalidPasswordError()
        if u.mfa_totp_secret:
            raise ConflictError("Two-step verification is already on.")
        sealed = idn.vault.seal(secret.encode(), aad=totp_aad(actor.user_id))
        s.execute(
            text("UPDATE users SET mfa_pending_secret = :p WHERE id = :u"), {"p": sealed, "u": actor.user_id}
        )
    return Enrollment(secret, totp.provisioning_uri(secret, account=u.email))


def activate_mfa(idn: Identity, actor: Actor, code: str) -> list[str]:
    _manage_limit(idn, actor)
    with user_transaction(idn.factory, user_id=actor.user_id) as s:
        u = _user_row(s, actor.user_id)
        if u.mfa_totp_secret:
            raise ConflictError("Two-step verification is already on.")
        if not u.mfa_pending_secret:
            raise ConflictError("Start setting up two-step verification first.")
        _check_code(idn, s, actor.user_id, u.mfa_pending_secret, u.mfa_last_step, code)
        s.execute(
            text(
                "UPDATE users SET mfa_totp_secret = mfa_pending_secret, mfa_pending_secret = NULL,"
                " mfa_enabled_at = now() WHERE id = :u"
            ),
            {"u": actor.user_id},
        )
        codes = _store_recovery_codes(s, actor.user_id)
        s.execute(
            text("UPDATE auth_sessions SET auth_level = 'mfa' WHERE id = :sid"), {"sid": actor.session_id}
        )
        # Sessions that only passed the password step end now; they must sign in with the new factor.
        s.execute(
            text(
                "UPDATE auth_sessions SET revoked_at = now(), revoke_reason = 'mfa_enabled'"
                " WHERE user_id = :u AND id <> :sid AND revoked_at IS NULL"
            ),
            {"u": actor.user_id, "sid": actor.session_id},
        )
        audit.auth_event(s, "mfa.enabled", user_id=actor.user_id)
    return codes


def disable_mfa(
    idn: Identity, actor: Actor, *, password: str, code: str | None, recovery_code: str | None
) -> None:
    _manage_limit(idn, actor)
    with user_transaction(idn.factory, user_id=actor.user_id) as s:
        u = _user_row(s, actor.user_id)
        if not passwords.verify_password(u.password_hash, password):
            raise InvalidPasswordError()
        if not u.mfa_totp_secret:
            raise ConflictError("Two-step verification is already off.")
        _second_factor(idn, s, actor.user_id, u, code, recovery_code)
        s.execute(
            text(
                "UPDATE users SET mfa_totp_secret = NULL, mfa_pending_secret = NULL, mfa_enabled_at = NULL"
                " WHERE id = :u"
            ),
            {"u": actor.user_id},
        )
        s.execute(text("DELETE FROM mfa_recovery_codes WHERE user_id = :u"), {"u": actor.user_id})
        audit.auth_event(s, "mfa.disabled", user_id=actor.user_id)


def regenerate_recovery_codes(
    idn: Identity, actor: Actor, *, code: str | None, recovery_code: str | None
) -> list[str]:
    _manage_limit(idn, actor)
    with user_transaction(idn.factory, user_id=actor.user_id) as s:
        u = _user_row(s, actor.user_id)
        if not u.mfa_totp_secret:
            raise ConflictError("Turn on two-step verification first.")
        _second_factor(idn, s, actor.user_id, u, code, recovery_code)
        codes = _store_recovery_codes(s, actor.user_id)
        audit.auth_event(s, "mfa.recovery_codes_regenerated", user_id=actor.user_id)
    return codes


def rewrap_stale_secrets(idn: Identity, batch: int = 200) -> int:
    """Vault rotation: re-wrap every TOTP secret still under a non-active key. Idempotent."""
    done = 0
    while True:
        with global_transaction(idn.factory) as s:
            ids = list(
                s.execute(
                    text("SELECT user_id FROM vault_stale_totp(:kid, :n)"),
                    {"kid": idn.vault.active, "n": batch},
                ).scalars()
            )
        if not ids:
            return done
        for user_id in ids:
            with user_transaction(idn.factory, user_id=user_id) as s:
                u = _user_row(s, user_id)
                s.execute(
                    text("UPDATE users SET mfa_totp_secret = :a, mfa_pending_secret = :b WHERE id = :u"),
                    {
                        "a": idn.vault.rewrap(u.mfa_totp_secret) if u.mfa_totp_secret else None,
                        "b": idn.vault.rewrap(u.mfa_pending_secret) if u.mfa_pending_secret else None,
                        "u": user_id,
                    },
                )
            done += 1
