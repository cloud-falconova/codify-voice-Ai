"""Agents, knowledge and rehearsals (Phase 3).

Every table is tenant-scoped with fail-closed RLS (``org_id`` must equal the transaction's
``app.org_id``). Child tables reference their parent through ``(org_id, id)`` composite foreign
keys, so a row can never point at another workspace's agent, version, document or rehearsal even
if application code passed a wrong id. Versions and deployments are append-only (UPDATE and DELETE
raise), and the runtime role is granted only SELECT and INSERT on them.

Revision ID: 0005
Revises: 0004
"""

from __future__ import annotations

from alembic import op

revision = "0005"
down_revision = "0004"
branch_labels = None
depends_on = None

ORG = "NULLIF(current_setting('app.org_id', true), '')::uuid"

TABLES = (
    "connections",
    "agents",
    "agent_versions",
    "agent_deployments",
    "preview_nonces",
    "knowledge_documents",
    "object_blobs",
    "knowledge_chunks",
    "teach_drafts",
    "tool_executions",
    "sim_calendar_bookings",
    "rehearsals",
    "rehearsal_turns",
    "evaluation_runs",
)

GRANTS = {
    "connections": "SELECT, INSERT, UPDATE",
    "agents": "SELECT, INSERT, UPDATE",
    "agent_versions": "SELECT, INSERT",
    "agent_deployments": "SELECT, INSERT",
    "preview_nonces": "SELECT, INSERT, DELETE",
    "knowledge_documents": "SELECT, INSERT, UPDATE",
    "object_blobs": "SELECT, INSERT, UPDATE, DELETE",
    "knowledge_chunks": "SELECT, INSERT, DELETE",
    "teach_drafts": "SELECT, INSERT, UPDATE",
    "tool_executions": "SELECT, INSERT, UPDATE",
    "sim_calendar_bookings": "SELECT, INSERT",
    "rehearsals": "SELECT, INSERT, UPDATE",
    "rehearsal_turns": "SELECT, INSERT",
    "evaluation_runs": "SELECT, INSERT",
}


