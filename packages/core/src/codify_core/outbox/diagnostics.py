"""Diagnostic handlers for durability tests. Registered only outside production."""

from __future__ import annotations

import time

from sqlalchemy import text
from sqlalchemy.orm import Session

from codify_core.outbox import processing
from codify_core.outbox.store import OutboxRow

_registered = False


def register() -> None:
    global _registered  # noqa: PLW0603
    if _registered:
        return
    _registered = True

    @processing.handler("diagnostics.record")
    def record(session: Session, row: OutboxRow) -> None:
        """Writes one audit row: the observable effect used to prove exactly-once completion."""
        delay = float(row.payload.get("sleep_seconds", 0))
        if delay:
            time.sleep(min(delay, 60))
        session.execute(
            text(
                "INSERT INTO audit_events (org_id, actor_source, action, target_type, target_id)"
                " VALUES (:org, 'worker', 'diagnostics.recorded', 'outbox_event', :id)"
            ),
            {"org": row.org_id, "id": str(row.id)},
        )

    @processing.handler("diagnostics.fail")
    def fail(_session: Session, _row: OutboxRow) -> None:
        raise RuntimeError("diagnostic failure")
