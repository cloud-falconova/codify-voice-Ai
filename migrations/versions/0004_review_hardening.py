"""Security review hardening (PR #4 review, 30 Dec 2026).

1. Email ownership before accounts exist: ``pending_signups`` holds a signup (name, email, Argon2id
   hash, workspace name) until the mailbox owner opens the activation link. Users are created only
   then, so an address cannot be squatted and signup/sign-in responses reveal nothing.
2. Refresh-token grace: the sealed successor is kept on the rotated token, so a retry inside the
   grace window (parallel requests, a lost response) receives the same successor instead of ending
   the session. Reuse after the window still revokes the session.
3. Worker-only functions: email delivery and vault re-wrap run as ``codify_worker`` (created by
   deploy/postgres/bootstrap.sh); the API role can no longer read the email outbox.
4. ``auth_lookup_api_key`` also reports revoked/expired keys (without granting access), so failed
   requests are logged and counted. The old ``auth_resolve_api_key`` keeps returning active keys
   only, so an older API process during a rolling deploy cannot accept an inactive key.
5. ``auth_purge_signups`` (worker only) deletes expired or used pending signups after 7 days.

Revision ID: 0004
Revises: 0003
"""

from __future__ import annotations

from alembic import op

revision = "0004"
down_revision = "0003"
branch_labels = None
depends_on = None

WORKER_FUNCTIONS = (
    "email_claim(integer)",
    "email_finish(uuid, boolean, text)",
    "vault_stale_totp(text, integer)",
)
NEW_FUNCTIONS = (
    "auth_purge_signups()",
    "auth_lookup_api_key(text)",
    "auth_consume_signup(uuid)",
    "auth_resolve_signup(text)",
)


def _definer(signature: str, body: str, grant_to: str = "codify_app") -> None:
    op.execute(body)
    op.execute(f"ALTER FUNCTION codify.{signature} OWNER TO codify_definer")
    op.execute(f"REVOKE ALL ON FUNCTION codify.{signature} FROM PUBLIC")
    op.execute(f"GRANT EXECUTE ON FUNCTION codify.{signature} TO {grant_to}")


