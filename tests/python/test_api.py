"""API cross-cutting behaviour."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from codify_api.main import create_app
from codify_core.config import Settings


@pytest.fixture
def client(app_engine: Engine) -> TestClient:
    return TestClient(create_app(Settings(), engine=app_engine), raise_server_exceptions=False)


@pytest.mark.db
def test_health_and_headers(client: TestClient) -> None:
    r = client.get("/healthz")
    assert r.status_code == 200
    assert r.json()["service"] == "api"
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["x-frame-options"] == "DENY"
    assert r.headers["x-request-id"]


@pytest.mark.db
@pytest.mark.redis
def test_readiness_checks_role_migrations_and_redis(client: TestClient) -> None:
    r = client.get("/readyz")
    assert r.status_code == 200, r.text
    assert r.json()["checks"] == {"database": "ok", "migrations": "ok", "rls_role": "ok", "redis": "ok"}


@pytest.mark.db
def test_readiness_refuses_owner_role(owner_engine: Engine) -> None:
    c = TestClient(create_app(Settings(), engine=owner_engine), raise_server_exceptions=False)
    body = c.get("/readyz").json()
    assert body["checks"]["rls_role"].startswith("unsafe")


@pytest.mark.db
def test_error_envelope_and_limits(client: TestClient) -> None:
    r = client.get("/nope")
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "not_found"
    assert r.json()["error"]["request_id"] == r.headers["x-request-id"]
    big = client.post("/healthz", content=b"x" * 2_000_000, headers={"content-length": "2000000"})
    assert big.status_code == 413
