# Requirements v1.1 — consolidated product, UI/UX, SaaS administration and voice engineering

Source: "Codify Voice — Consolidated product, UI/UX, SaaS administration and voice engineering
requirements", v1.1, 30 Dec 2026, prepared for Jay Kakarla / Falconova (private PDF supplied
by the owner). This file restates it as numbered, testable requirements so every item can be traced
to code and tests in `docs/TRACEABILITY.md`.

**Precedence.** Sections 01–07 of v1.1 supersede the original master brief
(`Codify_Voice_Kiro_Final_Prompt.txt`, v1.1 §08) where they differ. `requirements.md` (N1–N4) and the
P0 acceptance criteria remain in force. Nothing here is a claim that a feature exists; status lives in
`tasks.md` and `docs/TRACEABILITY.md`.

**Owner decisions.** (a) Footer copy confirmed by the owner on 30 Dec 2026: exactly
"© Falconova. All rights reserved." and "Developed by Jay Kakarla" (the PDF's spelling
"Jagadeesh" is superseded). (b) Open: legal, tax, pricing, provider eligibility and production
availability require professional verification.

## S. Surfaces and global decisions (v1.1 §01)

- S1 Three surfaces in one Next.js codebase: public marketing site `(marketing)`, Falconova platform
  admin `(platform)`, customer workspace `(workspace)`.
- S2 Platform identities, sessions, tokens and permissions are separate from customer tenant
  identities. Start with one platform owner; support future staff and granular RBAC.
- S3 Theme: Soft Ivory #F3F0E8 dominant, Deep Charcoal #303B3B for text/navigation/selected panels,
  Burnt Orange #F4510B restrained to accents. Restrained neumorphism, ~30 configurable dashboard
  widgets in both customer and admin panels.
- S4 Live providers, telephony, recordings, payments and external notifications stay gated until
  verified credentials, consent, authorization, budget, regulatory review and a controlled pilot.
- S5 Every screen/control maps to domain/API, permission, data source, states, tests and
  acceptance. No fake metrics, unsupported integrations or placeholder completion.
- S6 Use the pinned, reviewed UI skills (U1.2); no unreviewed global software.

## E. Engineering and security (v1.1 §02)

Unchanged from `requirements.md` N1–N3 and the five PR #2 review findings, all of which are
implemented in Phases 0–2 (RLS fail-closed, durable outbox, CI supply chain, synthetic-only cut-over,
backup/MFA/recovery/rotation tests).

## U. Customer workspace UI/UX (v1.1 §03)

- U1.1 Route × component × interaction × state acceptance matrix covering every screen from signup to
  logout, kept in `docs/ui/acceptance-matrix.md` and updated as work lands.
- U1.2 Skills imported into `.kiro/skills/` at pinned, reviewed revisions: UI/UX Pro Max
  (nextlevelbuilder/ui-ux-pro-max-skill), Anthropic frontend-design (anthropics/skills), Vercel
  react-best-practices, web-design-guidelines and composition-patterns (vercel-labs/agent-skills).
  Bundled scripts are inspected before any execution; report which guidance was applied.
- U2.1 Token-driven design system: type scale with Telugu fallback and tabular figures, line heights,
  8px spacing grid, radii, elevation, button sizes, icons, state styles and motion timings, all in
  one typed source shared by CSS, components and charts.
- U2.2 Refined neumorphism for buttons, search and selected components: raised at rest, inset when
  pressed/selected, readable contrast, visible focus and disabled states.
- U2.3 Search with icon, placeholder, real results, keyboard shortcut, loading/no-results/error states.
- U2.4 Responsive at 360, 390, 768, 1024, 1280, 1440px, zoom and landscape; equal keyboard/touch
  functionality; no shrinking fonts below readable sizes; no hover-only affordances.
- U3.1 Persistent app shell; route-aware nav; breadcrumbs; deep links; URL state for
  filters/search/sort/pagination; meaningful document titles.
