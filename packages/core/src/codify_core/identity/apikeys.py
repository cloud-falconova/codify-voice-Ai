"""Developer API keys: hashed, scoped, expiring, rotatable; shown once at creation/rotation."""

from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import text

from codify_core.db.engine import tenant_transaction
from codify_core.errors import NotFoundError
from codify_core.identity import audit, idempotency
from codify_core.identity.errors import FieldError
from codify_core.identity.rbac import (
    RANK,
    SCOPE_ROLE,
    SCOPES,
    ForbiddenError,
    Principal,
    Scope,
    require,
    require_user,
)
from codify_core.identity.service import Identity
from codify_core.security.tokens import digest

_PREFIX_ALPHABET = "abcdefghijkmnopqrstuvwxyz23456789"


def _token() -> tuple[str, str]:
    prefix = "".join(secrets.choice(_PREFIX_ALPHABET) for _ in range(8))
    return prefix, f"cvk_{prefix}_{secrets.token_urlsafe(32)}"


def _tx(idn: Identity, p: Principal) -> Any:
    return tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role)


def create(
    idn: Identity,
    p: Principal,
    *,
    name: str,
    scopes: list[Scope],
    expires_in_days: int,
    calling_consent_attested: bool,
    idempotency_key: str | None = None,
) -> tuple[dict[str, Any], bool]:
    require_user(p)
    require(p, "developers.manage")
    chosen: list[Scope] = ["read", *sorted({s for s in scopes if s != "read"}, key=SCOPES.index)]
    for sc in chosen:
        if RANK[SCOPE_ROLE[sc]] > RANK[p.role]:
            raise ForbiddenError(f"Your role cannot grant {sc}.")
    if "calls:write" in chosen and not calling_consent_attested:
        raise FieldError(
            "calling_consent_attested",
            "Confirm that calls placed with this key only reach people who consented.",
        )
    with _tx(idn, p) as s:

        def make() -> dict[str, Any]:
            prefix, token = _token()
            key_id = uuid.uuid4()
            expires = datetime.now(UTC) + timedelta(days=expires_in_days)
            s.execute(
                text(
                    "INSERT INTO api_keys (id, org_id, name, prefix, key_hash, scopes, created_by,"
                    " expires_at)"
                    " VALUES (:id, :o, :n, :p, :h, :sc, :by, :exp)"
                ),
                {
                    "id": key_id,
                    "o": p.org_id,
                    "n": name,
                    "p": prefix,
                    "h": digest(token),
                    "sc": chosen,
                    "by": p.user_id,
                    "exp": expires,
                },
            )
            audit.record(
                s,
                p,
                "api_key.created",
                target_type="api_key",
                target_id=str(key_id),
                metadata={"scopes": chosen},
            )
            return {
                "id": str(key_id),
                "name": name,
                "prefix": prefix,
                "scopes": chosen,
                "expires_at": expires.isoformat(),
                "token": token,
            }

        body = {"name": name, "scopes": chosen, "expires_in_days": expires_in_days}
        return idempotency.run(s, p, idempotency_key, "api_key.create", body, make)


def list_keys(idn: Identity, p: Principal) -> list[dict[str, Any]]:
    require(p, "developers.read")
    with _tx(idn, p) as s:
        rows = s.execute(
            text(
                "SELECT id, name, prefix, scopes, created_at, expires_at, revoked_at, last_used_at,"
                " CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at <= now() THEN 'expired'"
                " ELSE 'active' END AS state FROM api_keys WHERE org_id = :o ORDER BY created_at DESC"
            ),
            {"o": p.org_id},
        ).all()
    return [
        {
            "id": str(r.id),
            "name": r.name,
            "prefix": r.prefix,
            "scopes": list(r.scopes),
            "created_at": r.created_at.isoformat(),
            "expires_at": r.expires_at.isoformat(),
            "revoked_at": r.revoked_at.isoformat() if r.revoked_at else None,
            "last_used_at": r.last_used_at.isoformat() if r.last_used_at else None,
            "state": r.state,
        }
        for r in rows
    ]


def revoke(idn: Identity, p: Principal, key_id: uuid.UUID) -> None:
    require_user(p)
    require(p, "developers.manage")
    with _tx(idn, p) as s:
        done = s.execute(
            text("UPDATE api_keys SET revoked_at = now() WHERE id = :id AND revoked_at IS NULL"),
            {"id": key_id},
        )
        if getattr(done, "rowcount", 0) != 1:
            raise NotFoundError()
        audit.record(s, p, "api_key.revoked", target_type="api_key", target_id=str(key_id))


def rotate(idn: Identity, p: Principal, key_id: uuid.UUID) -> dict[str, Any]:
    """Replace the secret in place. The old secret stops working when this commits."""
    require_user(p)
    require(p, "developers.manage")
    prefix, token = _token()
    with _tx(idn, p) as s:
        row = s.execute(
            text(
                "UPDATE api_keys SET key_hash = :h, prefix = :p WHERE id = :id"
                " AND revoked_at IS NULL AND expires_at > now() RETURNING name, scopes, expires_at"
            ),
            {"h": digest(token), "p": prefix, "id": key_id},
        ).first()
        if row is None:
            raise NotFoundError()
        audit.record(s, p, "api_key.rotated", target_type="api_key", target_id=str(key_id))
    return {
        "id": str(key_id),
        "name": row.name,
        "prefix": prefix,
        "scopes": list(row.scopes),
        "expires_at": row.expires_at.isoformat(),
        "token": token,
    }


def log_request(idn: Identity, p: Principal, *, method: str, path: str, status: int, request_id: str) -> None:
    if p.api_key_id is None:
        return
    with _tx(idn, p) as s:
        s.execute(
            text(
                "INSERT INTO api_request_log (org_id, key_id, method, path, status, request_id)"
                " VALUES (:o, :k, :m, :p, :st, :rid)"
            ),
            {"o": p.org_id, "k": p.api_key_id, "m": method, "p": path[:300], "st": status, "rid": request_id},
        )
