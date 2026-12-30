"""Reading the workspace audit trail."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import text

from codify_core.db.engine import tenant_transaction
from codify_core.identity.rbac import Principal, require
from codify_core.identity.service import Identity


def list_events(
    idn: Identity, p: Principal, *, limit: int = 50, before: datetime | None = None
) -> list[dict[str, Any]]:
    require(p, "audit.read")
    with tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role) as s:
        rows = s.execute(
            text(
                "SELECT id, actor_user_id, actor_source, action, target_type, target_id, metadata, created_at"
                " FROM audit_events WHERE org_id = :o AND (CAST(:before AS timestamptz) IS NULL"
                " OR created_at < CAST(:before AS timestamptz)) ORDER BY created_at DESC LIMIT :n"
            ),
            {"o": p.org_id, "before": before, "n": max(1, min(limit, 200))},
        ).all()
    return [
        {
            "id": str(r.id),
            "actor_user_id": str(r.actor_user_id) if r.actor_user_id else None,
            "actor_source": r.actor_source,
            "action": r.action,
            "target_type": r.target_type,
            "target_id": r.target_id,
            "metadata": r.metadata,
            "created_at": r.created_at.isoformat(),
        }
        for r in rows
    ]
