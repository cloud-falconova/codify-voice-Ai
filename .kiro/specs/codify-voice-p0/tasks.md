# Tasks — Codify Voice P0

Status legend: [x] done and verified by tests · [~] partial · [ ] not started (gated)

## Checkpoint 1 — repo, plan, auth, onboarding

- [x] Inspect repo (empty except the spec), choose offline-capable stack, record deviation (design.md)
- [x] Schema + migrations + migration runner
- [x] Signup / login / logout / reset / invite / onboarding with idempotent workspace creation
- [x] Security pipeline: CSP, CSRF, rate limits, hashed sessions, no-store caching

## Checkpoint 2 — builder, versioning, rehearsal

- [x] Agent wizard, 7-tab builder, autosave with optimistic concurrency
- [x] Publish validation (blockers vs warnings with field + fix)
- [x] Preview-token publish/rollback, immutable versions, deployments, restore-to-draft, diff
- [x] Knowledge facts/rules approval, document upload → worker indexing → FTS retrieval
- [x] Deterministic runtime, policy-checked tools, fake calendar scenarios, rehearsal traces, evaluation suite

## Checkpoint 3 — calling, results, billing, settings

- [x] Simulated numbers, routes, signed telephony webhook, inbound simulator (normal/replay/late)
- [x] Lead sources, signed source webhook, consent/DNC/hours/cap/budget eligibility, call queue, worker dispatch, retries, stale-lease reconciliation
- [x] Conversations list + drawer, leads + review, performance metrics with denominators
- [x] Ledger, reservations, rate card, adjustments, gated top-up
- [x] Settings: org, hours, retention, limits, members/roles/invites, DNC, deletion requests (preview/confirm), connections test/disconnect/rotate, audit log
- [x] Support page with diagnostics and dead-letter requeue; gated campaigns/contacts/developers

## Checkpoint 4 — quality

- [x] Unit (23), integration (40), browser E2E walkthrough (1, desktop + mobile, a11y heuristics, console errors)
- [x] Lint (tsc strict + project rules + prettier), CI workflow
- [x] Seed script (synthetic), docs, screenshots
- [~] Coverage: 74.6% lines for unit+integration; UI page modules are covered mainly by E2E (not measured)
- [ ] Visual regression baselines (screenshots captured, no pixel diffing)
- [ ] Postgres + RLS deployment target

## Checkpoint 5+ — gated (needs credentials/approval)

- [ ] P1 telephony provider (e.g. Exotel) after official-doc review, KYC, approved test number, launch approval
- [ ] P1 ASR/TTS/LLM providers; real latency measurement
- [ ] P1 real calendar booking, WhatsApp (approved templates + opt-in)
- [x] P2 contacts & lists: CSV/paste/single import with preview, dedupe, normalization, consent and DNC flags (platform.test, E2E)
- [x] P2 campaigns: server preview, cost bound, prerequisites, signed launch gate + consent attestation, windows/days/holidays, capacity, retries, pause/resume/cancel, instant-first priority (platform.test, E2E)
- [x] P2 developer platform: scoped hashed expiring API keys, request log, unified signed webhook engine with backoff/DLQ/redelivery, MCP endpoint with preview/confirm (developer.test, platform.test, E2E)
- [x] Audit-driven improvements: teach-from-text review, business brief drafting, caller memory (opt-in), bulk DNC, credentials vault, custom HTTP actions with SSRF guard, GST profile, statement CSV, spend by agent, leads pipeline/cards, conversation filters, performance funnel
- [x] Browser speech in rehearsal (Web Speech API), barge-in interrupt
- [x] Security suite (XSS, open redirect, injection, headers, rate limit, secret leakage, body limits)
- [ ] Payments/invoices (needs payment gateway + GST review)
- [ ] Production LLM/ASR/TTS and telephony adapters (need credentials and reachable official docs)