- U3.2 Sidebar: expanded shows full logo and labels; collapsed shows brand mark and icon rail with
  hover/focus tooltips, active indicator and expand control; preference persisted per user and
  workspace; mobile drawer with focus management.
- U3.3 `loading.tsx` skeletons sized to content, `error.tsx`, `not-found.tsx`, `global-error.tsx`;
  shell preserved during navigation; scoped loading indicators.
- U3.4 Reliable reload, deep links, back/forward, new tab, refresh after save, login/logout
  redirects, token refresh, expired sessions; no hydration errors, endless spinners, redirect loops,
  duplicate submissions or stale cross-workspace data; tenant-scoped caches invalidated on mutation,
  logout and workspace switch.
- U4.1 Tightly timed motion for page entry, dialogs, drawers, popovers, sidebar, menus, tabs, charts,
  widget drag/resize and save feedback; never delays interaction; honours `prefers-reduced-motion`.
- U4.2 Animated counters from 0 (first load) or previous value (update) to verified values; money
  keeps exact amount, unit and accessible final text.
- U4.3 Dialogs trap and return focus, close on Escape; focus rings never removed.
- U5.1 Dashboard command center driven by real authorized data: default KPI arrangement plus a
  searchable catalog (~30 widgets) opened from a Widgets control (Add widgets, Edit layout).
- U5.2 Edit mode: drag reorder, resize, hide/remove, restore, reset, save, cancel; keyboard/menu
  alternatives; touch friendly; adaptive content as cards resize; phone stacking with usable editing.
- U5.3 Versioned layout persisted per user and workspace on the backend, with safe defaults and
  migration of older layout versions.
- U5.4 Each widget defines data source, authorization, measurement basis, time range, denominator
  and display states, and distinguishes zero, unavailable, unconfigured and unknown. Catalog
  (validate against capabilities): published agents, draft agents, agent health, active
  calls/concurrency, total calls, answered calls, missed calls, successful outcomes, failed outcomes,
  lead conversion, conversation trend, outcome breakdown, conversion funnel, average duration,
  response latency, bookings, booking conversion, active campaigns, campaign progress, campaign
  connect rate, queued contacts, consent/DNC exclusions, retries, recent conversations, top agents,
  wallet balance, usage cost, spend by agent/campaign, webhook/integration health, operational alerts.
- U6.1 Charts expose exact count, percentage, denominator, units, time range, label and status on
  hover, keyboard focus and touch; accessible legends and text summaries; no colour-only meaning;
  tooltips never clipped.
- U6.2 Date ranges, filters, comparisons, drill-down to authorized records, server-side
  pagination/sort/filter for large data; simulated vs live labelled everywhere.
- U7.1 State matrix per route/widget/control: idle, hover, focus, pressed, active, selected,
  disabled, read-only, loading, refreshing, empty, no-results, zero/unknown, degraded, success,
  invalid, error, retry, offline/reconnecting, timeout, permission denied, unauthenticated, expired,
  saving, saved, failed save, dirty, stale/conflict, confirmation, canceled, duplicate, queued.
- U7.2 Unsaved-changes guard (Save and leave / Discard and leave / Continue editing) only for dirty
  forms; browser unload uses the native prompt only (custom dialogs are not possible on close).
- U7.3 Repeated clicks and races cannot create duplicate records or external actions (backend
  idempotency; never fabricate success).
- U8 Backend enforces authorization for every route, widget, preference, query and mutation;
  nothing sensitive in local storage, caches, logs, errors, export links or tooltips.
- U9 Performance: route-level splitting, server components by default, lazy heavy widgets,
  stable dimensions. Targets LCP ≤ 2.5 s, INP ≤ 200 ms, CLS ≤ 0.1 (p75 field data when available;
  lab measurements labelled as lab).
