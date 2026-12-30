"""Celery application.

Durability does not depend on Redis: Postgres ``outbox_events`` is the source of truth. Redis only
carries a pointer (outbox id + org id). ``acks_late`` and ``task_reject_on_worker_lost`` make a
crash before commit redeliver; the outbox ``completed`` check makes redelivery after commit a
no-op; the re-publisher recovers messages the broker lost.
"""

from __future__ import annotations

import os
import socket
import uuid
from typing import Any

from celery import Celery
from sqlalchemy.orm import Session, sessionmaker

from codify_core.config import get_settings
from codify_core.db.engine import global_transaction, runtime_engine
from codify_core.observability.logging import configure
from codify_core.outbox import diagnostics, processing, store

settings = get_settings()
configure("worker", settings.log_level)

app = Celery("codify", broker=settings.redis_url.get_secret_value() or "redis://localhost:6379/0")
app.conf.update(
    task_acks_late=True,
    task_reject_on_worker_lost=True,
    worker_prefetch_multiplier=1,
    task_serializer="json",
    accept_content=["json"],
    result_backend=None,
    task_ignore_result=True,
    broker_connection_retry_on_startup=True,
    broker_transport_options={"visibility_timeout": int(os.environ.get("CODIFY_VISIBILITY_TIMEOUT", "3600"))},
    task_default_queue="maintenance",
    task_routes={"codify.outbox.process": {"queue": "dispatch"}},
    beat_schedule={
        "outbox-relay": {"task": "codify.outbox.relay", "schedule": 1.0},
        "outbox-republish": {"task": "codify.outbox.republish", "schedule": 30.0},
    },
)

_factory: sessionmaker[Session] | None = None


def session_factory() -> sessionmaker[Session]:
    global _factory  # noqa: PLW0603 - one lazily created factory per worker process
    if _factory is None:
        _factory = sessionmaker(runtime_engine(settings), expire_on_commit=False)
    return _factory


if settings.env != "production":
    diagnostics.register()

WORKER_ID = f"{socket.gethostname()}:{os.getpid()}"


@app.task(name="codify.outbox.process", bind=True, max_retries=None)
def process_event(self: Any, event_id: str, org_id: str) -> str:
    outcome = processing.process(
        session_factory(),
        event_id=uuid.UUID(event_id),
        org_id=uuid.UUID(org_id),
        worker_id=WORKER_ID,
        max_attempts=settings.outbox_max_attempts,
    )
    if outcome.status == "retry":
        # The durable retry time lives in Postgres (available_at); the relay re-publishes it.
        return "retry_scheduled"
    return outcome.status


def publish(refs: list[store.OutboxRef]) -> list[uuid.UUID]:
    """Send pointers to the broker. Returns ids the broker rejected."""
    failed: list[uuid.UUID] = []
    for ref in refs:
        try:
            process_event.apply_async(args=[str(ref.id), str(ref.org_id)], task_id=f"{ref.id}")
        except Exception:  # noqa: BLE001 - broker errors leave the row pending for the next relay pass
            failed.append(ref.id)
    return failed


@app.task(name="codify.outbox.relay")
def relay() -> int:
    with global_transaction(session_factory()) as session:
        refs = store.claim_for_publish(session)
    failed = publish(refs)
    if failed:
        with global_transaction(session_factory()) as session:
            store.release_unpublished(session, failed)
    return len(refs) - len(failed)


@app.task(name="codify.outbox.republish")
def republish() -> int:
    with global_transaction(session_factory()) as session:
        refs = store.stale_published(session, settings.outbox_publish_stale_seconds)
    failed = publish(refs)
    return len(refs) - len(failed)
