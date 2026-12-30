"""Audit trail writers. ``audit_events`` (per org, append-only) records privileged actions;
``auth_events`` (per user, append-only) records authentication signals."""

from __future__ import annotations

import hashlib
import json
import uuid
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from codify_core.identity.rbac import Principal


def record(
    session: Session,
    principal: Principal,
    action: str,
    *,
    target_type: str,
    target_id: str | None = None,
    reason: str | None = None,
    metadata: dict[str, Any] | None = None,
    org_id: uuid.UUID | None = None,
) -> None:
    session.execute(
        text(
            "INSERT INTO audit_events (org_id, actor_user_id, actor_source, action, target_type,"
            " target_id, reason, metadata)"
            " VALUES (:org, :actor, :src, :action, :tt, :tid, :reason, CAST(:meta AS jsonb))"
        ),
        {
            "org": org_id or principal.org_id,
            "actor": principal.user_id,
            "src": principal.ref,
            "action": action,
            "tt": target_type,
            "tid": target_id,
            "reason": reason,
            "meta": json.dumps(metadata or {}),
        },
    )


def subject_hash(value: str) -> str:
    """Stable, non-reversible handle for an email or IP in auth events."""
    return hashlib.sha256(f"codify-auth-event\x00{value.lower()}".encode()).hexdigest()[:24]


def auth_event(
    session: Session,
    kind: str,
    *,
    user_id: uuid.UUID | None = None,
    subject: str | None = None,
    detail: dict[str, Any] | None = None,
) -> None:
    session.execute(
        text(
            "INSERT INTO auth_events (user_id, kind, subject_hash, detail)"
            " VALUES (:u, :k, :s, CAST(:d AS jsonb))"
        ),
        {
            "u": user_id,
            "k": kind,
            "s": subject_hash(subject) if subject else None,
            "d": json.dumps(detail or {}),
        },
    )
