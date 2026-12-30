#!/usr/bin/env bash
# Creates the Codify database roles. Runs once as the cluster superuser (docker-entrypoint-initdb.d
# in dev/CI; a privileged DBA step in production). Passwords come from the environment only.
set -euo pipefail
: "${CODIFY_OWNER_PASSWORD:?}" "${CODIFY_APP_PASSWORD:?}" "${CODIFY_OPS_PASSWORD:?}" "${CODIFY_WORKER_PASSWORD:?}"
db="${CODIFY_DB_NAME:-codify}"
psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname postgres \
  -v owner_pw="$CODIFY_OWNER_PASSWORD" -v app_pw="$CODIFY_APP_PASSWORD" -v ops_pw="$CODIFY_OPS_PASSWORD" \
  -v worker_pw="$CODIFY_WORKER_PASSWORD" \
  -v db="$db" <<'SQL'
-- Schema owner: used only by Alembic. NOSUPERUSER, NOBYPASSRLS.
CREATE ROLE codify_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'owner_pw';
-- Runtime role for API and workers: not an owner, cannot bypass RLS.
CREATE ROLE codify_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'app_pw';
-- Background workers: everything the runtime role can do (inherited), plus the delivery functions
-- (email outbox, vault re-wrap) that the API must never call. NOBYPASSRLS like the app role.
CREATE ROLE codify_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT PASSWORD :'worker_pw';
GRANT codify_app TO codify_worker;
-- Operator tooling: no direct table access; only audited SECURITY DEFINER functions.
CREATE ROLE codify_ops LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'ops_pw';
-- Owner of narrowly scoped cross-tenant functions (outbox relay). NOLOGIN; BYPASSRLS so the
-- functions can see all tenants' outbox ids. No one can log in as it.
CREATE ROLE codify_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS;
SELECT format('CREATE DATABASE %I OWNER codify_owner', :'db') \gexec
SQL
psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname "$db" <<'SQL'
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database()) \gexec
SQL
psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname "$db" -v db="$db" <<'SQL'
SELECT format('GRANT CONNECT ON DATABASE %I TO codify_app, codify_ops, codify_worker', :'db') \gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA codify AUTHORIZATION codify_owner;
GRANT USAGE ON SCHEMA codify TO codify_app, codify_ops, codify_worker, codify_definer;
-- Migrations assign ownership of the cross-tenant relay functions to codify_definer.
GRANT CREATE ON SCHEMA codify TO codify_definer;
GRANT codify_definer TO codify_owner;
ALTER ROLE codify_app SET search_path = codify;
ALTER ROLE codify_ops SET search_path = codify;
ALTER ROLE codify_worker SET search_path = codify;
SQL
