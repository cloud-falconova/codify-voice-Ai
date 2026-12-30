"""Alembic environment. Runs as the schema owner role (CODIFY_MIGRATIONS_DATABASE_URL)."""

from __future__ import annotations

import os

from alembic import context
from sqlalchemy import create_engine, text

url = os.environ.get("CODIFY_MIGRATIONS_DATABASE_URL", "")
if not url:
    raise SystemExit("CODIFY_MIGRATIONS_DATABASE_URL is required (schema owner connection)")


def run() -> None:
    engine = create_engine(url)
    with engine.connect() as conn:
        conn.execute(text("SET search_path = codify"))
        conn.commit()
        context.configure(connection=conn, version_table_schema="codify", transaction_per_migration=True)
        with context.begin_transaction():
            context.run_migrations()


run()