- U10 Footer on appropriate pages of every surface (public website, SaaS Admin, customer Agent
  Panel), with exactly this copy: "© Falconova. All rights reserved." and "Developed by Jay Kakarla".
  Single source: `apps/web/src/lib/brand.ts`; asserted by unit and browser tests.
- U11 Verification: build, lint, types, unit/integration, API authorization, Playwright
  desktop/tablet/mobile on Chromium, Firefox and WebKit, keyboard-only, touch, axe WCAG 2.2 AA,
  visual regression, breakpoints, reload/back/forward/deep link, offline, slow network,
  empty/error/expired, dialogs/sidebar, tooltips, counters, layout persistence, dirty guard;
  Telugu/English text, Asia/Kolkata dates, INR formatting; freshness/stale indicators; bounded
  polling. Release gate fails on broken navigation, non-working controls, cross-tenant leaks,
  severe accessibility issues or unverified critical workflows.

## M. Public marketing website (v1.1 §04, first part)

- M1 Homepage: hero, real product UI preview, how it works, inbound/outbound use cases, industry
  solutions, capabilities, integrations with honest verified status, trust and privacy, FAQ,
  demo/contact/signup CTAs; responsive header and mobile nav; footer per U10 (same approved copy).
- M2 No fake testimonials, logos, statistics or pricing; simulations labelled; no promise of live
  calling before providers are verified.
- M3 SEO metadata, social previews, responsive images, secure contact form with feedback; tested
  CTAs, accessibility and Core Web Vitals.

## A. Falconova platform admin control plane (v1.1 §04)

- A1 Admin dashboard with real customer, subscription (trial/active/paused/expired/canceled/
  delinquent), plan, renewal, workspace/agent/call, wallet, usage, receivable and health data;
  search, segments, drill-down to customer profile.
- A2 Admins create customer orgs, invite members, configure plans, quotas, entitlements, trials,
  billing cycles, reminders, promotions, authorized adjustments; subscription lifecycle with
  proration preview, renewal, dunning, invoices. Entitlements and metering enforced on the backend.
- A3 Platform identity separate from tenant identity (login route, tokens, scopes); MFA mandatory;
  granular RBAC; time-limited, audited, revocable privileged access; audited support-access
  workflow instead of silent impersonation; admin agents never bypass RLS.
- A4 Provider-neutral payment gateway center (sandbox/live, verification, transactions, refunds,
  settlements, signed webhooks, reconciliation, disputes); no raw card data; payment success only on
  verified evidence; integer minor units; immutable double-entry journal; wallet holds, deductions,
  top-ups, refunds, statements; top-ups are a liability, not revenue.
- A5 Accounts: chart of accounts, AR subledger linked to GL control accounts (created atomically per
  customer, no duplicated chart), clearing/bank accounts, wallet liability, revenue, tax, expense,
  journals, trial balance, P&L, balance sheet, cash flow, aging, reconciliation; quotations →
  invoices, numbering, GST fields, credit notes, PDFs, receipts; corrections by reversing entries;
  consequential actions need preview, approval and receipt.
- A6 Notification center (in-app, email; SMS/WhatsApp only with verified providers): templates,
  variables, languages, segments, consent/preferences, transactional vs marketing, schedules,
  triggers, preview/test, opt-out, delivery status separating pending/failed/unknown/delivered.
- A7 Universal LLM provider layer and routing console: multiple connections/keys per provider,
  vaulted secrets, SSRF-safe approved endpoints, OpenRouter Models API discovery with preserved
  selections, measured telemetry (TTFT, latency percentiles, tokens/s, error/429/timeout rates, cost,
  schema compliance, Telugu/English quality, sample counts) kept separate from provider-reported
  data; per-workload policies (admin agent, voice, tool calling, knowledge, reporting, developer);
  pinned/fallback/policy routing with circuit breakers, budgets and routing history. Kiro API keys
  are a developer-agent connector, not an inference provider, unless officially documented.
