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

### Phase 2 additions from requirements v1.1 (U1–U11 applied to the screens that exist)

- Skills imported at pinned, reviewed revisions into `.kiro/skills/` (U1.2).
- Design system v2: typed tokens (type scale, spacing, radii, elevation, motion), restrained
  neumorphic controls, reduced motion, footer (U2, U4, U10).
- App shell: collapsible sidebar with brand mark, tooltips and active indicator, persisted per user
  and workspace; mobile drawer; breadcrumbs; document titles; `loading`/`error`/`not-found`/
  `global-error` boundaries (U3).
- Dashboard command center framework: widget catalog API with value semantics, versioned per-user
  per-workspace layout API with optimistic concurrency, Widgets control (add, edit, reorder, resize,
  hide, reset, save, cancel) with keyboard alternatives. Only widgets backed by data that exists in
  this phase are enabled; the rest are listed with the phase that will supply their data (U5).
- `docs/ui/acceptance-matrix.md` and `docs/ui/visual-qa-checklist.md` (U1.1, U11).
- Playwright on Chromium, Firefox and WebKit at phone, tablet and desktop sizes (U11).

- **Status (PR #4):** implemented and green in CI. Deviations: identity tables use SQLAlchemy Core
  `text()` with bound parameters (the Phase 1 convention) rather than ORM models; the Alembic
  baseline port of the legacy domain tables moves to the phases that use them; OpenTelemetry tracing
  moves to Phase 6 (JSON logs are in place); the dashboard catalog lists 29 later-phase widgets as
  "arrives with …" with no data; the unsaved-layout guard covers links, forms and single Back
  presses (multi-entry Back jumps are a documented browser limitation).

## Phase 3 — Agents, knowledge and rehearsal

- Agent drafts with optimistic concurrency, publish validation, signed preview tokens, immutable versions, deployments, rollback, restore, archive, clone.
- Knowledge: facts/rules approval, teach-from-text, document upload to object storage → malware-scan port → Celery ingest → Postgres full-text search (pgvector deferred).
- Runtime: deterministic test model ported; tool policy gate and receipts; evaluation suite.
- Web: agents list, wizard, 7-tab builder with autosave, readiness inspector, history/diff, rehearsal with traces and browser speech.
- **Parity:** `agents.test.ts`, `runtime.test.ts`, unit domain tests, E2E walkthrough steps 1–7.
- **Status (PR #5, stacked on #4):** implemented; CI results are recorded in the PR. Deviations:
  - Object storage is a port. The adapter used in development, CI and small deployments keeps files
    in Postgres (`object_blobs`, RLS, 200 KB cap) because no object store image or credentials are
    available; an S3-compatible adapter implements the same port when storage is provisioned.
  - The malware scanner is a port with a development-only EICAR check; production refuses uploads
    until a production-grade scanner is configured.
  - Agent lifecycle is `draft → active ⇄ paused → archived`; the legacy `validated`/`published`
    states were display-only and are derived from validation and deployments instead.
  - Autosaved draft edits are not written to the audit trail (`draft_updated_by` records the
    editor); publish, rollback, restore, pause, archive, clone, teach and document changes are.
  - Rehearsal usage is an illustrative test rate shown on screen; no ledger exists until Phase 5.
  - Agent events for webhooks (`agent.published`) are emitted once the webhook engine exists
    (Phase 5); no outbox kind is written without a handler.
  - Browser speech in rehearsals uses the browser's speech APIs; live voices arrive in Phase 6.
  - Pre-merge corrections: readback consent (a pause, hedge or changed time after "Shall I book it?" never
    books; a changed slot is read back first); the simulated calendar is labelled as a simulator; network
    failures in the builder, history, teach and rehearsal screens show a message instead of hanging; new tests
    for the real-worker indexing path, the production upload refusal, browser Back in the builder, the
    fallback-language and disclosure blockers, the wrong-password sign-in and the footer on the Agent Panel.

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

## Phase 5b — Public marketing website (requirements v1.1 M1–M3)

- `app/(marketing)`: homepage sections, use cases, capabilities, honest integration status, trust and
  privacy, FAQ, demo/contact form (rate limited, stored via the email outbox), SEO and social
  metadata, footer. No testimonials, logos, statistics or prices that are not verified.

## Phase 8 — Falconova platform admin foundation (A1–A3, A9)

- Separate platform identity: `platform_users`, platform sessions and tokens with their own audience,
  mandatory MFA, `/platform/login`; granular platform RBAC; time-limited, audited, revocable grants.
- Audited support-access workflow (customer-visible, scoped, expiring) instead of impersonation.
- Admin shell and dashboard (same design system and widget framework) over real customer,
  workspace and usage data; customer search, segments and profile drill-down.
- Plans, entitlements and quotas enforced in the domain layer; subscription lifecycle with
  proration preview, renewals, dunning (notifications gated).

## Phase 9 — Finance and payment gateway control (A4–A5)

- Double-entry journal (immutable, balanced by constraint), chart of accounts, AR subledger created
  atomically per customer, wallet liability, holds and usage deductions, statements, trial balance,
  P&L, balance sheet, cash flow, aging, reconciliation; quotations, invoices, credit notes, GST fields
  and PDFs; reversing entries only.
- Provider-neutral gateway adapter in sandbox mode, signed webhooks with dedupe, payment success only
  on verified evidence. Live mode needs credentials, owner approval and qualified accounting review.

## Phase 10 — Notification center (A6)

- Templates, variables, languages, segments, consent and preferences, schedules and triggers,
  preview/test, opt-out, delivery states (pending, sent, delivered, failed, unknown). Email through
  the existing outbox; SMS/WhatsApp only with verified providers.

## Phase 11 — LLM provider layer, model routing and the Operations AI Agent (A7–A8, T14, T15)

- Provider connections with vaulted secrets and approved egress; OpenRouter Models API discovery;
  measured telemetry separate from provider-reported data; workload routing policies with fallbacks,
  circuit breakers, budgets and routing history.
- Single permission and approval engine (preview → bound, expiring, single-use approval → outbox →
  receipt) shared by customer and platform agents.
- Operations AI Agent: typed read-only tools first, streaming chat with evidence references, approval
  cards for writes, prompt-injection and tool-misuse test suite.

## Phase 12 — Universal integrations (I1–I4)

- Connector registry, OAuth 2.0 and scoped keys, schema discovery, field mapping with preview,
  incremental sync with conflict policy and quarantine, native CRM fallback, generated Python and
  TypeScript clients, workspace operations assistant (read-only by default).

## Voice engineering (V1–V4) inside Phases 6 and 7

- Phase 6 builds technologies 01–10 against simulated audio: VAD and turn-detection adapters,
  mandatory barge-in with per-turn cancellation and played-audio-only history, interjection policy,
  per-turn ids for STT partials and TTS chunks, conversation state machine, telemetry with
  p50/p95/p99 and simulation/lab/real separation.
- Phase 7 validates Exotel SIP + LiveKit Agents + Sarvam STT/TTS (and an ElevenLabs comparison) on
  approved numbers only, with native-speaker ratings and measured latency thresholds.

## Data cut-over

- Clean synthetic-only cut-over (design §11). The importer is only built if a non-synthetic legacy database is found.

## Cross-cutting acceptance (all phases)

- No secrets in git (gitleaks), no `BYPASSRLS` app role, no raw SQL outside migrations, no `any`/untyped Python in core.
- Every new route appears in the screen → API → table → test matrix (`docs/TRACEABILITY.md`).
- Reported results are copied from the CI run for the merge commit.
