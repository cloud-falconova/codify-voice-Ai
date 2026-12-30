"""User preferences per workspace, and narrower access to teammates' user rows.

1. ``user_preferences`` (sidebar state, dashboard layout) with optimistic concurrency. A row is
   visible and writable only when BOTH the user and the workspace in the transaction context match.
2. ``users`` becomes self-only. Teammates are read through ``member_profiles()``, which returns
   profile fields only (never password hashes or MFA material) for members of the current workspace,
   and only when the caller is a member of it.

Revision ID: 0003
Revises: 0002
"""

from __future__ import annotations

from alembic import op

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None

ORG = "NULLIF(current_setting('app.org_id', true), '')::uuid"
USR = "NULLIF(current_setting('app.user_id', true), '')::uuid"


def upgrade() -> None:
    op.execute(
        """
        CREATE TABLE codify.user_preferences (
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          user_id uuid NOT NULL REFERENCES codify.users(id) ON DELETE CASCADE,
          key text NOT NULL CHECK (key IN ('shell', 'dashboard')),
          value jsonb NOT NULL CHECK (pg_column_size(value) <= 16384),
          version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
          updated_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (org_id, user_id, key)
        )
        """
    )
    op.execute("ALTER TABLE codify.user_preferences ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE codify.user_preferences FORCE ROW LEVEL SECURITY")
    op.execute(
        "CREATE POLICY own_preferences ON codify.user_preferences "
        f"USING (org_id = {ORG} AND user_id = {USR}) WITH CHECK (org_id = {ORG} AND user_id = {USR})"
    )
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON codify.user_preferences TO codify_app")
    # Teammates: profile fields only, through a definer function bound to the authenticated context.
    op.execute("DROP POLICY users_self_or_org ON codify.users")
    op.execute(f"CREATE POLICY users_self ON codify.users FOR SELECT USING (id = {USR})")
    op.execute(
        f"""
        CREATE FUNCTION codify.member_profiles()
        RETURNS TABLE (user_id uuid, name text, email text, email_norm text, role text,
                       joined_at timestamptz, mfa_enabled boolean)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          SELECT u.id, u.name, u.email, u.email_norm, m.role, m.created_at, u.mfa_enabled_at IS NOT NULL
          FROM codify.memberships m JOIN codify.users u ON u.id = m.user_id
          WHERE m.org_id = {ORG}
            AND EXISTS (SELECT 1 FROM codify.memberships me WHERE me.org_id = {ORG} AND me.user_id = {USR})
        $$
        """
    )
    op.execute("ALTER FUNCTION codify.member_profiles() OWNER TO codify_definer")
    op.execute("REVOKE ALL ON FUNCTION codify.member_profiles() FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION codify.member_profiles() TO codify_app")
    # Dashboard aggregates read the API request log by time window.
    op.execute("CREATE INDEX api_request_log_key_time ON codify.api_request_log (key_id, created_at DESC)")


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS codify.api_request_log_key_time")
    op.execute("DROP FUNCTION IF EXISTS codify.member_profiles()")
    op.execute("DROP POLICY IF EXISTS users_self ON codify.users")
    op.execute(
        f"CREATE POLICY users_self_or_org ON codify.users FOR SELECT USING (id = {USR} OR EXISTS ("
        f"SELECT 1 FROM codify.memberships m WHERE m.org_id = {ORG} AND m.user_id = users.id))"
    )
    op.execute("DROP TABLE IF EXISTS codify.user_preferences")