- A8 Falconova Operations AI Agent: scoped typed tools over the same domain layer, streaming chat with
  history, stop/cancel, tool events, evidence references, approval cards; stable scroll; read-only by
  default; writes need permission, intent, preview and verified receipt; prompt-injection and misuse
  tests; redacted audited logs; owner settings for tools, roles, models, limits, retention.
- A9 Traceability route × feature × API × permission × state × test across admin and customer
  surfaces; sandbox first.

## V. Voice and media engineering (v1.1 §05)

- V1 Licensed masculine/feminine voice profiles with provider, voice/model id, locale, style, rate;
  preview; immutable published speech profile plus approved fallback; agents disclose they are
  automated; Telugu and English first, more languages after native-speaker review.
- V2 Candidate path to validate (no paid account or call without approval): Exotel SIP + LiveKit
  Agents (Python) + Sarvam streaming STT/TTS + approved streaming LLM via the model router; compare
  ElevenLabs Telugu-capable real-time voices on the same scripts.
- V3 Pipeline: call → SIP/WebRTC → LiveKit room → conditioning → VAD/turn detection → streaming ASR →
  grounded LLM + scoped FastAPI tools → streaming TTS → cancellable output; frozen agent version and
  scoped call token; billing/notifications via outbox, never blocking audio.
- V4 Technologies 01–10 with their acceptance tests: VAD; semantic turn detection/adaptive
  endpointing; mandatory barge-in (stop immediately, listen, optional "Meeru cheppandi, nenu
  vintanu" at a natural gap, keep only played audio in history, reconcile side effects by key);
  controlled interjections; transport/noise/echo; streaming multilingual STT with per-turn ids;
  streaming TTS with discardable stale chunks; grounded LLM with tool statuses
  requested/pending/success/failed/unknown; conversation state machine and handoff; observability
  with p50/p95/p99 and separate simulation/lab/real telemetry. Latency thresholds come from pilot
  measurements, never invented.

## I. Universal integration and agent-managed workflows (v1.1 §06)

- I1 Language-agnostic integration via OpenAPI REST, OAuth 2.0 or scoped API keys, webhooks,
  optional MCP, generated Python/TypeScript clients; CSV or customer-hosted connector for legacy
  systems; no scanning of private code/databases; no remote code execution.
- I2 Connector record: kind, owner, workspace, allowed egress origins, vault reference, scopes,
  expiry, verification/sync timestamps, schema version, retention, health; read-only default; test,
  discover, preview, map fields, resync, revoke, audit.
- I3 Discovery and mapping limited to authorized entities; E.164, dedupe, consent provenance,
  opt-outs; preview before sync; incremental sync, conflict policy, quarantine; native CRM when none.
- I4 Workspace operations assistant: read-only by default; approval for publishing, business writes,
  sensitive sync, external communications and calls; never auto-dial discovered numbers; immutable
  audit of scopes and fields used; document contents are data, not authority.

## T. Cross-cutting technologies (v1.1 §07)

- T11 RAG with provenance: Postgres full-text first, pgvector only after benchmark; RLS before
  retrieval; approved versions only; retrieved text is untrusted.
- T12 Realtime: SSE for one-way authorized updates with cursor resume and stale indicators;
  WebSocket/WebRTC only where bidirectional is required.
- T13 Outbox/idempotency (implemented in Phase 1, extended per feature).
- T14 Model routing and evaluations (see A7).
- T15 Single permission and approval engine: preview bound to actor, workspace, action, canonical
  parameters, scope, idempotency key and expiry; recheck at confirm; single-use; receipts
  confirmed/failed/pending/unknown; reusable approval dialog.
- T16 Code placement per the v1.1 responsibility map: `app/(marketing)`, `app/(platform)`,
  `app/(workspace)`, shared components, `packages/core/{domain,persistence,providers}`.
- T17 Adopt object storage, OpenTelemetry/Prometheus, KMS/Vault, chart/drag libraries, pgvector and an
  evaluation/red-team harness only with stated justification.
