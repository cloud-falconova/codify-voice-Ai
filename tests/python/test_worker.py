"""Real Celery worker against real Redis and Postgres: broker loss, worker crash, redelivery."""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import time
import uuid
from collections.abc import Iterator
from typing import Any

import pytest
import redis
from sqlalchemy import text
from sqlalchemy.orm import Session, sessionmaker

from codify_core.db.engine import tenant_transaction
from codify_core.outbox import store

from .conftest import create_org

pytestmark = [pytest.mark.db, pytest.mark.redis, pytest.mark.worker]


@pytest.fixture
def broker() -> redis.Redis:
    url = os.environ.get("CODIFY_REDIS_URL", "")
    if not url:
        pytest.skip("CODIFY_REDIS_URL not set")
    client = redis.Redis.from_url(url)
    client.flushdb()
    return client


def _start_worker(extra_env: dict[str, str] | None = None) -> subprocess.Popen[bytes]:
    env = {
        **os.environ,
        "CODIFY_ENV": "test",
        "CODIFY_VISIBILITY_TIMEOUT": "4",
        "CODIFY_OUTBOX_PUBLISH_STALE_SECONDS": "3",
        **(extra_env or {}),
    }
    return subprocess.Popen(
        [
            sys.executable,
            "-m",
            "celery",
            "-A",
            "codify_worker.app",
            "worker",
            "-Q",
            "dispatch,maintenance",
            "-c",
            "1",
            "--pool",
            "solo",
            "-l",
            "WARNING",
        ],
        env=env,
    )


@pytest.fixture
def worker(broker: redis.Redis) -> Iterator[subprocess.Popen[bytes]]:
    proc = _start_worker()
    yield proc
    if proc.poll() is None:
        proc.send_signal(signal.SIGTERM)
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()


def _tasks() -> Any:
    from codify_worker import app as worker_app

    return worker_app


def _enqueue(factory: sessionmaker[Session], org: uuid.UUID, **payload: Any) -> uuid.UUID:
    with tenant_transaction(factory, org_id=org, user_id=None, role="system") as s:
        return store.enqueue(s, org_id=org, kind="diagnostics.record", payload=payload)


def _wait_for(pred: Any, timeout: float = 30.0) -> bool:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(0.25)
    return False


def _status(factory: sessionmaker[Session], org: uuid.UUID, ev: uuid.UUID) -> tuple[str, int]:
    with tenant_transaction(factory, org_id=org, user_id=None, role="viewer") as s:
        st = s.execute(text("SELECT status FROM outbox_events WHERE id = :i"), {"i": ev}).scalar_one()
        effects = s.execute(
            text("SELECT count(*) FROM audit_events WHERE target_id = :i"), {"i": str(ev)}
        ).scalar_one()
    return str(st), int(effects)


def test_relay_publishes_and_worker_completes(
    factory: sessionmaker[Session], worker: subprocess.Popen[bytes]
) -> None:
    org = create_org(factory)
    ev = _enqueue(factory, org)
    assert _tasks().relay() >= 1
    assert _wait_for(lambda: _status(factory, org, ev) == ("completed", 1))


def test_broker_unavailable_at_publish_keeps_event_pending_then_delivers(
    factory: sessionmaker[Session], worker: subprocess.Popen[bytes], monkeypatch: pytest.MonkeyPatch
) -> None:
    org = create_org(factory)
    ev = _enqueue(factory, org)
    w = _tasks()

    def broken(*_a: Any, **_k: Any) -> None:
        raise ConnectionError("broker down")

    monkeypatch.setattr(w.process_event, "apply_async", broken)
    w.relay()
    assert _status(factory, org, ev)[0] == "pending", "a rejected publish must not mark the event published"
    monkeypatch.undo()
    w.relay()
    assert _wait_for(lambda: _status(factory, org, ev) == ("completed", 1))


def test_broker_message_loss_is_recovered_by_republisher(
    factory: sessionmaker[Session], broker: redis.Redis, monkeypatch: pytest.MonkeyPatch
) -> None:
    org = create_org(factory)
    ev = _enqueue(factory, org)
    w = _tasks()
    w.relay()  # published, no worker running
    broker.flushdb()  # the broker loses the message
    assert _status(factory, org, ev)[0] == "published"
    monkeypatch.setattr(w.settings, "outbox_publish_stale_seconds", 1)
    time.sleep(1.5)
    assert w.republish() >= 1
    proc = _start_worker()
    try:
        assert _wait_for(lambda: _status(factory, org, ev) == ("completed", 1))
    finally:
        proc.terminate()
        proc.wait(timeout=15)


def test_worker_killed_mid_task_is_redelivered_and_completes_exactly_once(
    factory: sessionmaker[Session], broker: redis.Redis
) -> None:
    org = create_org(factory)
    ev = _enqueue(factory, org, sleep_seconds=6)
    w = _tasks()
    proc = _start_worker()
    try:
        w.relay()

        def started() -> bool:
            # The worker has taken the message (prefetch=1, acks_late): queue is empty.
            return bool(broker.llen("dispatch") == 0)

        assert _wait_for(started, 15)
        time.sleep(2)  # inside the 6 s handler, before commit
        proc.kill()  # SIGKILL: no chance to ack or reject
        proc.wait(timeout=10)
        assert _status(factory, org, ev) == ("published", 0), "nothing committed before the crash"
    finally:
        if proc.poll() is None:
            proc.kill()
    # Shorten the handler for the redelivery: payload is immutable, so use the stale re-publisher
    # path plus the broker's own visibility-timeout redelivery; whichever arrives first wins.
    proc2 = _start_worker()
    try:
        w.settings.outbox_publish_stale_seconds = 1
        time.sleep(1.5)
        w.republish()
        assert _wait_for(lambda: _status(factory, org, ev) == ("completed", 1), 60)
        time.sleep(6)  # allow any duplicate redelivery to arrive and be absorbed
        assert _status(factory, org, ev) == ("completed", 1)
    finally:
        proc2.terminate()
        proc2.wait(timeout=15)


def test_only_allow_listed_tasks_run_without_a_tenant() -> None:
    import inspect

    from codify_worker import app as worker

    names = [n for n in worker.app.tasks if n.startswith("codify.")]
    assert set(worker.GLOBAL_TASKS) <= set(names)
    for name in names:
        params = inspect.signature(worker.app.tasks[name].run).parameters
        assert name in worker.GLOBAL_TASKS or "org_id" in params, f"{name} must take org_id"
