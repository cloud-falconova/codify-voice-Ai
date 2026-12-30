"""Fail-closed tenancy (design section 4, tests 1-5)."""

from __future__ import annotations

import random
import threading
import uuid
from typing import Any, cast

import pytest
from sqlalchemy import CursorResult, Engine, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session, sessionmaker

from codify_core.db.engine import global_transaction, tenant_transaction
from codify_core.outbox import store

from .conftest import create_org

pytestmark = pytest.mark.db

TENANT_TABLES = {"organizations", "audit_events", "outbox_events", "task_executions", "side_effects"}


def test_every_table_with_org_id_has_enabled_and_forced_rls(owner_engine: Engine) -> None:
    with owner_engine.connect() as c:
        rows = c.execute(
            text(
                "SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,"
                " EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id') AS has_org,"
                " (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'codify' AND p.tablename = c.relname) AS policies"
                " FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace"
                " WHERE n.nspname = 'codify' AND c.relkind = 'r'"
            )
        ).all()
    by_name = {r.relname: r for r in rows}
    assert set(by_name) >= TENANT_TABLES
    for r in rows:
        if r.has_org or r.relname in TENANT_TABLES:
            assert r.relrowsecurity and r.relforcerowsecurity, f"{r.relname} lacks ENABLE/FORCE RLS"
            assert r.policies >= 1, f"{r.relname} has no policy"
    allowed_global = {"alembic_version"}
    unprotected = {r.relname for r in rows if not r.relrowsecurity} - allowed_global
    assert not unprotected, f"tables without RLS must be allow-listed: {unprotected}"


def test_runtime_role_is_non_owner_and_cannot_bypass_rls(app_engine: Engine) -> None:
    with app_engine.connect() as c:
        r = c.execute(
            text(
                "SELECT current_user AS u, rolbypassrls, rolsuper,"
                " (SELECT count(*) FROM pg_class WHERE relowner = r.oid) AS owned"
                " FROM pg_roles r WHERE rolname = current_user"
            )
        ).one()
    assert r.u == "codify_app"
    assert r.rolbypassrls is False
    assert r.rolsuper is False
    assert r.owned == 0


def test_no_context_sees_nothing_and_cannot_insert(
    factory: sessionmaker[Session], two_orgs: tuple[uuid.UUID, uuid.UUID]
) -> None:
    a, _ = two_orgs
    with global_transaction(factory) as s:
        for t in TENANT_TABLES:
            assert s.execute(text(f"SELECT count(*) FROM {t}")).scalar_one() == 0, t
    with pytest.raises(DBAPIError, match="row-level security"), global_transaction(factory) as s:
        s.execute(
            text(
                "INSERT INTO audit_events (org_id, actor_source, action, target_type) VALUES (:o, 't', 'x', 'y')"
            ),
            {"o": a},
        )


def test_cross_tenant_rows_are_invisible_unmodifiable_and_uninsertable(
    factory: sessionmaker[Session], two_orgs: tuple[uuid.UUID, uuid.UUID]
) -> None:
    a, b = two_orgs
    with tenant_transaction(factory, org_id=b, user_id=None, role="system") as s:
        b_event = store.enqueue(s, org_id=b, kind="diagnostics.record", payload={})
    with tenant_transaction(factory, org_id=a, user_id=None, role="owner") as s:
        assert (
            s.execute(text("SELECT count(*) FROM outbox_events WHERE id = :i"), {"i": b_event}).scalar_one()
            == 0
        )
        assert s.execute(text("SELECT count(*) FROM organizations WHERE id = :i"), {"i": b}).scalar_one() == 0
        upd = cast(
            CursorResult[Any],
            s.execute(text("UPDATE outbox_events SET attempts = 99 WHERE id = :i"), {"i": b_event}),
        )
        assert upd.rowcount == 0
        dele = cast(CursorResult[Any], s.execute(text("DELETE FROM organizations WHERE id = :i"), {"i": b}))
        assert dele.rowcount == 0
    with (
        pytest.raises(DBAPIError, match="row-level security"),
        tenant_transaction(factory, org_id=a, user_id=None, role="owner") as s,
    ):
        store.enqueue(s, org_id=b, kind="diagnostics.record", payload={})
    with tenant_transaction(factory, org_id=b, user_id=None, role="system") as s:
        assert (
            s.execute(text("SELECT attempts FROM outbox_events WHERE id = :i"), {"i": b_event}).scalar_one()
            == 0
        )


