"""Identity and access: users, memberships, sessions, refresh tokens, MFA, password resets,
invitations, API keys, idempotency keys, email outbox, auth events and the ops audit log.

Row-level security, fail closed (ADR 0003):
- Tenant tables use ``org_id = app.org_id``.
- User-owned tables (sessions, refresh tokens, recovery codes, resets) use ``user_id = app.user_id``.
- ``users`` rows are visible to themselves and to members of the current org.
- ``memberships`` rows are visible within the current org, and a user sees their own memberships.

Pre-authentication lookups (login by email, refresh/reset/invitation/API-key tokens) go through
narrow SECURITY DEFINER "credential resolution" functions that take a normalised email or a token
digest and return only what the next step needs. The application then sets the tenant context
from those database-sourced values and continues under RLS.

Revision ID: 0002
Revises: 0001
"""

from __future__ import annotations

from alembic import op

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None

ORG = "NULLIF(current_setting('app.org_id', true), '')::uuid"
USR = "NULLIF(current_setting('app.user_id', true), '')::uuid"


def _enable(table: str) -> None:
    op.execute(f"ALTER TABLE codify.{table} ENABLE ROW LEVEL SECURITY")
    op.execute(f"ALTER TABLE codify.{table} FORCE ROW LEVEL SECURITY")


def _org_policy(table: str) -> None:
    _enable(table)
    op.execute(
        f"CREATE POLICY tenant_isolation ON codify.{table} USING (org_id = {ORG}) WITH CHECK (org_id = {ORG})"
    )


def _user_policy(table: str) -> None:
    _enable(table)
    op.execute(
        f"CREATE POLICY user_isolation ON codify.{table} USING (user_id = {USR}) WITH CHECK (user_id = {USR})"
    )


def _definer(signature: str, body: str, *, grant_to: str = "codify_app") -> None:
    op.execute(body)
    op.execute(f"ALTER FUNCTION codify.{signature} OWNER TO codify_definer")
    op.execute(f"REVOKE ALL ON FUNCTION codify.{signature} FROM PUBLIC")
    op.execute(f"GRANT EXECUTE ON FUNCTION codify.{signature} TO {grant_to}")


DEFINER_FUNCTIONS = (
    "auth_find_user(text)",
    "auth_resolve_refresh(text)",
    "auth_resolve_reset(text)",
    "auth_resolve_invitation(text)",
    "auth_resolve_api_key(text)",
    "email_claim(integer)",
    "email_finish(uuid, boolean, text)",
    "vault_stale_totp(text, integer)",
    "ops_org_overview(text)",
)

TABLES = (
    "ops_audit_log",
    "email_outbox",
    "auth_events",
    "idempotency_keys",
    "api_request_log",
    "api_keys",
    "invitations",
    "password_resets",
    "mfa_recovery_codes",
    "refresh_tokens",
    "auth_sessions",
    "memberships",
    "users",
)


