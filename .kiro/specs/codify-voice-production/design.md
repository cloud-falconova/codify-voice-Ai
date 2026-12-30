# Design — Codify Voice production architecture (v2)

Status: **proposed, awaiting review**. No production code changes accompany this document.

Inputs: `Codify_Voice_Kiro_Final_Prompt.txt` (master spec), `Outpero_Annotated_Audit.pdf` (read-only reference, jaykakarla-dev/codify--voice-), the current repository at `55babc0`, and the architecture clarification of 30 Dec: **Next.js/TypeScript, Python/FastAPI, PostgreSQL + SQLAlchemy/Alembic, Redis + Celery, LiveKit, Docker, CI/CD**.

## 1. Starting point

`main` today is a working single-process Node 24 app (≈19k lines of TypeScript, SQLite, server-rendered UI, 84 automated tests: 23 unit, 52 integration, 7 security, 2 browser E2E). It covers P0 and most of P2 in simulation. Its value for the migration is:

- **Behavioural reference.** The domain rules (publish validation, preview tokens, exactly-once charging, eligibility, tool policy, webhook delivery) are tested and are the acceptance oracle for the new services.
- **Schema reference.** `migrations/001–003` define 61 tables with tenant-aware composite keys; they map almost 1:1 to SQLAlchemy models.
- **Test reference.** The 84 tests become a parity checklist, ported to pytest / Playwright.

It is not kept as a runtime dependency. It is retired screen by screen (strangler pattern) once each replacement passes parity tests.

## 2. Target architecture

```mermaid
flowchart LR
  subgraph Edge
    B[Browser] -->|HTTPS| WEB
  end
  subgraph Web["apps/web — Next.js (App Router, TS strict)"]
    WEB[Server components + route handlers<br/>BFF: session cookie ⇄ API token]
  end
  subgraph API["services/api — FastAPI"]
    REST[REST /v1 + MCP /mcp]
    DOM[Domain modules]
    REPO[(SQLAlchemy repositories)]
  end
  subgraph Jobs["services/worker — Celery"]
    W1[dispatch: call jobs, campaigns]
    W2[delivery: webhooks, outbox]
    W3[ingest: knowledge, imports]
    BEAT[beat: sweepers, retention, reconciliation]
  end
  subgraph Media["services/media — LiveKit Agents worker (Python)"]
    AG[Voice agent session<br/>ASR → policy/LLM → TTS]
  end
  LK[(LiveKit server + SIP)]
  PG[(PostgreSQL 16<br/>RLS on tenant tables)]
  RD[(Redis 7<br/>broker, rate limits, leases)]
  S3[(Object storage<br/>private, signed URLs)]
  PROV[[Providers: telephony / ASR / TTS / LLM / calendar / messaging / payments]]

  WEB --> REST
  REST --> DOM --> REPO --> PG
  DOM -->|enqueue via outbox| RD
  RD --> Jobs
  Jobs --> DOM
  LK <--> AG
  AG -->|scoped call token| REST
  W1 -->|create room / SIP participant| LK
  LK <-->|SIP trunk| PROV
  AG --> PROV
  Jobs --> S3
  REST --> S3
```

### Repository layout (monorepo)

```
apps/web/                 Next.js 15, TypeScript strict, ESLint, Prettier, Playwright, axe-core
services/api/             FastAPI app (codify_api): routers, schemas, dependencies, error handlers
packages/core/            Python domain package (codify_core): pure domain logic, no I/O frameworks
  domain/                 agents, publish_validation, previews, knowledge, rehearsal, runtime, inbound,
                          instant, campaigns, contacts, consent, billing, metrics, exports, privacy,
                          developers (keys, webhooks, mcp), audit
  ports/                  Protocols: Telephony, Media, ASR, TTS, LLM, Calendar, Messaging, Payments,
                          ObjectStore, Scanner, Clock, IdGen, SecretVault, EgressHttp
  persistence/            SQLAlchemy 2.0 models, repositories, unit of work, tenant session
  providers/              adapters: fake_* (default), livekit, exotel_sip, elevenlabs, openai_compat, …
  config/                 pydantic-settings; one Settings object per process
services/worker/          Celery app (codify_worker): tasks are thin wrappers over core use cases
services/media/           LiveKit Agents worker (codify_media): session loop, interruption, tool calls via API
migrations/               Alembic (single linear history, one revision per change)
deploy/                   docker-compose.yml (dev), compose.ci.yml, Dockerfiles, k8s/ or fly/ (later)
legacy/                   current Node app, moved here in Phase 1, deleted at the end of Phase 6
docs/                     ADRs, threat model, runbooks, API reference (generated OpenAPI)
```