def test_tenant_context_does_not_survive_commit_or_error(
    factory: sessionmaker[Session], two_orgs: tuple[uuid.UUID, uuid.UUID]
) -> None:
    a, _ = two_orgs
    with tenant_transaction(factory, org_id=a, user_id=None, role="owner") as s:
        assert s.execute(text("SELECT current_setting('app.org_id', true)")).scalar_one() == str(a)
    with global_transaction(factory) as s:
        assert s.execute(text("SELECT NULLIF(current_setting('app.org_id', true), '')")).scalar_one() is None
    with (
        pytest.raises(ZeroDivisionError),
        tenant_transaction(factory, org_id=a, user_id=None, role="owner") as s,
    ):
        s.execute(text("SELECT 1"))
        raise ZeroDivisionError
    with global_transaction(factory) as s:
        assert s.execute(text("SELECT NULLIF(current_setting('app.org_id', true), '')")).scalar_one() is None
        assert s.execute(text("SELECT count(*) FROM organizations")).scalar_one() == 0


def test_pool_reuse_never_leaks_between_tenants(factory: sessionmaker[Session]) -> None:
    """200 interleaved transactions for two tenants on a pool of two connections."""
    orgs = [create_org(factory, f"Pool {i}") for i in range(2)]
    with tenant_transaction(factory, org_id=orgs[0], user_id=None, role="system") as s:
        store.enqueue(s, org_id=orgs[0], kind="diagnostics.record", payload={"mark": "A"})
    with tenant_transaction(factory, org_id=orgs[1], user_id=None, role="system") as s:
        store.enqueue(s, org_id=orgs[1], kind="diagnostics.record", payload={"mark": "B"})
    errors: list[str] = []

    def worker(seed: int) -> None:
        rnd = random.Random(seed)
        for _ in range(25):
            i = rnd.randrange(2)
            with tenant_transaction(factory, org_id=orgs[i], user_id=None, role="viewer") as s:
                seen = {str(r.org_id) for r in s.execute(text("SELECT org_id FROM outbox_events"))}
                if seen != {str(orgs[i])}:
                    errors.append(f"tenant {i} saw {seen}")

    threads = [threading.Thread(target=worker, args=(n,)) for n in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []


def test_tenant_transaction_rejects_untrusted_context(factory: sessionmaker[Session]) -> None:
    with (
        pytest.raises(TypeError),
        tenant_transaction(factory, org_id=cast(uuid.UUID, "not-a-uuid"), user_id=None, role="owner"),
    ):
        pass
    with (
        pytest.raises(ValueError, match="unknown role"),
        tenant_transaction(factory, org_id=uuid.uuid4(), user_id=None, role="root"),
    ):
        pass


def test_relay_functions_expose_no_payloads_and_are_not_callable_by_public(owner_engine: Engine) -> None:
    with owner_engine.connect() as c:
        rows = c.execute(
            text(
                "SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef,"
                " has_function_privilege('codify_ops', p.oid, 'EXECUTE') AS ops_exec,"
                " pg_get_function_result(p.oid) AS result"
                " FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace"
                " WHERE n.nspname = 'codify' AND p.proname LIKE 'outbox_%'"
            )
        ).all()
    assert {r.proname for r in rows} == {"outbox_claim_pending", "outbox_claim_stale", "outbox_release"}
    for r in rows:
        assert r.owner == "codify_definer" and r.prosecdef
        assert not r.ops_exec
        assert "payload" not in r.result


def test_audit_events_are_append_only(
    factory: sessionmaker[Session], two_orgs: tuple[uuid.UUID, uuid.UUID]
) -> None:
    a, _ = two_orgs
    with tenant_transaction(factory, org_id=a, user_id=None, role="owner") as s:
        s.execute(
            text(
                "INSERT INTO audit_events (org_id, actor_source, action, target_type) VALUES (:o, 't', 'x', 'y')"
            ),
            {"o": a},
        )
    with pytest.raises(DBAPIError), tenant_transaction(factory, org_id=a, user_id=None, role="owner") as s:
        s.execute(text("UPDATE audit_events SET action = 'tampered'"))
