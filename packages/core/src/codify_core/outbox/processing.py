"""Idempotent processing of one outbox event (called by the Celery task)."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from sqlalchemy.orm import Session, sessionmaker

from codify_core.db.engine import tenant_transaction
from codify_core.outbox import store

Handler = Callable[[Session, store.OutboxRow], None]
HANDLERS: dict[str, Handler] = {}


def handler(kind: str) -> Callable[[Handler], Handler]:
    def register(fn: Handler) -> Handler:
        if kind in HANDLERS:
            raise ValueError(f"duplicate handler for {kind}")
        HANDLERS[kind] = fn
        return fn

    return register


@dataclass(frozen=True)
class Outcome:
    status: str  # completed | already_completed | missing | retry | dead
    attempt: int = 0


def backoff_seconds(attempt: int) -> int:
    return int(min(3600, 5 * 2 ** max(0, attempt - 1)))


def process(
    session_factory: sessionmaker[Session],
    *,
    event_id: uuid.UUID,
    org_id: uuid.UUID,
    worker_id: str,
    max_attempts: int,
) -> Outcome:
    """Run the handler and mark completion in ONE tenant transaction.

    A crash before commit leaves the row un-completed, so redelivery re-runs it; a redelivery after
    commit sees ``completed`` and does nothing. Handlers must make external side effects idempotent
    through ``codify_core.side_effects``.
    """
    try:
        with tenant_transaction(session_factory, org_id=org_id, user_id=None, role="system") as session:
            row = store.lock_for_processing(session, event_id)
            if row is None:
                return Outcome("missing")
            if row.status == "completed":
                return Outcome("already_completed", row.attempts)
            if row.status == "dead":
                return Outcome("dead", row.attempts)
            fn = HANDLERS.get(row.kind)
            if fn is None:
                raise LookupError(f"no handler registered for {row.kind}")
            attempt = store.record_attempt(session, row, worker_id)
            fn(session, row)
            store.mark_completed(session, row, attempt)
            return Outcome("completed", attempt)
    except Exception as exc:  # noqa: BLE001 - every failure is recorded durably, then re-raised by caller policy
        with tenant_transaction(session_factory, org_id=org_id, user_id=None, role="system") as session:
            row = store.lock_for_processing(session, event_id)
            if row is None or row.status == "completed":
                return Outcome("already_completed" if row else "missing")
            attempt = store.record_attempt(session, row, worker_id)
            dead = attempt >= max_attempts
            store.mark_failed(
                session,
                event_id,
                f"{type(exc).__name__}: {exc}",
                dead=dead,
                retry_in_seconds=backoff_seconds(attempt),
            )
        return Outcome("dead" if dead else "retry", attempt)


def payload_value(row: store.OutboxRow, key: str) -> Any:
    return row.payload.get(key)