Dependency rule (enforced by import-linter in CI): `core.domain` → `core.ports` only; `persistence` and `providers` implement ports; `api`, `worker`, `media` compose them. The web app talks only to the API's public contract (generated TypeScript client from OpenAPI).

## 3. Key decisions (ADRs in `docs/adr/`)

| #    | Decision                                                                                                                           | Why                                                                                                            | Deviation from master prompt                                                                              |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 0001 | Monorepo, strangler migration from the Node app                                                                                    | Preserves working, tested behaviour; avoids a big-bang rewrite                                                 | None                                                                                                      |
| 0002 | FastAPI is the system of record; Next.js is a BFF/UI only                                                                          | Single place for tenant, RBAC, consent, billing rules (spec §13 "one typed domain service layer")              | Spec suggested Next.js route handlers as the API; replaced by FastAPI per clarification                   |
| 0003 | PostgreSQL with RLS **and** repository-level org filters                                                                           | Defence in depth: a missed `WHERE org_id` still cannot leak rows                                               | None                                                                                                      |
| 0004 | Celery on Redis for jobs, with a Postgres **transactional outbox** as the source of truth                                          | Celery/Redis is not durable on its own; outbox + idempotent tasks give at-least-once with logical exactly-once | Spec preferred a DB-backed queue; Celery adopted per clarification, outbox keeps the durability guarantee |
| 0005 | LiveKit (self-hosted or Cloud) for media; LiveKit Agents (Python) for the voice loop; telephony through LiveKit SIP                | Media must not run in short-lived handlers (spec §4); LiveKit gives rooms, SIP, interruption handling          | **Validation gate**: SIP interop with an approved Indian carrier (Exotel or other) is unverified; see §7  |
| 0006 | Session auth via Next.js server-side cookie → short-lived API access token (PASETO/JWT, 5 min) + rotating refresh                  | No tokens in browser JS; per-request org claim re-checked against membership                                   | None                                                                                                      |
| 0007 | Provider adapters expose an explicit `ProviderState` (`simulated`, `unconfigured`, `configured_unverified`, `verified`, `revoked`) | Spec: never claim a provider is connected without evidence                                                     | None                                                                                                      |
| 0008 | Locked dependencies: `uv.lock` (Python), `pnpm-lock.yaml` (web); lockfiles generated in CI                                         | The build environment has no registry access; see §8                                                           | Process deviation, documented                                                                             |

## 4. Tenancy and authorization (fail closed)

**Database roles.** Three roles, created by the bootstrap migration and never shared:

| Role           | Attributes                                                       | Used by                                                        | Can do                                                                                               |
| -------------- | ---------------------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `codify_owner` | owns schema, `NOLOGIN` in prod                                   | Alembic only (via `SET ROLE` from a deploy-time login)         | DDL, policies                                                                                        |
| `codify_app`   | `LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE`, not table owner    | API, workers, media-facing internal API                        | DML on tenant tables **only through RLS**                                                            |
| `codify_ops`   | `LOGIN NOBYPASSRLS`, separate credentials, MFA-gated access path | audited operator tooling (support, DLQ repair, reconciliation) | read-only cross-tenant views + specific `SECURITY DEFINER` functions; every call writes an audit row |

