"""Outbox processing semantics, in process (design §6)."""

from __future__ import annotations

import threading
import uuid
from typing import Any

import pytest
from sqlalchemy import text
from sqlalchemy.orm import Session, sessionmaker

from codify_core import side_effects
from codify_core.db.engine import global_transaction, tenant_transaction
from codify_core.outbox import diagnostics, processing, store

from .conftest import create_org

pytestmark = pytest.mark.db
diagnostics.register()


def _count(factory: sessionmaker[Session], org: uuid.UUID, sql: str, **params: Any) -> int:
    with tenant_transaction(factory, org_id=org, user_id=None, role="viewer") as s:
        return int(s.execute(text(sql), params).scalar_one())


def _enqueue(
    factory: sessionmaker[Session], org: uuid.UUID, kind: str = "diagnostics.record", **payload: Any
) -> uuid.UUID:
    with tenant_transaction(factory, org_id=org, user_id=None, role="system") as s:
        return store.enqueue(s, org_id=org, kind=kind, payload=payload)


def test_redelivery_after_completion_is_a_noop(factory: sessionmaker[Session]) -> None:
    org = create_org(factory)
    ev = _enqueue(factory, org)
    first = processing.process(factory, event_id=ev, org_id=org, worker_id="t1", max_attempts=3)
    second = processing.process(factory, event_id=ev, org_id=org, worker_id="t2", max_attempts=3)
    assert (first.status, second.status) == ("completed", "already_completed")
    assert _count(factory, org, "SELECT count(*) FROM audit_events WHERE target_id = :i", i=str(ev)) == 1


