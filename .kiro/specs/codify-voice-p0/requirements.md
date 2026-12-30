# Requirements — Codify Voice P0 (simulation build)

Source: `Codify_Voice_Kiro_Final_Prompt.txt` (repository root). Scope for this iteration is **P0**: a usable, tested application where every call, number, connector and rupee is simulated and labelled as such. P1–P3 items are feature-gated with explicit reasons.

Each requirement has independently verifiable acceptance criteria (AC) and the test that verifies it.

## R1 Accounts, workspaces and sessions

- AC1.1 Sign-up does not reveal whether an email exists (same redirect for new and existing). — `http.test.ts › signup does not enumerate`
- AC1.2 Login failures show one generic message; passwords and emails never appear in logs. — same test
- AC1.3 Onboarding creates exactly one workspace per submission key (duplicate submit is idempotent), with owner role, settings, simulated connectors and an illustrative demo credit. — `orgs.createOrganization`, E2E walkthrough
- AC1.4 Sign-out revokes the server session, clears the cookie, sends `Clear-Site-Data: "cache"`; the old cookie no longer works on pages or API. — `http.test.ts › sign-out`
- AC1.5 Password reset tokens are single-use, expire in 30 min and revoke other sessions; the request form does not enumerate. — `http.test.ts › password reset`
- AC1.6 Workspace switching checks membership. — `http.test.ts › tenant isolation`
- AC1.7 Invitations are bound to an email, single-use and expire in 7 days. — `http.test.ts › viewer role`

## R2 Tenant isolation and RBAC

- AC2.1 User B gets the same 404 as for a nonexistent id when requesting any of user A's agents, drafts, versions, conversations, call jobs, leads or exports — via pages or API. — `http.test.ts › tenant isolation`
- AC2.2 Roles owner > admin > operator > viewer are enforced in services (not only UI). — `agents.test.ts › RBAC`, `billing.test.ts`, `http.test.ts › viewer role`
- AC2.3 Composite `(org_id, id)` foreign keys prevent cross-org links at the database level. — schema `migrations/001_init.sql`
- AC2.4 CSRF token and same-origin checks on every non-webhook write. — `http.test.ts › CSRF`

## R3 Agent builder, validation, versioning

- AC3.1 The wizard creates a draft clearly marked as draft; campaigns are disabled with a reason. — E2E, `agents.test.ts`
- AC3.2 Undefined `{{variables}}`, unresolved placeholders (`[address]`, `<time>`, TBD, XXX, `____`), missing locale fallback, invalid time zone, missing disclosure, disconnected **required** connector and unsafe action config are **blockers** with exact field path and fix. Warnings are listed separately and never imply readiness. — `domain.test.ts`, `agents.test.ts`, E2E (blocked publish screenshot)
- AC3.3 Fixing blockers allows publish. — `agents.test.ts › wizard creates a draft…`
- AC3.4 Draft saves use optimistic concurrency (revision / `If-Match`); conflicts return 409. — `agents.test.ts`, `http.test.ts › API contract`
- AC3.5 Publish/rollback require an expiring single-use signed preview token bound to tenant, actor, parameters and expected state; confirm=false creates nothing; altered, expired, replayed, stale and cross-actor tokens fail. — `agents.test.ts › preview tokens`
- AC3.6 Versions are immutable; rollback appends a deployment pointer with an audited reason; old calls keep their version; history survives mode changes; all versions retained (no 3-version cap). — `agents.test.ts › versions are immutable…`, `calls.test.ts › capacity…pinned`
- AC3.7 Only approved facts/rules are deployed; the history view shows deployed facts and rules per version and a diff with the draft. — `agents.test.ts`, E2E history screenshot
- AC3.8 Archive requires typing the name, keeps versions and history, disables routes/sources.

## R4 Knowledge

- AC4.1 Upload allowlist (.txt/.md/.csv), 200 KB cap, scanner hook before storage; production refuses uploads without a production-grade scanner. — `runtime.test.ts › knowledge upload`
- AC4.2 Indexing runs in the worker; status uploaded → indexing → ready/failed is visible. — same
- AC4.3 Retrieval is filtered by org and by pinned document revision. — same

## R5 Rehearsal and trustworthy runtime