**Policies.** Every tenant table has `ENABLE ROW LEVEL SECURITY` **and** `FORCE ROW LEVEL SECURITY`, with one policy for `SELECT/UPDATE/DELETE` (`USING`) and `INSERT/UPDATE` (`WITH CHECK`) on `org_id = current_setting('app.org_id', true)::uuid`. The `true` (missing-ok) form returns `NULL` when unset, so an unset context matches **no rows** and every insert fails the check: the system fails closed. Global tables (users, rate versions, voice profiles) carry no tenant data and are listed explicitly in a CI-checked allow-list; a migration test fails if any table with an `org_id` column lacks both flags and a policy.

**Tenant context.** Set only from authenticated claims:

- API: the access token is verified, membership is re-read, then the request transaction runs `SELECT set_config('app.org_id', $org, true)` (transaction-local, equivalent to `SET LOCAL`), plus `app.user_id` and `app.role`. No code path sets it from request parameters.
- Workers: tasks carry `org_id` in the payload; the task wrapper opens a transaction and sets the same transaction-local settings before invoking the use case. Tasks without `org_id` may only touch global tables and are allow-listed by name.
- Media: the media worker never connects to Postgres; it calls the internal API with a session-scoped token whose claims define the tenant.
- Pooling: SQLAlchemy uses transaction-scoped settings only (never session `SET`), and a pool `reset` hook runs `RESET ALL` on checkin as a second guard. PgBouncer, if used, runs in transaction mode, which is compatible with transaction-local settings.

**Required tests (Phase 2 exit):**

1. As `codify_app`, a `SELECT` with no tenant context returns 0 rows on every tenant table; an `INSERT` raises.
2. With context A, rows of tenant B are invisible to `SELECT`, `UPDATE … WHERE id = B.id` affects 0 rows, `INSERT` with `org_id = B` raises.
3. The table owner path is not used at runtime: a test asserts the runtime connection's `current_user` is `codify_app`, `rolbypassrls = false`, and owns no tables.
4. Pool reuse: 200 interleaved requests for tenants A and B on a pool of 2 connections never observe the other tenant's rows; a transaction that raises mid-way leaves no context on the returned connection.
5. Workers: a task executed with tenant A's payload cannot read tenant B; a task with no `org_id` is rejected unless allow-listed.
6. Ops role: cross-tenant reads only through the audited functions; each call leaves an audit row.

RBAC: permission → minimum role table (owner > admin > operator > viewer), checked in the domain layer, not only in routers. API keys carry scopes that map to the lowest sufficient role, capped by the creator's current role (as today). Object storage keys are prefixed `org/{org_id}/…`; signed URLs are generated only after an authorization check and expire in ≤ 5 minutes; the storage credentials used by the API are restricted to the bucket, and a test asserts a key for tenant A cannot be signed in tenant B's context. Cross-tenant ids return the same 404 as missing ids.

## 5. Data model

Ported from `migrations/001–003` into SQLAlchemy 2.0 typed models and an Alembic baseline revision, then extended:

- `mfa_factors` (TOTP, recovery codes hashed), `session_tokens` (refresh rotation with reuse detection), `email_outbox`.
- `recording_assets` with retention class; `media_sessions` (LiveKit room ids, SIP participant ids).
- `provider_connections.state` per ADR-0007 plus `evidence` (last verified request id/time, never secrets).
- Append-only enforcement (ledger, agent versions, deployments, audit) via triggers, as today.
- Money stays integer paise; timestamps `timestamptz` in UTC; phone numbers E.164.

## 6. Background jobs (Celery) with a durable outbox

Redis accepting a message is **not** completion. The durable record of work, its attempts and its side-effect evidence lives in Postgres.

**Tables.**

- `outbox_events(id, org_id, kind, payload, status, attempts, available_at, published_at, completed_at, last_error)` with `status ∈ {pending, published, completed, failed, dead}`.
- `task_executions(outbox_id, attempt, worker_id, started_at, finished_at, result, error)` — one row per attempt.
- `side_effects(idempotency_key UNIQUE, org_id, provider, request_hash, state, provider_ref, evidence, created_at, reconciled_at)` with `state ∈ {intended, sent, confirmed, failed, unknown}`.

