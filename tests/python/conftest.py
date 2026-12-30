"""Shared fixtures. Database tests need a cluster bootstrapped with deploy/postgres/bootstrap.sh and
migrated to head; CI provides it. URLs:
  CODIFY_DATABASE_URL             runtime role (codify_app)
  CODIFY_MIGRATIONS_DATABASE_URL  schema owner (codify_owner)
  CODIFY_REDIS_URL                Redis
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.orm import Session, sessionmaker

from codify_core.db.engine import make_engine, tenant_transaction


def _url(name: str) -> str:
    value = os.environ.get(name, "")
    if not value:
        pytest.skip(f"{name} not set")
    return value


@pytest.fixture(scope="session")
def app_engine() -> Iterator[Engine]:
    engine = make_engine(_url("CODIFY_DATABASE_URL"), pool_size=2)
    yield engine
    engine.dispose()


@pytest.fixture(scope="session")
def owner_engine() -> Iterator[Engine]:
    engine = make_engine(_url("CODIFY_MIGRATIONS_DATABASE_URL"), pool_size=1)
    yield engine
    engine.dispose()


@pytest.fixture(scope="session")
def super_engine() -> Iterator[Engine]:
    """Cluster superuser: test-only inspection of rows the runtime role must never see."""
    engine = make_engine(_url("CODIFY_TEST_SUPERUSER_URL"), pool_size=1)
    yield engine
    engine.dispose()


@pytest.fixture(scope="session")
def ops_engine() -> Iterator[Engine]:
    engine = make_engine(_url("CODIFY_TEST_OPS_URL"), pool_size=1)
    yield engine
    engine.dispose()


@pytest.fixture(scope="session")
def factory(app_engine: Engine) -> sessionmaker[Session]:
    return sessionmaker(app_engine, expire_on_commit=False)


def create_org(factory: sessionmaker[Session], name: str = "Test org") -> uuid.UUID:
    org_id = uuid.uuid4()
    with tenant_transaction(factory, org_id=org_id, user_id=None, role="system") as s:
        s.execute(text("INSERT INTO organizations (id, name) VALUES (:id, :n)"), {"id": org_id, "n": name})
    return org_id


@pytest.fixture
def two_orgs(factory: sessionmaker[Session]) -> tuple[uuid.UUID, uuid.UUID]:
    return create_org(factory, "Tenant A"), create_org(factory, "Tenant B")
