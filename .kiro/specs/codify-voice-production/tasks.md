# Tasks — phased migration plan

Status: **proposed, awaiting review**. Each phase ships as its own pull request into `main`, stays runnable, and has exit criteria that are checked **in CI on the exact commit** (see design.md §8). The legacy Node app keeps working until the phase that replaces each part passes parity tests.

Legend: **Exit** = what must be green before merge. **Parity** = which existing legacy tests the phase must reproduce.

## Phase 0 — Plan and review (this PR)

- [x] Read master spec, audit and current repository
- [x] Target architecture, ADRs, threat model, phased plan
- [x] Review findings addressed: test count (84), fail-closed RLS, durable outbox, CI supply chain, SQLite migration decision, operational security acceptance
- [x] CI-only build loop approved as a temporary fallback

## Phase 1 — Foundation and tooling

- Move the Node app to `legacy/` unchanged; its CI keeps running.
- Scaffold `packages/core`, `services/api`, `services/worker`, `services/media`, `apps/web`, `migrations/`, `deploy/`.
- Python: uv workspace, Ruff (lint + format), mypy `--strict`, pytest, import-linter contracts. Web: pnpm, Next.js 15, TS strict, ESLint, Prettier, Playwright, axe-core.
- `deps` workflow that generates and commits `uv.lock` and `pnpm-lock.yaml`.
- Docker: multi-stage images per service (non-root, pinned base digests); `docker compose` with Postgres 16, Redis 7, MinIO, LiveKit dev server, Mailpit.
- CI: lint, type check, unit, Alembic up/down on a real Postgres, container build, gitleaks (secret scan), pip-audit + `pnpm audit` + Trivy image scan, CodeQL. Actions pinned to SHAs, `permissions: {}` by default, no write tokens, lockfiles printed for review instead of pushed.
- Outbox test harness: Postgres + Redis + a real Celery worker in CI, with broker-loss, worker-kill and duplicate-delivery tests on a no-op task.
- Backup/restore harness: dump → restore into a fresh database → row-count check.
- Branch protection on `main`: PRs required, required status checks, admins included, no force pushes or deletions.
- Health/readiness endpoints in every service; OpenTelemetry + JSON logging wiring.
- **Exit:** `docker compose up` starts every service healthy in CI; all scanners pass; the Alembic baseline (roles + tables, no tenant data) applies and rolls back; outbox and backup harness tests pass.
- **Status (PR #3):** exit criteria met in CI. Deviations from the list above:
  - Next.js 16 (not 15) and Postgres 17 (not 16); MinIO dropped because its image could not be pulled. Object storage returns in Phase 3.
  - No `deps` workflow that commits: per ADR 0008 the `lockfiles` job prints lockfiles and the reviewed files are committed by hand.
  - JSON logging is wired; OpenTelemetry tracing is deferred to Phase 2.
  - Branch protection is ruleset `protect-main`; the new checks must be added to it by the maintainer.

## Phase 2 — Identity, tenancy and security core

- Alembic baseline ported from `migrations/001–003` (+ MFA, refresh tokens, email outbox).
- RLS policies on every tenant table; non-owner app role; tenant-session middleware for API, worker and media.
- Auth: signup without enumeration, Argon2id, login with rate limits, TOTP MFA + recovery codes, refresh rotation with reuse detection, session revoke-all, password reset via email outbox (Mailpit in dev), invitations, workspace switch with membership check.
- RBAC permission table; API keys (hashed, scoped, expiring) and request log; idempotency-key middleware; error envelope with request ids; SSRF-safe egress client; secret vault port (local AES-GCM in dev, KMS/Vault adapter interface).
- Web: login, signup, recovery, MFA enrolment/challenge, onboarding, app shell (rail, top bar, command search) with the ivory/charcoal/orange token system ported from `src/theme/tokens.ts`.
- **Parity:** legacy `http.test.ts` auth/isolation/CSRF/logout/reset cases; `security.test.ts`.
- **Exit:** cross-tenant matrix test (every route × foreign id → 404) passes; the six RLS/pool/worker/ops tests in design §4 pass under `codify_app`; MFA replay, account recovery and secret-rotation tests in design §12 pass.

## Phase 3 — Agents, knowledge and rehearsal

- Agent drafts with optimistic concurrency, publish validation, signed preview tokens, immutable versions, deployments, rollback, restore, archive, clone.
- Knowledge: facts/rules approval, teach-from-text, document upload to object storage → malware-scan port → Celery ingest → Postgres full-text search (pgvector deferred).
- Runtime: deterministic test model ported; tool policy gate and receipts; evaluation suite.
- Web: agents list, wizard, 7-tab builder with autosave, readiness inspector, history/diff, rehearsal with traces and browser speech.
- **Parity:** `agents.test.ts`, `runtime.test.ts`, unit domain tests, E2E walkthrough steps 1–7.

## Phase 4 — Calling: inbound, instant, campaigns, contacts (simulated media)

- Telephony/media ports; `FakeTelephony` and `FakeSpeech` adapters; LiveKit adapter skeleton behind `ProviderState`.
- Signed provider webhooks with receipt-first dedupe; forward-only session state; Postgres channel leases; reservations and exactly-once charging.
- Celery dispatch with eligibility re-check, retries, stale-lease reconciliation; campaign windows/holidays/capacity; instant-first queue separation.
- Contacts import preview/commit; consent records; DNC.
- Web: inbound, instant, campaigns, contacts.
- **Parity:** `calls.test.ts`, `instant.test.ts`, campaign/contacts parts of `platform.test.ts`; plus race tests (concurrent reservations, duplicate webhook deliveries under parallel workers).

## Phase 5 — Results, billing, developers, settings

- Conversations (drawer state in URL), leads views, metrics with denominators, exports with signed short-lived links.
- Ledger, rate versions, adjustments, statements, GST profile; payment provider port (disabled).
- Unified webhook engine on the outbox; MCP endpoint (streamable HTTP per current spec revision, to be validated); developer pages.
- Settings: org, preferences, members/roles, DNC, deletion requests, connections, credentials, HTTP actions, audit log, caller memory.
- **Parity:** `billing.test.ts`, `developer.test.ts`, remaining `platform.test.ts`, E2E platform walkthrough.

## Phase 6 — Media layer and hardening

- LiveKit Agents worker running end to end in CI against the LiveKit dev server with fake ASR/TTS (text frames) — interruption, silence, max duration, tool calls via API.
- Load tests (k6): API read/write mix, webhook ingestion bursts, campaign dispatch at configured concurrency; SLOs recorded, not invented.
- Accessibility: axe-core on every route, keyboard-only E2E, mobile viewports.
- Backup/restore drill in CI (pg_dump → restore → checksum ledger totals).
- Delete `legacy/` once every parity item is green.
- **Exit:** full test pyramid green; threat-model mitigations each linked to a passing test.

## Phase 7 — Live providers (gated, requires your credentials and approvals)

- Telephony carrier via LiveKit SIP; ASR/TTS provider (e.g. ElevenLabs or equivalent) and LLM provider; Google Calendar; WhatsApp BSP; payment gateway.
- Each adapter moves `unconfigured → configured_unverified → verified` only after a real test request with evidence recorded. No live call without an approved test number and launch sign-off.
- Pilot: measured latency, Telugu/English quality review by native speakers, cost reconciliation against provider statements.

## Data cut-over

- Clean synthetic-only cut-over (design §11). The importer is only built if a non-synthetic legacy database is found.

## Cross-cutting acceptance (all phases)

- No secrets in git (gitleaks), no `BYPASSRLS` app role, no raw SQL outside migrations, no `any`/untyped Python in core.
- Every new route appears in the screen → API → table → test matrix (`docs/TRACEABILITY.md`).
- Reported results are copied from the CI run for the merge commit.