def upgrade() -> None:  # noqa: PLR0915 - one linear DDL script reads best
    op.execute("SET search_path = codify")

    op.execute(
        """
        CREATE TABLE codify.users (
          id uuid PRIMARY KEY,
          email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
          email_norm text NOT NULL UNIQUE CHECK (email_norm = lower(email_norm)),
          name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
          password_hash text NOT NULL,
          password_changed_at timestamptz NOT NULL DEFAULT now(),
          mfa_totp_secret text,
          mfa_pending_secret text,
          mfa_enabled_at timestamptz,
          mfa_last_step bigint,
          disabled_at timestamptz,
          created_at timestamptz NOT NULL DEFAULT now(),
          CHECK ((mfa_enabled_at IS NULL) = (mfa_totp_secret IS NULL))
        )
        """
    )
    op.execute(
        """
        CREATE TABLE codify.memberships (
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          user_id uuid NOT NULL REFERENCES codify.users(id) ON DELETE CASCADE,
          role text NOT NULL CHECK (role IN ('owner','admin','operator','viewer')),
          created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (org_id, user_id)
        )
        """
    )
    op.execute("CREATE INDEX memberships_user ON codify.memberships (user_id)")

    op.execute(
        """
        CREATE TABLE codify.auth_sessions (
          id uuid PRIMARY KEY,
          user_id uuid NOT NULL REFERENCES codify.users(id) ON DELETE CASCADE,
          org_id uuid REFERENCES codify.organizations(id) ON DELETE SET NULL,
          auth_level text NOT NULL CHECK (auth_level IN ('password','mfa')),
          user_agent text CHECK (length(user_agent) <= 300),
          created_at timestamptz NOT NULL DEFAULT now(),
          last_used_at timestamptz NOT NULL DEFAULT now(),
          expires_at timestamptz NOT NULL,
          revoked_at timestamptz,
          revoke_reason text
        )
        """
    )
    op.execute("CREATE INDEX auth_sessions_user ON codify.auth_sessions (user_id) WHERE revoked_at IS NULL")
    op.execute(
        """
        CREATE TABLE codify.refresh_tokens (
          id uuid PRIMARY KEY,
          session_id uuid NOT NULL REFERENCES codify.auth_sessions(id) ON DELETE CASCADE,
          user_id uuid NOT NULL REFERENCES codify.users(id) ON DELETE CASCADE,
          token_hash text NOT NULL UNIQUE,
          created_at timestamptz NOT NULL DEFAULT now(),
          expires_at timestamptz NOT NULL,
          used_at timestamptz
        )
        """
    )
    op.execute("CREATE INDEX refresh_tokens_session ON codify.refresh_tokens (session_id)")
    op.execute(
        """
        CREATE TABLE codify.mfa_recovery_codes (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id uuid NOT NULL REFERENCES codify.users(id) ON DELETE CASCADE,
          code_hash text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          used_at timestamptz,
          UNIQUE (user_id, code_hash)
        )
        """
    )
    op.execute(
        """
        CREATE TABLE codify.password_resets (
          id uuid PRIMARY KEY,
          user_id uuid NOT NULL REFERENCES codify.users(id) ON DELETE CASCADE,
          token_hash text NOT NULL UNIQUE,
          created_at timestamptz NOT NULL DEFAULT now(),
          expires_at timestamptz NOT NULL,
          used_at timestamptz
        )
        """
    )
    op.execute(
        """
        CREATE TABLE codify.invitations (
          id uuid PRIMARY KEY,
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          email_norm text NOT NULL CHECK (email_norm = lower(email_norm)),
          role text NOT NULL CHECK (role IN ('admin','operator','viewer')),
          token_hash text NOT NULL UNIQUE,
          invited_by uuid NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          expires_at timestamptz NOT NULL,
          accepted_at timestamptz,
          accepted_by uuid,
          revoked_at timestamptz
        )
        """
    )
    op.execute(
        "CREATE UNIQUE INDEX invitations_open ON codify.invitations (org_id, email_norm) "
        "WHERE accepted_at IS NULL AND revoked_at IS NULL"
    )
    op.execute(
        """
        CREATE TABLE codify.api_keys (
          id uuid PRIMARY KEY,
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          name text NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
          prefix text NOT NULL,
          key_hash text NOT NULL UNIQUE,
          scopes text[] NOT NULL CHECK (scopes <@ ARRAY['read','calls:write','agents:write']::text[]
                                        AND cardinality(scopes) >= 1),
          created_by uuid NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          expires_at timestamptz NOT NULL,
          revoked_at timestamptz,
          last_used_at timestamptz
        )
        """
    )
    op.execute(
        """
        CREATE TABLE codify.api_request_log (
          id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          key_id uuid NOT NULL,
          method text NOT NULL,
          path text NOT NULL,
          status integer NOT NULL,
          request_id text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        )
        """
    )
    op.execute("CREATE INDEX api_request_log_org_time ON codify.api_request_log (org_id, created_at DESC)")
    op.execute(
        """
        CREATE TABLE codify.idempotency_keys (
          org_id uuid NOT NULL REFERENCES codify.organizations(id) ON DELETE CASCADE,
          principal text NOT NULL,
          key text NOT NULL CHECK (length(key) BETWEEN 8 AND 200),
          operation text NOT NULL,
          request_hash text NOT NULL,
          status_code integer,
          response jsonb,
          created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (org_id, principal, key)
        )
        """
    )
    op.execute(
        """
        CREATE TABLE codify.auth_events (
          id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          user_id uuid,
          kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_.]{2,60}$'),
          subject_hash text,
          detail jsonb NOT NULL DEFAULT '{}'::jsonb,
          created_at timestamptz NOT NULL DEFAULT now()
        )
        """
    )
    op.execute(
        "CREATE TRIGGER auth_events_append_only BEFORE UPDATE OR DELETE ON codify.auth_events "
        "FOR EACH ROW EXECUTE FUNCTION codify.forbid_mutation()"
    )
    op.execute(
        """
        CREATE TABLE codify.email_outbox (
          id uuid PRIMARY KEY,
          to_address text NOT NULL CHECK (length(to_address) BETWEEN 3 AND 254),
          template text NOT NULL CHECK (template IN ('password_reset','signup_existing','invitation')),
          params jsonb NOT NULL DEFAULT '{}'::jsonb,
          status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','dead')),
          attempts integer NOT NULL DEFAULT 0,
          available_at timestamptz NOT NULL DEFAULT now(),
          claimed_at timestamptz,
          sent_at timestamptz,
          last_error text,
          created_at timestamptz NOT NULL DEFAULT now()
        )
        """
    )
    op.execute("CREATE INDEX email_outbox_due ON codify.email_outbox (status, available_at)")
    op.execute(
        """
        CREATE TABLE codify.ops_audit_log (
          id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          db_user text NOT NULL,
          function_name text NOT NULL,
          reason text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        )
        """
    )
    op.execute(
        "CREATE TRIGGER ops_audit_log_append_only BEFORE UPDATE OR DELETE ON codify.ops_audit_log "
        "FOR EACH ROW EXECUTE FUNCTION codify.forbid_mutation()"
    )

    # ---- Row-level security ----
    _enable("users")
    op.execute(
        f"CREATE POLICY users_self_or_org ON codify.users FOR SELECT USING (id = {USR} OR EXISTS ("
        f"SELECT 1 FROM codify.memberships m WHERE m.user_id = users.id AND m.org_id = {ORG}))"
    )
    op.execute(f"CREATE POLICY users_insert_self ON codify.users FOR INSERT WITH CHECK (id = {USR})")
    op.execute(
        f"CREATE POLICY users_update_self ON codify.users FOR UPDATE USING (id = {USR})"
        f" WITH CHECK (id = {USR})"
    )

    _org_policy("memberships")
    op.execute(f"CREATE POLICY memberships_own ON codify.memberships FOR SELECT USING (user_id = {USR})")
    # A user may see the names of the workspaces they belong to (workspace switcher).
    op.execute(
        f"CREATE POLICY organizations_member ON codify.organizations FOR SELECT USING (EXISTS ("
        f"SELECT 1 FROM codify.memberships m WHERE m.org_id = organizations.id AND m.user_id = {USR}))"
    )

    for t in ("auth_sessions", "refresh_tokens", "mfa_recovery_codes", "password_resets"):
        _user_policy(t)
    for t in ("invitations", "api_keys", "api_request_log", "idempotency_keys"):
        _org_policy(t)

    _enable("auth_events")
    op.execute(f"CREATE POLICY auth_events_read_own ON codify.auth_events FOR SELECT USING (user_id = {USR})")
    op.execute(
        f"CREATE POLICY auth_events_insert ON codify.auth_events FOR INSERT "
        f"WITH CHECK (user_id IS NULL OR user_id = {USR})"
    )
    # Email outbox: the app may enqueue but never read back (messages carry one-time links).
    _enable("email_outbox")
    op.execute("CREATE POLICY email_outbox_enqueue ON codify.email_outbox FOR INSERT WITH CHECK (true)")
    # Ops audit log: no policies at all, so only its definer functions can write it.
    _enable("ops_audit_log")

    # ---- Grants (DML only; no DELETE where history matters) ----
    op.execute("GRANT SELECT, INSERT, UPDATE ON codify.users TO codify_app")
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON codify.memberships TO codify_app")
    op.execute("GRANT SELECT, INSERT, UPDATE ON codify.auth_sessions, codify.refresh_tokens TO codify_app")
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON codify.mfa_recovery_codes TO codify_app")
    op.execute("GRANT SELECT, INSERT, UPDATE ON codify.password_resets, codify.invitations TO codify_app")
    op.execute("GRANT SELECT, INSERT, UPDATE ON codify.api_keys TO codify_app")
    op.execute("GRANT SELECT, INSERT ON codify.api_request_log, codify.auth_events TO codify_app")
    op.execute("GRANT SELECT, INSERT, UPDATE ON codify.idempotency_keys TO codify_app")
    op.execute("GRANT INSERT ON codify.email_outbox TO codify_app")

    # The definer role reads only what its functions need.
    op.execute(
        "GRANT SELECT ON codify.users, codify.refresh_tokens, codify.auth_sessions, codify.password_resets,"
        " codify.invitations, codify.api_keys, codify.organizations, codify.memberships TO codify_definer"
    )
    op.execute("GRANT SELECT, UPDATE ON codify.email_outbox TO codify_definer")
    op.execute("GRANT INSERT ON codify.ops_audit_log TO codify_definer")

    # ---- Credential resolution functions ----
    _definer(
        "auth_find_user(text)",
        """
        CREATE FUNCTION codify.auth_find_user(p_email_norm text)
        RETURNS TABLE (id uuid, password_hash text, mfa_enabled boolean, disabled boolean)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          SELECT u.id, u.password_hash, u.mfa_enabled_at IS NOT NULL, u.disabled_at IS NOT NULL
          FROM codify.users u WHERE u.email_norm = p_email_norm
        $$
        """,
    )
    _definer(
        "auth_resolve_refresh(text)",
        """
        CREATE FUNCTION codify.auth_resolve_refresh(p_hash text)
        RETURNS TABLE (token_id uuid, session_id uuid, user_id uuid, used_at timestamptz,
                       expires_at timestamptz, session_live boolean)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          SELECT t.id, t.session_id, t.user_id, t.used_at, t.expires_at,
                 (s.revoked_at IS NULL AND s.expires_at > now())
          FROM codify.refresh_tokens t JOIN codify.auth_sessions s ON s.id = t.session_id
          WHERE t.token_hash = p_hash
        $$
        """,
    )
    _definer(
        "auth_resolve_reset(text)",
        """
        CREATE FUNCTION codify.auth_resolve_reset(p_hash text)
        RETURNS TABLE (reset_id uuid, user_id uuid)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          SELECT r.id, r.user_id FROM codify.password_resets r
          WHERE r.token_hash = p_hash AND r.used_at IS NULL AND r.expires_at > now()
        $$
        """,
    )
    _definer(
        "auth_resolve_invitation(text)",
        """
        CREATE FUNCTION codify.auth_resolve_invitation(p_hash text)
        RETURNS TABLE (invitation_id uuid, org_id uuid)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          SELECT i.id, i.org_id FROM codify.invitations i
          WHERE i.token_hash = p_hash AND i.accepted_at IS NULL AND i.revoked_at IS NULL
            AND i.expires_at > now()
        $$
        """,
    )
    _definer(
        "auth_resolve_api_key(text)",
        """
        CREATE FUNCTION codify.auth_resolve_api_key(p_hash text)
        RETURNS TABLE (key_id uuid, org_id uuid, created_by uuid)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          SELECT k.id, k.org_id, k.created_by FROM codify.api_keys k
          WHERE k.key_hash = p_hash AND k.revoked_at IS NULL AND k.expires_at > now()
        $$
        """,
    )

    # ---- Email delivery (worker) ----
    _definer(
        "email_claim(integer)",
        """
        CREATE FUNCTION codify.email_claim(n integer)
        RETURNS TABLE (id uuid, to_address text, template text, params jsonb, attempts integer)
        LANGUAGE sql SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          UPDATE codify.email_outbox o SET status = 'sending', claimed_at = now(), attempts = o.attempts + 1
          WHERE o.id IN (
            SELECT e.id FROM codify.email_outbox e
            WHERE (e.status = 'pending' AND e.available_at <= now())
               OR (e.status = 'sending' AND e.claimed_at < now() - interval '5 minutes')
            ORDER BY e.available_at LIMIT LEAST(GREATEST(n, 1), 100)
            FOR UPDATE SKIP LOCKED)
          RETURNING o.id, o.to_address, o.template, o.params, o.attempts
        $$
        """,
    )
    _definer(
        "email_finish(uuid, boolean, text)",
        """
        CREATE FUNCTION codify.email_finish(p_id uuid, p_ok boolean, p_error text)
        RETURNS void
        LANGUAGE sql SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          UPDATE codify.email_outbox SET
            status = CASE WHEN p_ok THEN 'sent' WHEN attempts >= 6 THEN 'dead' ELSE 'pending' END,
            sent_at = CASE WHEN p_ok THEN now() END,
            -- One-time links are scrubbed once delivered or abandoned.
            params = CASE WHEN p_ok OR attempts >= 6 THEN '{}'::jsonb ELSE params END,
            available_at = now() + make_interval(secs => LEAST(power(2, attempts)::int * 5, 900)),
            last_error = CASE WHEN p_ok THEN NULL ELSE left(p_error, 300) END
          WHERE id = p_id AND status = 'sending'
        $$
        """,
    )

    # ---- Vault rotation: which users still have a TOTP secret under an old key ----
    _definer(
        "vault_stale_totp(text, integer)",
        """
        CREATE FUNCTION codify.vault_stale_totp(p_active_kid text, n integer)
        RETURNS TABLE (user_id uuid)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = codify, pg_temp AS $$
          SELECT u.id FROM codify.users u
          WHERE (u.mfa_totp_secret IS NOT NULL AND split_part(u.mfa_totp_secret, '.', 2) <> p_active_kid)
             OR (u.mfa_pending_secret IS NOT NULL
                 AND split_part(u.mfa_pending_secret, '.', 2) <> p_active_kid)
          LIMIT LEAST(GREATEST(n, 1), 1000)
        $$
        """,
    )

    # ---- Operator tooling: audited, read-only, aggregate cross-tenant view ----
    _definer(
        "ops_org_overview(text)",
        """
        CREATE FUNCTION codify.ops_org_overview(p_reason text)
        RETURNS TABLE (org_id uuid, name text, members bigint, created_at timestamptz)
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = codify, pg_temp AS $$
        BEGIN
          IF p_reason IS NULL OR length(trim(p_reason)) < 10 THEN
            RAISE EXCEPTION 'a reason of at least 10 characters is required';
          END IF;
          INSERT INTO codify.ops_audit_log (db_user, function_name, reason)
            VALUES (session_user, 'ops_org_overview', p_reason);
          RETURN QUERY SELECT o.id, o.name, (SELECT count(*) FROM codify.memberships m WHERE m.org_id = o.id),
                              o.created_at
                       FROM codify.organizations o ORDER BY o.created_at;
        END $$
        """,
        grant_to="codify_ops",
    )


def downgrade() -> None:
    for fn in DEFINER_FUNCTIONS:
        op.execute(f"DROP FUNCTION IF EXISTS codify.{fn}")
    op.execute("DROP POLICY IF EXISTS organizations_member ON codify.organizations")
    op.execute("REVOKE ALL ON codify.organizations, codify.email_outbox FROM codify_definer")
    for t in TABLES:
        op.execute(f"DROP TABLE IF EXISTS codify.{t} CASCADE")
