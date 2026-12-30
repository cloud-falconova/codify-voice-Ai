"""SQLAlchemy engines with fail-closed tenant context.

Rules enforced here:
- Tenant context is set with ``set_config(..., true)``, i.e. transaction-local. It disappears at
  COMMIT/ROLLBACK, so a pooled connection can never carry one tenant's context into the next use.
- As a second guard, every connection runs ``RESET ALL`` when it is returned to the pool.
- Context values come only from authenticated callers (API auth, task payloads validated by the
  worker); this module never reads them from requests.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from sqlalchemy import Engine, create_engine, event, text
from sqlalchemy.orm import Session, sessionmaker

from codify_core.config import Settings

ROLES = ("owner", "admin", "operator", "viewer", "system")


def make_engine(url: str, *, pool_size: int = 5, statement_timeout_ms: int = 15_000) -> Engine:
    engine = create_engine(
        url,
        pool_size=pool_size,
        max_overflow=0,
        pool_pre_ping=True,
        connect_args={"options": f"-c statement_timeout={statement_timeout_ms} -c search_path=codify"},
    )

    @event.listens_for(engine, "checkin")
    def _reset_on_checkin(dbapi_connection: Any, _record: Any) -> None:
        # Second guard: transaction-local settings are already gone; clear anything else.
        try:
            cur = dbapi_connection.cursor()
            cur.execute("RESET ALL")
            cur.close()
            dbapi_connection.commit()
        except Exception:  # noqa: BLE001 - a broken connection is discarded by the pool anyway
            dbapi_connection.invalidate() if hasattr(dbapi_connection, "invalidate") else None

    return engine


def runtime_engine(settings: Settings) -> Engine:
    return make_engine(
        settings.database_url.get_secret_value(),
        pool_size=settings.db_pool_size,
        statement_timeout_ms=settings.db_statement_timeout_ms,
    )


@contextmanager
def tenant_transaction(
    session_factory: sessionmaker[Session], *, org_id: uuid.UUID, user_id: uuid.UUID | None, role: str
) -> Iterator[Session]:
    """Open a transaction bound to one tenant. Commits on success, rolls back on error."""
    if not isinstance(org_id, uuid.UUID):
        raise TypeError("org_id must be a UUID from an authenticated source")
    if role not in ROLES:
        raise ValueError(f"unknown role {role!r}")
    with session_factory() as session, session.begin():
        session.execute(
            text(
                "SELECT set_config('app.org_id', :org, true), set_config('app.user_id', :user, true),"
                " set_config('app.role', :role, true)"
            ),
            {"org": str(org_id), "user": str(user_id) if user_id else "", "role": role},
        )
        yield session


@contextmanager
def user_transaction(session_factory: sessionmaker[Session], *, user_id: uuid.UUID) -> Iterator[Session]:
    """A transaction bound to one user and no org: only that user's own rows are visible
    (their profile, sessions, memberships and the names of their workspaces)."""
    if not isinstance(user_id, uuid.UUID):
        raise TypeError("user_id must be a UUID from an authenticated source")
    with session_factory() as session, session.begin():
        session.execute(
            text(
                "SELECT set_config('app.org_id', '', true), set_config('app.user_id', :user, true),"
                " set_config('app.role', '', true)"
            ),
            {"user": str(user_id)},
        )
        yield session


@contextmanager
def global_transaction(session_factory: sessionmaker[Session]) -> Iterator[Session]:
    """A transaction with NO tenant context. Tenant tables are invisible here by design."""
    with session_factory() as session, session.begin():
        yield session