def upgrade() -> None:
    op.execute(
        """
        CREATE TABLE codify.connections (
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          kind text NOT NULL CHECK (kind IN ('calendar', 'messaging')),
          provider text NOT NULL CHECK (length(provider) BETWEEN 2 AND 40),
          is_simulated boolean NOT NULL,
          status text NOT NULL
            CHECK (status IN ('verified', 'unconfigured', 'invalid', 'revoked', 'validating')),
          status_reason text CHECK (length(status_reason) <= 200),
          verified_at timestamptz,
          updated_by text NOT NULL,
          updated_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (org_id, kind)
        )
        """
    )
    op.execute(
        """
        CREATE TABLE codify.agents (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          name text NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
          purpose text NOT NULL CHECK (purpose IN ('inbound_receptionist', 'instant_lead', 'campaign')),
          lifecycle text NOT NULL DEFAULT 'draft'
            CHECK (lifecycle IN ('draft', 'active', 'paused', 'archived')),
          draft jsonb NOT NULL CHECK (pg_column_size(draft) <= 524288),
          draft_revision integer NOT NULL DEFAULT 1 CHECK (draft_revision >= 1),
          draft_updated_at timestamptz NOT NULL DEFAULT now(),
          draft_updated_by text NOT NULL,
          created_by text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          archived_at timestamptz,
          UNIQUE (org_id, id)
        )
        """
    )
    op.execute("CREATE INDEX agents_org_recent ON codify.agents (org_id, draft_updated_at DESC)")
    op.execute(
        """
        CREATE TABLE codify.agent_versions (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          org_id uuid NOT NULL,
          agent_id uuid NOT NULL,
          version_number integer NOT NULL CHECK (version_number >= 1),
          snapshot jsonb NOT NULL CHECK (pg_column_size(snapshot) <= 524288),
          snapshot_hash text NOT NULL CHECK (length(snapshot_hash) = 64),
          content_hash text NOT NULL CHECK (length(content_hash) = 64),
          source_draft_revision integer NOT NULL,
          published_by text NOT NULL,
          note text CHECK (length(note) <= 200),
          created_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (agent_id, version_number),
          UNIQUE (org_id, id),
          UNIQUE (org_id, agent_id, id),
          FOREIGN KEY (org_id, agent_id) REFERENCES codify.agents (org_id, id)
        )
        """
    )
    op.execute(
        """
        CREATE TABLE codify.agent_deployments (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          org_id uuid NOT NULL,
          agent_id uuid NOT NULL,
          version_id uuid NOT NULL,
          channel text NOT NULL DEFAULT 'default' CHECK (channel = 'default'),
          kind text NOT NULL CHECK (kind IN ('publish', 'rollback')),
          seq integer NOT NULL CHECK (seq >= 1),
          created_by text NOT NULL,
          reason text CHECK (length(reason) <= 200),
          created_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (agent_id, channel, seq),
          FOREIGN KEY (org_id, agent_id) REFERENCES codify.agents (org_id, id),
          FOREIGN KEY (org_id, agent_id, version_id) REFERENCES codify.agent_versions (org_id, agent_id, id)
        )
        """
    )
    for table in ("agent_versions", "agent_deployments"):
        op.execute(
            f"CREATE TRIGGER {table}_append_only BEFORE UPDATE OR DELETE ON codify.{table} "
            "FOR EACH ROW EXECUTE FUNCTION codify.forbid_mutation()"
        )
    op.execute(
        """
        CREATE TABLE codify.preview_nonces (
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          nonce text NOT NULL CHECK (length(nonce) BETWEEN 8 AND 64),
          action text NOT NULL CHECK (length(action) <= 40),
          used_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (org_id, nonce)
        )
        """
    )
    op.execute("CREATE INDEX preview_nonces_age ON codify.preview_nonces (org_id, used_at)")
    op.execute(
        """
        CREATE TABLE codify.knowledge_documents (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          org_id uuid NOT NULL,
          agent_id uuid NOT NULL,
          filename text NOT NULL CHECK (length(filename) BETWEEN 1 AND 120),
          mime_type text NOT NULL CHECK (mime_type IN ('text/plain', 'text/markdown', 'text/csv')),
          size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 204800),
          sha256 text NOT NULL CHECK (length(sha256) = 64),
          storage_key text CHECK (length(storage_key) <= 200),
          status text NOT NULL CHECK (status IN ('uploaded', 'indexing', 'ready', 'failed', 'removed')),
          status_reason text CHECK (length(status_reason) <= 200),
          revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
          uploaded_by text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (org_id, id),
          FOREIGN KEY (org_id, agent_id) REFERENCES codify.agents (org_id, id) ON DELETE CASCADE
        )
        """
    )
    op.execute("CREATE INDEX knowledge_documents_agent ON codify.knowledge_documents (org_id, agent_id)")
    op.execute(
        """
        CREATE TABLE codify.object_blobs (
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          key text NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
          content bytea NOT NULL CHECK (octet_length(content) <= 1048576),
          created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (org_id, key)
        )
        """
    )
    op.execute(
        """
        CREATE TABLE codify.knowledge_chunks (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          org_id uuid NOT NULL,
          document_id uuid NOT NULL,
          revision integer NOT NULL,
          ordinal integer NOT NULL CHECK (ordinal >= 0),
          text text NOT NULL CHECK (length(text) BETWEEN 1 AND 1000),
          tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, text)) STORED,
          UNIQUE (document_id, revision, ordinal),
          FOREIGN KEY (org_id, document_id)
            REFERENCES codify.knowledge_documents (org_id, id) ON DELETE CASCADE
        )
        """
    )
    op.execute("CREATE INDEX knowledge_chunks_tsv ON codify.knowledge_chunks USING gin (tsv)")
    op.execute("CREATE INDEX knowledge_chunks_doc ON codify.knowledge_chunks (org_id, document_id, revision)")
    op.execute(
        """
        CREATE TABLE codify.teach_drafts (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          org_id uuid NOT NULL,
          agent_id uuid NOT NULL,
          input_text text NOT NULL CHECK (length(input_text) <= 8000),
          proposal jsonb NOT NULL,
          status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'applied', 'discarded')),
          created_by text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          FOREIGN KEY (org_id, agent_id) REFERENCES codify.agents (org_id, id) ON DELETE CASCADE
        )
        """
    )
    op.execute(
        """
        CREATE TABLE codify.tool_executions (
          id uuid PRIMARY KEY,
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          context_type text NOT NULL CHECK (context_type IN ('call', 'rehearsal')),
          context_id text NOT NULL CHECK (length(context_id) <= 120),
          tool_key text NOT NULL CHECK (length(tool_key) <= 60),
          idempotency_key text NOT NULL CHECK (length(idempotency_key) <= 200),
          args jsonb NOT NULL,
          status text NOT NULL CHECK (status IN ('requested', 'policy_checked', 'executing', 'succeeded',
                                                 'failed', 'unknown', 'denied', 'simulated')),
          status_reason text CHECK (length(status_reason) <= 300),
          receipt jsonb,
          is_simulated boolean NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (org_id, idempotency_key)
        )
        """
    )
    op.execute(
        """
        CREATE TABLE codify.sim_calendar_bookings (
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          scope text NOT NULL CHECK (length(scope) BETWEEN 1 AND 120),
          idempotency_key text NOT NULL CHECK (length(idempotency_key) <= 200),
          booking_ref text NOT NULL CHECK (length(booking_ref) <= 20),
          slot_date text NOT NULL CHECK (slot_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
          slot_time text NOT NULL CHECK (slot_time ~ '^[0-9]{2}:[0-9]{2}$'),
          caller_name text NOT NULL CHECK (length(caller_name) <= 80),
          service text NOT NULL CHECK (length(service) <= 80),
          created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (org_id, scope, idempotency_key),
          UNIQUE (org_id, scope, slot_date, slot_time),
          UNIQUE (org_id, scope, booking_ref)
        )
        """
    )
    op.execute(
        """
        CREATE TABLE codify.rehearsals (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          org_id uuid NOT NULL,
          agent_id uuid NOT NULL,
          source text NOT NULL CHECK (source IN ('draft', 'version')),
          agent_version_id uuid,
          snapshot jsonb NOT NULL CHECK (pg_column_size(snapshot) <= 524288),
          channel text NOT NULL CHECK (channel IN ('text', 'voice_sim')),
          scenario text NOT NULL
            CHECK (scenario IN ('normal', 'calendar_timeout', 'calendar_error', 'no_slots')),
          state jsonb NOT NULL,
          status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
          usage_paise integer NOT NULL DEFAULT 0 CHECK (usage_paise >= 0),
          created_by text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (org_id, id),
          FOREIGN KEY (org_id, agent_id) REFERENCES codify.agents (org_id, id) ON DELETE CASCADE,
          FOREIGN KEY (org_id, agent_version_id) REFERENCES codify.agent_versions (org_id, id)
        )
        """
    )
    op.execute("CREATE INDEX rehearsals_agent ON codify.rehearsals (org_id, agent_id, created_at DESC)")
    op.execute(
        """
        CREATE TABLE codify.rehearsal_turns (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          org_id uuid NOT NULL,
          rehearsal_id uuid NOT NULL,
          ordinal integer NOT NULL CHECK (ordinal >= 0),
          speaker text NOT NULL CHECK (speaker IN ('agent', 'caller')),
          locale text CHECK (length(locale) <= 10),
          text text NOT NULL CHECK (length(text) <= 4000),
          trace jsonb NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (rehearsal_id, ordinal),
          FOREIGN KEY (org_id, rehearsal_id) REFERENCES codify.rehearsals (org_id, id) ON DELETE CASCADE
        )
        """
    )
    op.execute(
        """
        CREATE TABLE codify.evaluation_runs (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          org_id uuid NOT NULL,
          agent_id uuid NOT NULL,
          suite text NOT NULL CHECK (length(suite) <= 40),
          source_draft_revision integer NOT NULL,
          results jsonb NOT NULL,
          passed integer NOT NULL CHECK (passed >= 0),
          failed integer NOT NULL CHECK (failed >= 0),
          needs_review integer NOT NULL CHECK (needs_review >= 0),
          created_by text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          FOREIGN KEY (org_id, agent_id) REFERENCES codify.agents (org_id, id) ON DELETE CASCADE
        )
        """
    )
    op.execute(
        "CREATE INDEX evaluation_runs_agent ON codify.evaluation_runs (org_id, agent_id, created_at DESC)"
    )
    for table in TABLES:
        op.execute(f"ALTER TABLE codify.{table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE codify.{table} FORCE ROW LEVEL SECURITY")
        op.execute(
            f"CREATE POLICY tenant_isolation ON codify.{table}"
            f" USING (org_id = {ORG}) WITH CHECK (org_id = {ORG})"
        )
        op.execute(f"GRANT {GRANTS[table]} ON codify.{table} TO codify_app")


def downgrade() -> None:
    for table in reversed(TABLES):
        op.execute(f"DROP TABLE IF EXISTS codify.{table}")
