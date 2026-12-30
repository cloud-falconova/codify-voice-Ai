# ADR 0003: PostgreSQL row-level security plus repository org filters

Status: proposed

**Decision.** Every tenant table gets an RLS policy on `org_id = current_setting('app.org_id')::uuid`. The application role lacks `BYPASSRLS`; migrations run as the owner role. Repositories still filter by `org_id` explicitly. Composite tenant foreign keys prevent cross-org links.

**Consequences.** A forgotten filter cannot leak data. Every connection must set the tenant context; pooled connections use `SET LOCAL` inside transactions. Cross-tenant admin tooling needs a separate, audited role.
