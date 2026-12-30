"""Outbox persistence.

Lifecycle: pending → published → completed | failed → dead. Redis accepting a message is not
completion: a row only becomes ``completed`` in the same transaction as the handler's effects.
Cross-tenant scans (relay, re-publisher) go through narrowly scoped SECURITY DEFINER functions
defined in the baseline migration; everything else runs under tenant RLS.
"""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session


@dataclass(frozen=True)
class OutboxRef:
    id: uuid.UUID
    org_id: uuid.UUID
    kind: str


def enqueue(session: Session, *, org_id: uuid.UUID, kind: str, payload: dict[str, Any]) -> uuid.UUID:
    """Write an outbox row inside the caller's (tenant) transaction."""
    event_id = uuid.uuid4()
    session.execute(
        text(
            "INSERT INTO outbox_events (id, org_id, kind, payload)"
            " VALUES (:id, :org, :kind, CAST(:payload AS jsonb))"
        ),
        {"id": event_id, "org": org_id, "kind": kind, "payload": json.dumps(payload)},
    )
    return event_id


def claim_for_publish(session: Session, limit: int = 100) -> list[OutboxRef]:
    """Mark due pending rows as published and return them (cross-tenant, audited function)."""
    rows = session.execute(text("SELECT id, org_id, kind FROM codify.outbox_claim_pending(:n)"), {"n": limit})
    return [OutboxRef(r.id, r.org_id, r.kind) for r in rows]


def release_unpublished(session: Session, ids: list[uuid.UUID]) -> None:
    """Return rows to pending when the broker rejected the publish."""
    if ids:
        session.execute(text("SELECT codify.outbox_release(:ids)"), {"ids": ids})


def stale_published(session: Session, older_than_seconds: int, limit: int = 100) -> list[OutboxRef]:
    """Rows published long ago but never completed: the broker may have lost them."""
    rows = session.execute(
        text("SELECT id, org_id, kind FROM codify.outbox_claim_stale(:s, :n)"),
        {"s": older_than_seconds, "n": limit},
    )
    return [OutboxRef(r.id, r.org_id, r.kind) for r in rows]


@dataclass(frozen=True)
class OutboxRow:
    id: uuid.UUID
    org_id: uuid.UUID
    kind: str
    payload: dict[str, Any]
    status: str
    attempts: int


def lock_for_processing(session: Session, event_id: uuid.UUID) -> OutboxRow | None:
    """Lock the row (tenant transaction). Concurrent duplicate deliveries serialize here."""
    r = session.execute(
        text(
            "SELECT id, org_id, kind, payload, status, attempts FROM outbox_events WHERE id = :id FOR UPDATE"
        ),
        {"id": event_id},
    ).one_or_none()
    if r is None:
        return None
    return OutboxRow(r.id, r.org_id, r.kind, dict(r.payload), r.status, r.attempts)


def record_attempt(session: Session, row: OutboxRow, worker_id: str) -> int:
    attempt = row.attempts + 1
    session.execute(
        text("UPDATE outbox_events SET attempts = :a WHERE id = :id"), {"a": attempt, "id": row.id}
    )
    session.execute(
        text(
            "INSERT INTO task_executions (org_id, outbox_id, attempt, worker_id) VALUES (:org, :id, :a, :w)"
        ),
        {"org": row.org_id, "id": row.id, "a": attempt, "w": worker_id[:120]},
    )
    return attempt


def mark_completed(session: Session, row: OutboxRow, attempt: int) -> None:
    session.execute(
        text(
            "UPDATE outbox_events SET status = 'completed', completed_at = now(), last_error = NULL"
            " WHERE id = :id"
        ),
        {"id": row.id},
    )
    session.execute(
        text(
            "UPDATE task_executions SET finished_at = now(), result = 'completed'"
            " WHERE outbox_id = :id AND attempt = :a"
        ),
        {"id": row.id, "a": attempt},
    )


def mark_failed(
    session: Session, event_id: uuid.UUID, error: str, *, dead: bool, retry_in_seconds: int
) -> None:
    session.execute(
        text(
            "UPDATE outbox_events SET status = :s, last_error = :e,"
            " available_at = now() + make_interval(secs => :r) WHERE id = :id"
        ),
        {"s": "dead" if dead else "pending", "e": error[:500], "r": retry_in_seconds, "id": event_id},
    )
