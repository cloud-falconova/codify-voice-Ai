#!/usr/bin/env bash
# Creates the Codify database roles, database and schema. Runs as the cluster superuser
# (docker-entrypoint-initdb.d in dev/CI; a privileged DBA step in production). Passwords come from
# the environment only.
#
# Re-runnable: every object is created only if missing, and grants are idempotent, so the script
# also upgrades an existing cluster (for example, to add codify_worker before migration 0004).
# Existing role passwords are not changed.
set -euo pipefail
: "${CODIFY_OWNER_PASSWORD:?}" "${CODIFY_APP_PASSWORD:?}" "${CODIFY_OPS_PASSWORD:?}" "${CODIFY_WORKER_PASSWORD:?}"
db="${CODIFY_DB_NAME:-codify}"
psql_su() { psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" "$@"; }

psql_su --dbname postgres \
  -v owner_pw="$CODIFY_OWNER_PASSWORD" -v app_pw="$CODIFY_APP_PASSWORD" -v ops_pw="$CODIFY_OPS_PASSWORD" \
  -v worker_pw="$CODIFY_WORKER_PASSWORD" -v db="$db" <<'SQL'
-- Schema owner: used only by Alembic. NOSUPERUSER, NOBYPASSRLS.
SELECT format('CREATE ROLE codify_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L', :'owner_pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'codify_owner') \gexec
-- Runtime role for the API: not an owner, cannot bypass RLS.
SELECT format('CREATE ROLE codify_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L', :'app_pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'codify_app') \gexec
-- Background workers: everything the runtime role can do (inherited), plus the delivery and
-- maintenance functions (email outbox, vault re-wrap, signup purge) that the API must never call.
SELECT format('CREATE ROLE codify_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT PASSWORD %L', :'worker_pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'codify_worker') \gexec
GRANT codify_app TO codify_worker;
-- Operator tooling: no direct table access; only audited SECURITY DEFINER functions.
SELECT format('CREATE ROLE codify_ops LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L', :'ops_pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'codify_ops') \gexec
-- Owner of narrowly scoped cross-tenant functions. NOLOGIN; BYPASSRLS so the functions can see
-- all tenants' rows they are written for. No one can log in as it.
SELECT 'CREATE ROLE codify_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'codify_definer') \gexec
SELECT format('CREATE DATABASE %I OWNER codify_owner', :'db')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db') \gexec
SQL

psql_su --dbname "$db" -v db="$db" <<'SQL'
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database()) \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO codify_app, codify_ops, codify_worker', :'db') \gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS codify AUTHORIZATION codify_owner;
GRANT USAGE ON SCHEMA codify TO codify_app, codify_ops, codify_worker, codify_definer;
-- Migrations assign ownership of the cross-tenant functions to codify_definer.
GRANT CREATE ON SCHEMA codify TO codify_definer;
GRANT codify_definer TO codify_owner;
ALTER ROLE codify_app SET search_path = codify;
ALTER ROLE codify_ops SET search_path = codify;
ALTER ROLE codify_worker SET search_path = codify;
SQL
