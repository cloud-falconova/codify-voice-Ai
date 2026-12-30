# Design — Codify Voice production architecture (v2)

Status: **proposed, awaiting review**. No production code changes accompany this document.

Inputs: `Codify_Voice_Kiro_Final_Prompt.txt` (master spec), `Outpero_Annotated_Audit.pdf` (read-only reference, jaykakarla-dev/codify--voice-), the current repository at `55babc0`, and the architecture clarification of 30 Dec: **Next.js/TypeScript, Python/FastAPI, PostgreSQL + SQLAlchemy/Alembic, Redis + Celery, LiveKit, Docker, CI/CD**.

## 1. Starting point

`main` today is a working single-process Node 24 app (≈19k lines of TypeScript, SQLite, server-rendered UI, 81 automated tests: 23 unit, 52 integration, 7 security, 2 browser E2E). It covers P0 and most of P2 in simulation. Its value for the migration is:

- **Behavioural reference.** The domain rules (publish validation, preview tokens, exactly-once charging, eligibility, tool policy, webhook delivery) are tested and are the acceptance oracle for the new services.
- **Schema reference.** `migrations/001–003` define 61 tables with tenant-aware composite keys; they map almost 1:1 to SQLAlchemy models.
- **Test reference.** The 81 tests become a parity checklist, ported to pytest / Playwright.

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

## 4. Tenancy and authorization

- Every tenant table has `org_id UUID NOT NULL`, composite `(org_id, id)` unique keys and composite foreign keys (as today).
- Postgres RLS: `CREATE POLICY tenant_isolation USING (org_id = current_setting('app.org_id')::uuid)`. The API opens each request transaction with `SET LOCAL app.org_id`, `app.user_id`, `app.role`. The application DB role has no `BYPASSRLS`; migrations run as a separate owner role.
- Workers and the media service never run without a tenant context: each task payload carries `org_id`, and the task opens a tenant session before touching data. A lint rule rejects repository calls outside a tenant session.
- RBAC: permission → minimum role table (owner > admin > operator > viewer), checked in the domain layer, not only in routers. API keys carry scopes that map to the lowest sufficient role, capped by the creator's current role (as today).
- Object storage keys are prefixed `org/{org_id}/…`; signed URLs are generated only after an authorization check and expire in ≤ 5 minutes.
- Cross-tenant ids return the same 404 as missing ids.

## 5. Data model

Ported from `migrations/001–003` into SQLAlchemy 2.0 typed models and an Alembic baseline revision, then extended:

- `mfa_factors` (TOTP, recovery codes hashed), `session_tokens` (refresh rotation with reuse detection), `email_outbox`.
- `recording_assets` with retention class; `media_sessions` (LiveKit room ids, SIP participant ids).
- `provider_connections.state` per ADR-0007 plus `evidence` (last verified request id/time, never secrets).
- Append-only enforcement (ledger, agent versions, deployments, audit) via triggers, as today.
- Money stays integer paise; timestamps `timestamptz` in UTC; phone numbers E.164.

## 6. Background jobs (Celery)

- Producers write an `outbox_events` row inside the business transaction. A relay task (beat, every 1 s) publishes to Celery with the outbox id as task id; tasks are idempotent on that id.
- Queues: `dispatch` (call jobs, campaigns), `delivery` (webhooks), `ingest` (knowledge, imports), `maintenance` (sweepers, retention, reconciliation). Separate worker pools so bulk campaigns cannot starve instant calls or webhooks.
- `acks_late`, `task_reject_on_worker_lost`, bounded retries with exponential backoff, dead-letter table with operator requeue (exists today, ported).
- Leases for channel capacity live in Postgres (authoritative); Redis is used only for rate limiting and ephemeral coordination.

## 7. Real-time media (LiveKit)

Inbound: carrier → LiveKit SIP inbound trunk → dispatch rule creates a room → LiveKit Agents worker joins with an immutable agent-version snapshot and a scoped call token → ASR → turn policy → (LLM | deterministic test model) → tool calls **through the API** (same policy gate and receipts as today) → TTS. Outbound: Celery dispatch task asks LiveKit to create a SIP participant only after the eligibility re-check, with the call job id as idempotency key.

The media service never holds tenant-wide credentials and never queries the database directly; it writes turns/events through the authenticated internal API.

**Validation gate before any live call:** (1) LiveKit SIP ↔ chosen Indian carrier interop (codecs, DTMF, caller-ID rules) proven on an approved test number; (2) Telugu/English ASR and TTS quality and latency measured on recorded synthetic scripts; (3) provider terms and TRAI/DPDP review signed off. Until then the media service runs with `FakeTelephony` + `FakeSpeech` (deterministic text in/out) and the UI shows "Simulated".

## 8. Build and verification environment (blocker and mitigation)

The development sandbox used to produce this code has **no access to npm, PyPI or Docker**, and official vendor docs (LiveKit, Celery, ElevenLabs, OpenAI) return HTTP 403 from it. GitHub Actions runners do have internet access, and their logs are readable from the sandbox.

Proposed loop: code is written here, then **every phase is verified in CI** (install, lockfile generation, lint, type check, tests, container builds, security scans). A `deps` workflow generates `uv.lock` / `pnpm-lock.yaml` and commits them back to the PR branch, so locks are reproducible and reviewed. Nothing is reported as passing unless the CI run for that exact commit passed.

Consequence: iteration is slower (minutes per round trip) and visual review of new screens relies on Playwright screenshots uploaded as CI artifacts.

## 9. Security architecture (summary; details in `docs/threat-model.md`)

Argon2id passwords; TOTP MFA with hashed recovery codes; refresh-token rotation with reuse detection and server-side revocation; CSRF via SameSite=Lax cookies + double-submit token on the BFF; strict CSP with nonces in Next.js; Pydantic validation at every boundary; SQLAlchemy bound parameters only (raw SQL banned by lint except in migrations); SSRF-guarded egress client (allow-list schemes, DNS-pinning, private-range blocking, no redirects); envelope encryption for secrets (KMS/Vault in prod, local key in dev); HMAC-signed, timestamped webhooks in and out with replay windows and dedupe; idempotency keys on consequential writes; signed single-use preview tokens for publish/rollback/launch/erase; rate limits in Redis; audit events for every privileged action; retention sweeps and deletion requests with documented backup lag.

## 10. Observability and operations

OpenTelemetry traces across web → API → worker → media (trace id propagated through Celery headers and LiveKit metadata); structured JSON logs with redaction; Prometheus metrics (request latency, queue age, task failures, webhook health, turn latency p50/p95, ledger reconciliation drift); `/healthz` (liveness) and `/readyz` (DB, Redis, migrations at head) per service; runbooks for backup/restore (pg_dump + WAL archiving, restore drill), incident response, charge reconciliation and key rotation.