def test_concurrent_duplicate_deliveries_complete_exactly_once(factory: sessionmaker[Session]) -> None:
    org = create_org(factory)
    ev = _enqueue(factory, org, sleep_seconds=0.5)
    results: list[str] = []

    def run(n: int) -> None:
        results.append(
            processing.process(factory, event_id=ev, org_id=org, worker_id=f"w{n}", max_attempts=3).status
        )

    threads = [threading.Thread(target=run, args=(n,)) for n in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(results) == ["already_completed", "completed"]
    assert _count(factory, org, "SELECT count(*) FROM audit_events WHERE target_id = :i", i=str(ev)) == 1


def test_failures_back_off_then_dead_letter(factory: sessionmaker[Session]) -> None:
    org = create_org(factory)
    ev = _enqueue(factory, org, kind="diagnostics.fail")
    outcomes = [
        processing.process(factory, event_id=ev, org_id=org, worker_id="t", max_attempts=3).status
        for _ in range(3)
    ]
    assert outcomes == ["retry", "retry", "dead"]
    with tenant_transaction(factory, org_id=org, user_id=None, role="viewer") as s:
        r = s.execute(
            text(
                "SELECT status, attempts, last_error, available_at > now() AS later FROM outbox_events WHERE id = :i"
            ),
            {"i": ev},
        ).one()
    assert (r.status, r.attempts) == ("dead", 3)
    assert "diagnostic failure" in r.last_error
    assert _count(factory, org, "SELECT count(*) FROM task_executions WHERE outbox_id = :i", i=ev) == 3


def test_relay_claims_once_and_release_returns_rows_to_pending(factory: sessionmaker[Session]) -> None:
    org = create_org(factory)
    ev = _enqueue(factory, org)
    with global_transaction(factory) as s:
        claimed = [r.id for r in store.claim_for_publish(s, 500)]
    assert ev in claimed
    with global_transaction(factory) as s:
        assert ev not in [r.id for r in store.claim_for_publish(s, 500)], (
            "a published row is not claimed twice"
        )
        store.release_unpublished(s, [ev])
    with global_transaction(factory) as s:
        assert ev in [r.id for r in store.claim_for_publish(s, 500)]


def test_stale_published_rows_are_recovered(factory: sessionmaker[Session]) -> None:
    org = create_org(factory)
    ev = _enqueue(factory, org)
    with global_transaction(factory) as s:
        store.claim_for_publish(s, 500)
    with tenant_transaction(factory, org_id=org, user_id=None, role="system") as s:
        s.execute(
            text("UPDATE outbox_events SET published_at = now() - interval '1 hour' WHERE id = :i"), {"i": ev}
        )
    with global_transaction(factory) as s:
        assert ev in [r.id for r in store.stale_published(s, 60)]


class FakeProvider:
    """Deterministic provider double that can lose its response after acting."""

    name = "fake"

    def __init__(self, *, act_then_timeout: bool = False, timeout_without_acting: bool = False) -> None:
        self.calls = 0
        self.done: dict[str, side_effects.Receipt] = {}
        self.act_then_timeout = act_then_timeout
        self.timeout_without_acting = timeout_without_acting

    def perform(self, idempotency_key: str, request: dict[str, Any]) -> side_effects.Receipt:
        self.calls += 1
        if self.timeout_without_acting:
            raise side_effects.ProviderTimeoutError
        receipt = side_effects.Receipt(provider_ref=f"ref-{self.calls}", evidence={"request": request})
        self.done[idempotency_key] = receipt
        if self.act_then_timeout:
            raise side_effects.ProviderTimeoutError
        return receipt

    def lookup(self, idempotency_key: str) -> side_effects.Receipt | None:
        return self.done.get(idempotency_key)


def _effect(
    factory: sessionmaker[Session], org: uuid.UUID, provider: FakeProvider, key: str
) -> side_effects.EffectResult:
    with tenant_transaction(factory, org_id=org, user_id=None, role="system") as s:
        return side_effects.execute(
            s, org_id=org, provider=provider, key=key, request={"to": "+919000000001"}
        )


def test_side_effect_performed_once_per_key(factory: sessionmaker[Session]) -> None:
    org = create_org(factory)
    p = FakeProvider()
    key = f"dial:{uuid.uuid4()}"
    assert _effect(factory, org, p, key).state == "confirmed"
    again = _effect(factory, org, p, key)
    assert (again.state, again.performed_call, p.calls) == ("confirmed", False, 1)
    with (
        pytest.raises(ValueError, match="different request"),
        tenant_transaction(factory, org_id=org, user_id=None, role="system") as s,
    ):
        side_effects.execute(s, org_id=org, provider=p, key=key, request={"to": "+919000000002"})


def test_timeout_after_acting_is_reconciled_without_a_second_call(factory: sessionmaker[Session]) -> None:
    org = create_org(factory)
    p = FakeProvider(act_then_timeout=True)
    key = f"book:{uuid.uuid4()}"
    assert _effect(factory, org, p, key).state == "unknown"
    p.act_then_timeout = False
    retry = _effect(factory, org, p, key)
    assert (retry.state, retry.performed_call, p.calls) == ("confirmed", False, 1)


def test_timeout_without_acting_stays_unknown_and_is_never_auto_retried(
    factory: sessionmaker[Session],
) -> None:
    org = create_org(factory)
    p = FakeProvider(timeout_without_acting=True)
    key = f"msg:{uuid.uuid4()}"
    assert _effect(factory, org, p, key).state == "unknown"
    p.timeout_without_acting = False
    retry = _effect(factory, org, p, key)
    assert (retry.state, retry.performed_call, p.calls) == ("unknown", False, 1)


def test_task_run_with_another_tenants_org_cannot_see_the_event(factory: sessionmaker[Session]) -> None:
    a, b = create_org(factory, "Owner"), create_org(factory, "Other")
    ev = _enqueue(factory, a)
    out = processing.process(factory, event_id=ev, org_id=b, worker_id="t", max_attempts=3)
    assert out.status == "missing"
    assert (
        _count(factory, a, "SELECT count(*) FROM outbox_events WHERE id = :id AND status = 'pending'", id=ev)
        == 1
    )