def upgrade() -> None:
    op.execute(
        """
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'codify_worker') THEN
            RAISE EXCEPTION 'role codify_worker is missing: see deploy/postgres/bootstrap.sh';
          END IF;
        END $$
        """
    )

    # ---- 1. pending signups (no policies: only the definer functions below can read them)
    op.execute(
        """
        CREATE TABLE codify.pending_signups (
          id uuid PRIMARY KEY,
          email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
          email_norm text NOT NULL CHECK (email_norm = lower(email_norm)),
          name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
          org_name text NOT NULL CHECK (length(org_name) BETWEEN 2 AND 120),
          password_hash text NOT NULL,
          token_hash text NOT NULL UNIQUE,
          created_at timestamptz NOT NULL DEFAULT now(),
          expires_at timestamptz NOT NULL,
          consumed_at timestamptz
        )
        """
    )
    op.execute(
        "CREATE INDEX pending_signups_email ON codify.pending_signups (email_norm) WHERE consumed_at IS NULL"
    )
    op.execute("ALTER TABLE codify.pending_signups ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE codify.pending_signups FORCE ROW LEVEL SECURITY")
    op.execute("CREATE POLICY pending_signups_insert ON codify.pending_signups FOR INSERT WITH CHECK (true)")
    op.execute("GRANT INSERT ON codify.pending_signups TO codify_app")
    op.execute("GRANT SELECT, UPDATE ON codify.pending_signups TO codify_definer")
    _definer(
        "auth_resolve_signup(text)",
        """
        CREATE FUNCTION codify.auth_resolve_signup(p_hash text)
        RETURNS TABLE (signup_id uuid, email text, email_norm text, name text, org_name text,
                       password_hash text)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          SELECT p.id, p.email, p.email_norm, p.name, p.org_name, p.password_hash
          FROM codify.pending_signups p
          WHERE p.token_hash = p_hash AND p.consumed_at IS NULL AND p.expires_at > now()
        $$
        """,
    )
    _definer(
        "auth_consume_signup(uuid)",
        """
        CREATE FUNCTION codify.auth_consume_signup(p_id uuid)
        RETURNS boolean
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = codify, pg_temp AS $$
        DECLARE v_email text;
        BEGIN
          UPDATE codify.pending_signups SET consumed_at = now()
            WHERE id = p_id AND consumed_at IS NULL AND expires_at > now()
            RETURNING email_norm INTO v_email;
          IF v_email IS NULL THEN
            RETURN false;
          END IF;
          -- Every other pending signup for the address dies with this one.
          UPDATE codify.pending_signups SET consumed_at = now()
            WHERE email_norm = v_email AND consumed_at IS NULL;
          RETURN true;
        END $$
        """,
    )
    op.execute("ALTER TABLE codify.email_outbox DROP CONSTRAINT email_outbox_template_check")
    op.execute(
        "ALTER TABLE codify.email_outbox ADD CONSTRAINT email_outbox_template_check CHECK "
        "(template IN ('password_reset','signup_existing','signup_verify','invitation'))"
    )

    # ---- 2. refresh successor kept (sealed) for the grace window
    op.execute("ALTER TABLE codify.refresh_tokens ADD COLUMN successor_sealed text")

    # ---- 3. worker-only delivery functions
    for fn in WORKER_FUNCTIONS:
        op.execute(f"REVOKE EXECUTE ON FUNCTION codify.{fn} FROM codify_app")
        op.execute(f"GRANT EXECUTE ON FUNCTION codify.{fn} TO codify_worker")

    # ---- 4. API-key lookup that also reports inactive keys (callers must check `active`)
    _definer(
        "auth_lookup_api_key(text)",
        """
        CREATE FUNCTION codify.auth_lookup_api_key(p_hash text)
        RETURNS TABLE (key_id uuid, org_id uuid, created_by uuid, active boolean)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          SELECT k.id, k.org_id, k.created_by, (k.revoked_at IS NULL AND k.expires_at > now())
          FROM codify.api_keys k WHERE k.key_hash = p_hash
        $$
        """,
    )

    # ---- 5. retention for pending signups (worker only)
    op.execute("GRANT DELETE ON codify.pending_signups TO codify_definer")
    _definer(
        "auth_purge_signups()",
        """
        CREATE FUNCTION codify.auth_purge_signups()
        RETURNS integer
        LANGUAGE sql SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          WITH gone AS (
            DELETE FROM codify.pending_signups
            WHERE coalesce(consumed_at, expires_at) < now() - interval '7 days'
            RETURNING 1)
          SELECT count(*)::integer FROM gone
        $$
        """,
        grant_to="codify_worker",
    )


def downgrade() -> None:
    for fn in NEW_FUNCTIONS:
        op.execute(f"DROP FUNCTION IF EXISTS codify.{fn}")
    for fn in WORKER_FUNCTIONS:
        op.execute(f"REVOKE EXECUTE ON FUNCTION codify.{fn} FROM codify_worker")
        op.execute(f"GRANT EXECUTE ON FUNCTION codify.{fn} TO codify_app")
    op.execute("ALTER TABLE codify.refresh_tokens DROP COLUMN successor_sealed")
    op.execute("DELETE FROM codify.email_outbox WHERE template = 'signup_verify'")
    op.execute("ALTER TABLE codify.email_outbox DROP CONSTRAINT email_outbox_template_check")
    op.execute(
        "ALTER TABLE codify.email_outbox ADD CONSTRAINT email_outbox_template_check CHECK "
        "(template IN ('password_reset','signup_existing','invitation'))"
    )
    op.execute("DROP TABLE IF EXISTS codify.pending_signups")
