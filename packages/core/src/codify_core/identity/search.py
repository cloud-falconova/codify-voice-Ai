"""Workspace search over records the principal may see (members, invitations, API keys).

Matching is case-insensitive substring search with LIKE wildcards escaped, so user input is always
data. Each group is permission-checked and capped; results carry only display fields.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import text

from codify_core.db.engine import tenant_transaction
from codify_core.identity.errors import FieldError
from codify_core.identity.rbac import Principal, can
from codify_core.identity.service import Identity

LIMIT = 5


def _like(q: str) -> str:
    escaped = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def search(idn: Identity, p: Principal, query: str) -> list[dict[str, Any]]:
    q = " ".join(query.split())
    if not 2 <= len(q) <= 80:
        raise FieldError("q", "Type at least 2 characters.")
    pattern = _like(q.lower())
    results: list[dict[str, Any]] = []
    with tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role) as s:
        if can(p.role, "members.read"):
            for r in s.execute(
                text(
                    "SELECT user_id, name, email, role FROM member_profiles()"
                    " WHERE lower(name) LIKE :q ESCAPE '\\' OR email_norm LIKE :q ESCAPE '\\'"
                    " ORDER BY name LIMIT :n"
                ),
                {"q": pattern, "n": LIMIT},
            ):
                results.append(
                    {
                        "type": "member",
                        "id": str(r.user_id),
                        "title": r.name,
                        "subtitle": f"{r.email} · {r.role}",
                        "href": "/app/members",
                    }
                )
        if can(p.role, "members.manage"):
            for r in s.execute(
                text(
                    "SELECT id, email_norm, role FROM invitations WHERE org_id = :o AND accepted_at IS NULL"
                    " AND revoked_at IS NULL AND expires_at > now() AND email_norm LIKE :q ESCAPE '\\'"
                    " ORDER BY created_at DESC LIMIT :n"
                ),
                {"o": p.org_id, "q": pattern, "n": LIMIT},
            ):
                results.append(
                    {
                        "type": "invitation",
                        "id": str(r.id),
                        "title": r.email_norm,
                        "subtitle": f"Invited as {r.role}",
                        "href": "/app/members",
                    }
                )
        if can(p.role, "developers.read"):
            for r in s.execute(
                text(
                    "SELECT id, name, prefix, revoked_at, expires_at <= now() AS expired FROM api_keys"
                    " WHERE org_id = :o"
                    " AND (lower(name) LIKE :q ESCAPE '\\' OR prefix LIKE :q ESCAPE '\\')"
                    " ORDER BY created_at DESC LIMIT :n"
                ),
                {"o": p.org_id, "q": pattern, "n": LIMIT},
            ):
                state = "revoked" if r.revoked_at else "expired" if r.expired else "active"
                results.append(
                    {
                        "type": "api_key",
                        "id": str(r.id),
                        "title": r.name,
                        "subtitle": f"cvk_{r.prefix}_… · {state}",
                        "href": "/app/developers",
                    }
                )
    return results
