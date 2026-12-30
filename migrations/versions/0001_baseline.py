"""Baseline: tenancy foundation, audit, transactional outbox and side-effect ledger.

Every tenant table: ENABLE + FORCE ROW LEVEL SECURITY with USING and WITH CHECK on
org_id = current_setting('app.org_id', true)::uuid. An unset context yields NULL, which matches
no rows and fails every WITH CHECK, so the database fails closed.

Revision ID: 0001
Revises:
"""

from __future__ import annotations

from alembic import op

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None

TENANT_TABLES = ("audit_events", "outbox_events", "task_executions", "side_effects")


def _rls(table: str, column: str = "org_id") -> None:
    op.execute(f"ALTER TABLE codify.{table} ENABLE ROW LEVEL SECURITY")
    op.execute(f"ALTER TABLE codify.{table} FORCE ROW LEVEL SECURITY")
    op.execute(
        f"CREATE POLICY tenant_isolation ON codify.{table} "
        f"USING ({column} = NULLIF(current_setting('app.org_id', true), '')::uuid) "
        f"WITH CHECK ({column} = NULLIF(current_setting('app.org_id', true), '')::uuid)"
    )


def upgrade() -> None:
    op.execute("SET search_path = codify")
    op.execute(
        """
        CREATE TABLE codify.organizations (
          id uuid PRIMARY KEY,
          name text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
          created_at timestamptz NOT NULL DEFAULT now()
        )
        """
    )
    _rls("organizations", "id")

    op.execute(
        """
        CREATE TABLE codify.audit_events (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          actor_user_id uuid,
          actor_source text NOT NULL,
          action text NOT NULL,
          target_type text NOT NULL,
          target_id text,
          reason text,
          metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
          created_at timestamptz NOT NULL DEFAULT now()
        )
        """
    )
    op.execute("CREATE INDEX audit_events_org_time ON codify.audit_events (org_id, created_at DESC)")
    op.execute(
        """
        CREATE FUNCTION codify.forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$
        """
    )
    op.execute(
        "CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON codify.audit_events "
        "FOR EACH ROW EXECUTE FUNCTION codify.forbid_mutation()"
    )

    op.execute(
        """
        CREATE TABLE codify.outbox_events (
          id uuid PRIMARY KEY,
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_.]{2,80}$'),
          payload jsonb NOT NULL,
          status text NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending','published','completed','dead')),
          attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
          available_at timestamptz NOT NULL DEFAULT now(),
          published_at timestamptz,
          completed_at timestamptz,
          last_error text,
          created_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (org_id, id)
        )
        """
    )
    op.execute("CREATE INDEX outbox_due ON codify.outbox_events (status, available_at)")

    op.execute(
        """
        CREATE TABLE codify.task_executions (
          id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          org_id uuid NOT NULL,
          outbox_id uuid NOT NULL,
          attempt integer NOT NULL CHECK (attempt >= 1),
          worker_id text NOT NULL,
          started_at timestamptz NOT NULL DEFAULT now(),
          finished_at timestamptz,
          result text,
          UNIQUE (outbox_id, attempt),
          FOREIGN KEY (org_id, outbox_id) REFERENCES codify.outbox_events(org_id, id) ON DELETE CASCADE
        )
        """
    )

    op.execute(
        """
        CREATE TABLE codify.side_effects (
          id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 8 AND 200),
          provider text NOT NULL,
          request_hash text NOT NULL,
          state text NOT NULL CHECK (state IN ('intended','sent','confirmed','failed','unknown')),
          provider_ref text,
          evidence jsonb,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          reconciled_at timestamptz
        )
        """
    )

    for t in TENANT_TABLES:
        _rls(t)

    # Runtime grants: DML only, never DDL or TRUNCATE. Audit is insert/select only.
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON codify.organizations TO codify_app")
    op.execute("GRANT SELECT, INSERT ON codify.audit_events TO codify_app")
    op.execute("GRANT SELECT, INSERT, UPDATE ON codify.outbox_events, codify.side_effects TO codify_app")
    op.execute("GRANT SELECT, INSERT, UPDATE ON codify.task_executions TO codify_app")
    op.execute("GRANT SELECT ON codify.alembic_version TO codify_app")

    # Cross-tenant relay functions: owned by codify_definer (BYPASSRLS, NOLOGIN). They expose only
    # ids, org ids and kinds, never payloads, and only to codify_app.
    op.execute("GRANT SELECT, UPDATE ON codify.outbox_events TO codify_definer")
    op.execute(
        """
        CREATE FUNCTION codify.outbox_claim_pending(n integer)
        RETURNS TABLE (id uuid, org_id uuid, kind text)
        LANGUAGE sql SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          UPDATE codify.outbox_events o SET status = 'published', published_at = now()
          WHERE o.id IN (
            SELECT e.id FROM codify.outbox_events e
            WHERE e.status = 'pending' AND e.available_at <= now()
            ORDER BY e.available_at LIMIT LEAST(GREATEST(n, 1), 500)
            FOR UPDATE SKIP LOCKED)
          RETURNING o.id, o.org_id, o.kind
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION codify.outbox_claim_stale(older_than_seconds integer, n integer)
        RETURNS TABLE (id uuid, org_id uuid, kind text)
        LANGUAGE sql SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          UPDATE codify.outbox_events o SET published_at = now()
          WHERE o.id IN (
            SELECT e.id FROM codify.outbox_events e
            WHERE e.status = 'published'
              AND e.published_at < now() - make_interval(secs => GREATEST(older_than_seconds, 1))
            ORDER BY e.published_at LIMIT LEAST(GREATEST(n, 1), 500)
            FOR UPDATE SKIP LOCKED)
          RETURNING o.id, o.org_id, o.kind
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION codify.outbox_release(ids uuid[]) RETURNS void
        LANGUAGE sql SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          UPDATE codify.outbox_events SET status = 'pending', published_at = NULL
          WHERE id = ANY(ids) AND status = 'published'
        $$
        """
    )
    for fn in (
        "outbox_claim_pending(integer)",
        "outbox_claim_stale(integer, integer)",
        "outbox_release(uuid[])",
    ):
        op.execute(f"ALTER FUNCTION codify.{fn} OWNER TO codify_definer")
        op.execute(f"REVOKE ALL ON FUNCTION codify.{fn} FROM PUBLIC")
        op.execute(f"GRANT EXECUTE ON FUNCTION codify.{fn} TO codify_app")


def downgrade() -> None:
    for fn in (
        "outbox_release(uuid[])",
        "outbox_claim_stale(integer, integer)",
        "outbox_claim_pending(integer)",
    ):
        op.execute(f"DROP FUNCTION IF EXISTS codify.{fn}")
    op.execute("REVOKE ALL ON codify.outbox_events FROM codify_definer")
    for t in ("side_effects", "task_executions", "outbox_events", "audit_events", "organizations"):
        op.execute(f"DROP TABLE IF EXISTS codify.{t} CASCADE")
    op.execute("DROP FUNCTION IF EXISTS codify.forbid_mutation()")
