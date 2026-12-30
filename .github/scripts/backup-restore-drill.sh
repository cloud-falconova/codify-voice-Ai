#!/usr/bin/env bash
# Dumps the running database, restores it into a fresh database, and checks that table row counts,
# RLS flags and policies match. Runs inside the compose stack (pg_dump matches the server version).
set -euo pipefail
dc="docker compose"
$dc exec -T postgres pg_dump -U postgres -d codify -Fc -f /tmp/codify.dump
$dc exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d postgres -c "DROP DATABASE IF EXISTS codify_restore" -c "CREATE DATABASE codify_restore OWNER codify_owner"
$dc exec -T postgres pg_restore -U postgres -d codify_restore --exit-on-error /tmp/codify.dump
q="SELECT c.relname || ':' || c.relrowsecurity || ':' || c.relforcerowsecurity || ':' || (SELECT count(*) FROM pg_policies p WHERE p.schemaname='codify' AND p.tablename=c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='codify' AND c.relkind='r' ORDER BY 1"
counts="SELECT string_agg(t || '=' || n, ',' ORDER BY t) FROM (SELECT 'organizations' t, count(*) n FROM codify.organizations UNION ALL SELECT 'audit_events', count(*) FROM codify.audit_events UNION ALL SELECT 'outbox_events', count(*) FROM codify.outbox_events UNION ALL SELECT 'side_effects', count(*) FROM codify.side_effects) x"
for check in "$q" "$counts"; do
  a=$($dc exec -T postgres psql -At -U postgres -d codify -c "$check")
  b=$($dc exec -T postgres psql -At -U postgres -d codify_restore -c "$check")
  if [ "$a" != "$b" ]; then echo "restore mismatch:"; diff <(echo "$a") <(echo "$b") || true; exit 1; fi
  echo "match: $(echo "$a" | tr '\n' ' ' | cut -c1-300)"
done
echo "backup/restore drill passed"