- AC5.1 Rehearsals are isolated: no call sessions, outcomes or ledger debits; test usage is shown per session. — `runtime.test.ts › successful booking…`
- AC5.2 Booking executes only after explicit caller confirmation and only for slots returned by availability; success is spoken only with a receipt and is labelled simulated. — `runtime.test.ts`
- AC5.3 Calendar timeout → `unknown` after reconciliation; error → `failed`; neither is announced as confirmed. — `runtime.test.ts › unknown availability…`
- AC5.4 Disconnected WhatsApp is never promised. — `runtime.test.ts`, evaluation suite, E2E
- AC5.5 Tool side effects are idempotent (same key → same receipt, no second booking). — `runtime.test.ts › policy denies…`
- AC5.6 Telugu script, romanized Telugu and code-switching are detected; replies use enabled locales; Telugu cases carry an explicit "needs native-speaker review" rubric flag. — `domain.test.ts`, `runtime.test.ts › evaluation suite`
- AC5.7 Unknown facts produce "I don't have verified information…" and an escalation offer. — evaluation suite

## R6 Inbound (simulated)

- AC6.1 Events are HMAC-signed with a per-workspace encrypted secret, timestamp-checked, persisted before processing and deduplicated by provider event id. Unknown numbers and bad signatures get identical 401s. — `calls.test.ts › webhook rejects…`
- AC6.2 Normal, replayed and late/out-of-order deliveries all yield exactly one session, one charge, released lease and reservation. — `calls.test.ts › inbound simulator (…)`
- AC6.3 Disabled routing / unpublished / paused agent: status lists every reason and the simulator refuses instead of "answering". — `calls.test.ts › routing disabled…`
- AC6.4 Outside hours / capacity full / insufficient balance → fallback (missed session + callback task, no charge). — `calls.test.ts`
- AC6.5 No outbound connection occurs during inbound simulation. — `calls.test.ts` (dial counter)

## R7 Instant leads (simulated)

- AC7.1 One signed event → one job; identical replay returns the original receipt and never re-queues or redials. — `instant.test.ts`, `http.test.ts › source webhook`
- AC7.2 Missing/expired consent, DNC, invalid number, daily cap, insufficient balance and hard limit are rejected with a reason; outside hours schedules for the next opening. — `instant.test.ts`
- AC7.3 Suppression and consent are re-checked immediately before dialing. — `instant.test.ts › outside hours…`
- AC7.4 No-answer/busy retry with backoff up to `max_attempts`; cancel is idempotent; manual entry requires an idempotency key and consent attestation. — `instant.test.ts`
- AC7.5 A stale `dialing` lease is reconciled and flagged for operator review, never blindly redialed. — `instant.test.ts`

## R8 Billing

- AC8.1 Integer paise; per-second increments rounded up to the next paisa; rate version recorded per usage event. — `lib.test.ts`, `billing.test.ts`
- AC8.2 Reservations reduce available balance without being charges; finalize once per session; late duplicates are no-ops; unanswered calls not charged by policy. — `billing.test.ts`
- AC8.3 Hard daily limit and insufficient balance block new holds; adjustments are new entries, owner-only, cannot go negative; ledger is append-only. — `billing.test.ts`
- AC8.4 Top-up and invoices are gated with reasons; no GST is computed (unverified). — `http.test.ts › API contract`

## R9 Results and metrics

- AC9.1 Conversations list: filters/sort/cursor in URL; drawer (transcript, actions, outcome, events, usage, timeline) as URL state. — E2E, `http.test.ts`
- AC9.2 Metrics use documented denominators and show "—" when the denominator is 0; simulation and live are separated; rehearsals counted separately. — `calls.test.ts`
- AC9.3 Exports are role-gated, tenant-scoped, audited, expire in 10 min and require a token. — `http.test.ts`
- AC9.4 Lead outcome corrections need a reason and are audited.

## R10 UI system and accessibility

- AC10.1 Single typed token source with the three brand colors; every declared text/indicator pairing meets WCAG AA. — `theme.test.ts`
- AC10.2 Every route passes automated a11y heuristics (lang, landmark, single h1, labelled inputs, named controls, unique ids) and logs no console errors. — E2E
- AC10.3 Mobile: rail collapses into a toggle menu; no horizontal page overflow. — E2E
- AC10.4 Unfinished areas (campaigns, contacts, developers, top-up, live providers) explain what is missing and expose no fake controls.

## Not in P0 (gated)

Live telephony, real ASR/TTS/LLM, recordings, WhatsApp/CRM, campaigns, CSV contact import, API keys/MCP, outbound webhooks, payments, invoices, Postgres/RLS deployment.