**Lifecycle.**

1. The business transaction writes domain rows and an `outbox_events` row (`pending`) atomically.
2. The relay (Celery beat, 1 s) selects due `pending` rows `FOR UPDATE SKIP LOCKED`, publishes with `task_id = outbox_id`, and marks them `published` with `published_at`. A publish failure leaves the row `pending`.
3. A **re-publisher** sweeps rows stuck in `published` longer than the queue's visibility window and re-publishes them. Lost broker messages are therefore recovered from Postgres.
4. The task loads the row, refuses work if it is already `completed`, records a `task_executions` attempt, runs the use case, and in the **same transaction as its domain effects** marks the row `completed`. The Celery ack happens after commit (`acks_late`), so a crash before commit causes redelivery, and the `completed` check makes redelivery a no-op.
5. External side effects (dial, booking, payment, outbound webhook) follow intent → send → confirm: the `side_effects` row is written as `intended` before the provider call, with a stable idempotency key sent to the provider. A timeout or crash leaves it `intended`/`sent`/`unknown`; the reconciler queries the provider (or fake) by idempotency key before any retry and records the outcome. A side effect in `unknown` is never auto-retried; it is surfaced for operator review (this is today's legacy behaviour for dialing, made general).
6. Exhausted retries move the row to `dead` with the last error; operators requeue through an audited action.

**Required tests (Phase 1 harness, Phase 4/5 use cases):** broker unavailable at publish time (row stays pending, later delivered); broker loses a published message (Redis flushed → re-publisher delivers); worker killed mid-task before commit (redelivery completes exactly once); worker killed after commit before ack (redelivery is a no-op); the same task delivered twice concurrently (one completes, one no-ops, verified by row counts); provider timeout with the side effect actually performed (reconciler confirms, no second call); provider timeout without the side effect (state `unknown`, no automatic retry). Queues stay split (`dispatch`, `delivery`, `ingest`, `maintenance`) with separate worker pools.

## 7. Real-time media (LiveKit)

Inbound: carrier → LiveKit SIP inbound trunk → dispatch rule creates a room → LiveKit Agents worker joins with an immutable agent-version snapshot and a scoped call token → ASR → turn policy → (LLM | deterministic test model) → tool calls **through the API** (same policy gate and receipts as today) → TTS. Outbound: Celery dispatch task asks LiveKit to create a SIP participant only after the eligibility re-check, with the call job id as idempotency key.

The media service never holds tenant-wide credentials and never queries the database directly; it writes turns/events through the authenticated internal API.

**Validation gate before any live call:** (1) LiveKit SIP ↔ chosen Indian carrier interop (codecs, DTMF, caller-ID rules) proven on an approved test number; (2) Telugu/English ASR and TTS quality and latency measured on recorded synthetic scripts; (3) provider terms and TRAI/DPDP review signed off. Until then the media service runs with `FakeTelephony` + `FakeSpeech` (deterministic text in/out) and the UI shows "Simulated".

## 8. Build and verification environment (blocker and mitigation)

The development sandbox used to produce this code has **no access to npm, PyPI or Docker**, and official vendor docs (LiveKit, Celery, ElevenLabs, OpenAI) return HTTP 403 from it. GitHub Actions runners do have internet access, and their logs are readable from the sandbox.

Approved loop (temporary fallback until an equipped environment is available): code is written here and **every phase is verified in CI** on the exact commit. Nothing is reported as passing unless that commit's run passed.

**Lockfiles without a write token.** CI never pushes to branches. The `lock` job resolves dependencies with a read-only token and, when a lockfile is missing or stale, prints it (gzip + base64, with its SHA-256) to the job log and fails. The author decodes it locally, reviews the diff (new packages, version jumps, sources), and commits it to the **PR branch only**. Every other job installs strictly from the committed lock (`uv sync --locked`, `pnpm install --frozen-lockfile --ignore-scripts` with an explicit allow-list for build scripts), so an unreviewed lock cannot be used.

**CI supply-chain controls.**

- Third-party actions pinned to full commit SHAs (tag kept as a comment); binaries such as gitleaks and Trivy downloaded by exact version and verified against published SHA-256 checksums.
- Workflow-level `permissions: {}`; each job requests the minimum (`contents: read`; `security-events: write` only for CodeQL upload).
- Only `pull_request` and `push` triggers; no `pull_request_target`, no secrets exposed to PR jobs, `persist-credentials: false` on checkout.
- Required checks on `main`: legacy tests, Python lint/type/test, web lint/type/test/build, migrations, compose health, secret scan, dependency audit, image scan, CodeQL.

Consequence: iteration is slower (minutes per round trip) and visual review of new screens relies on Playwright screenshots uploaded as CI artifacts.

## 9. Security architecture (summary; details in `docs/threat-model.md`)

Argon2id passwords; TOTP MFA with hashed recovery codes; refresh-token rotation with reuse detection and server-side revocation; CSRF via SameSite=Lax cookies + double-submit token on the BFF; strict CSP with nonces in Next.js; Pydantic validation at every boundary; SQLAlchemy bound parameters only (raw SQL banned by lint except in migrations); SSRF-guarded egress client (allow-list schemes, DNS-pinning, private-range blocking, no redirects); envelope encryption for secrets (KMS/Vault in prod, local key in dev); HMAC-signed, timestamped webhooks in and out with replay windows and dedupe; idempotency keys on consequential writes; signed single-use preview tokens for publish/rollback/launch/erase; rate limits in Redis; audit events for every privileged action; retention sweeps and deletion requests with documented backup lag.

## 10. Observability and operations

OpenTelemetry traces across web → API → worker → media (trace id propagated through Celery headers and LiveKit metadata); structured JSON logs with redaction; Prometheus metrics (request latency, queue age, task failures, webhook health, turn latency p50/p95, ledger reconciliation drift); `/healthz` (liveness) and `/readyz` (DB, Redis, migrations at head) per service; runbooks for backup/restore (pg_dump + WAL archiving, restore drill), incident response, charge reconciliation and key rotation.

## 11. Data migration from the legacy SQLite app

**Decision: clean, synthetic-only cut-over.** Every existing legacy deployment is a simulation build holding only synthetic data (demo credit, fake numbers, simulated calls); no customer has used it. The new system therefore starts from an empty Postgres database plus a synthetic seed, and no SQLite data is migrated.

Safeguards:

- The cut-over runbook requires the operator to confirm the legacy database contains no non-synthetic data (`legacy/scripts/audit-synthetic.ts` checks that every org was created by seed or test and every phone number is in the simulator range); if the check fails, the cut-over stops.
- If a deployment is ever found to hold real data, a one-way importer becomes a blocking task with these acceptance tests: per-org ledger totals and entry counts match before and after; audit events keep their original timestamps and actors and are marked `imported`; agent versions keep their hashes; secrets are re-encrypted under the new vault and the old key destroyed; a dry run on a copy precedes the real run; rollback is "keep the legacy app serving until reconciliation passes".

## 12. Operational security acceptance (validated in later phases)

| Area              | Test                                                                                                                                                                                            | Phase                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Backup/restore    | Nightly `pg_dump` + WAL archive; CI drill restores into a fresh cluster, re-applies RLS roles, checks ledger totals, row counts and that tenant isolation tests still pass on the restored copy | 1 (harness), 6 (full) |
| Tenant boundaries | Cross-tenant route matrix + RLS tests above                                                                                                                                                     | 2                     |
| Secrets rotation  | Rotating the vault key re-wraps data keys without downtime; old key rejected after the grace window; webhook/source/API-key rotation invalidates the old secret immediately                     | 2, 5                  |
| MFA replay        | A TOTP code is accepted once per time-step per user (last-used step stored); recovery codes are single use; failed attempts rate-limited and audited                                            | 2                     |
| Account recovery  | Reset tokens single-use, 30 min TTL, revoke all sessions and refresh families; MFA still required after reset unless a recovery code is used; no enumeration via timing or response             | 2                     |
