"""Celery application.

Durability does not depend on Redis: Postgres ``outbox_events`` is the source of truth. Redis only
carries a pointer (outbox id + org id). ``acks_late`` and ``task_reject_on_worker_lost`` make a
crash before commit redeliver; the outbox ``completed`` check makes redelivery after commit a
no-op; the re-publisher recovers messages the broker lost.
"""

from __future__ import annotations

import logging
import os
import smtplib
import socket
import uuid
from email.message import EmailMessage
from typing import Any

import redis
from celery import Celery
from sqlalchemy import text
from sqlalchemy.orm import Session, sessionmaker

from codify_core.config import get_settings
from codify_core.db.engine import global_transaction, runtime_engine
from codify_core.identity import account
from codify_core.identity.email import render
from codify_core.identity.service import Identity
from codify_core.knowledge import documents as _knowledge  # noqa: F401 - registers the knowledge.index handler
from codify_core.observability.logging import configure
from codify_core.outbox import diagnostics, processing, store
from codify_core.security.ratelimit import RateLimiter, limiter_secret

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
    task_routes={
        "codify.outbox.process": {"queue": "dispatch"},
        "codify.email.deliver": {"queue": "delivery"},
    },
    beat_schedule={
        "outbox-relay": {"task": "codify.outbox.relay", "schedule": 1.0},
        "outbox-republish": {"task": "codify.outbox.republish", "schedule": 30.0},
        "email-deliver": {"task": "codify.email.deliver", "schedule": 2.0},
        "vault-rewrap": {"task": "codify.vault.rewrap", "schedule": 3600.0},
        "signups-purge": {"task": "codify.signups.purge", "schedule": 6 * 3600.0},
    },
)

log = logging.getLogger("codify.worker")
_factory: sessionmaker[Session] | None = None
_identity: Identity | None = None


def session_factory() -> sessionmaker[Session]:
    global _factory  # noqa: PLW0603 - one lazily created factory per worker process
    if _factory is None:
        _factory = sessionmaker(runtime_engine(settings), expire_on_commit=False)
    return _factory


def identity() -> Identity:
    global _identity  # noqa: PLW0603 - one lazily created service per worker process
    if _identity is None:
        client = redis.Redis.from_url(settings.redis_url.get_secret_value() or "redis://localhost:6379/0")
        secret = limiter_secret(settings.auth_signing_keys.get_secret_value())
        _identity = Identity(settings, session_factory(), RateLimiter(client, secret=secret), client)
    return _identity


if settings.env != "production":
    diagnostics.register()

WORKER_ID = f"{socket.gethostname()}:{os.getpid()}"

# Tasks that run without a tenant: they only call the narrow cross-tenant SECURITY DEFINER
# functions (claim/release ids) or iterate per user/tenant with context set from database ids.
# Every other task must take an ``org_id`` and run inside tenant_transaction.
GLOBAL_TASKS = frozenset(
    {
        "codify.outbox.relay",
        "codify.outbox.republish",
        "codify.email.deliver",
        "codify.vault.rewrap",
        "codify.signups.purge",
    }
)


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
            process_event.apply_async(args=(str(ref.id), str(ref.org_id)), task_id=str(ref.id))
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


def send_email(to: str, subject: str, body: str) -> None:
    msg = EmailMessage()
    msg["From"] = settings.mail_from
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(body)
    with smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=10) as smtp:
        smtp.send_message(msg)


@app.task(name="codify.email.deliver")
def deliver_email() -> int:
    """At-least-once delivery from the email outbox (a crash after SMTP accepts may resend)."""
    with global_transaction(session_factory()) as session:
        rows = session.execute(
            text("SELECT id, to_address, template, params FROM email_claim(:n)"), {"n": 20}
        ).all()
    sent = 0
    for r in rows:
        error: str | None = None
        try:
            rendered = render(r.template, dict(r.params))
            send_email(r.to_address, rendered.subject, rendered.body)
        except Exception as exc:  # noqa: BLE001 - recorded and retried with backoff
            error = type(exc).__name__
            log.warning("email delivery failed", extra={"fields": {"email_id": str(r.id), "error": error}})
        with global_transaction(session_factory()) as session:
            session.execute(
                text("SELECT email_finish(:id, :ok, :err)"), {"id": r.id, "ok": error is None, "err": error}
            )
        sent += error is None
    return sent


@app.task(name="codify.vault.rewrap")
def vault_rewrap() -> int:
    return account.rewrap_stale_secrets(identity())


@app.task(name="codify.signups.purge")
def purge_signups() -> int:
    """Retention: pending signups (name, email, password hash) are deleted 7 days after they expire
    or are used."""
    with global_transaction(session_factory()) as session:
        return int(session.execute(text("SELECT auth_purge_signups()")).scalar_one())
