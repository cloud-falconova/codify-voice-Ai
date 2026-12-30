# ADR 0003: PostgreSQL row-level security that fails closed, plus repository org filters

Status: accepted

**Decision.** Every tenant table has `ENABLE` and `FORCE ROW LEVEL SECURITY` with `USING` and `WITH CHECK` policies on `org_id = current_setting('app.org_id', true)::uuid`. A missing tenant context therefore matches no rows and rejects inserts. Runtime services connect as `codify_app` (non-owner, `NOBYPASSRLS`); Alembic runs as `codify_owner`; audited operator tooling uses `codify_ops` through `SECURITY DEFINER` functions. Tenant context is set only from authenticated claims, transaction-locally, with a `RESET ALL` on pool checkin. Repositories still filter by `org_id`. Composite tenant foreign keys prevent cross-org links. Required tests are listed in design §4.

**Consequences.** A forgotten filter, an unset context or a reused pooled connection cannot leak data. Cross-tenant support tooling is explicit and audited.
