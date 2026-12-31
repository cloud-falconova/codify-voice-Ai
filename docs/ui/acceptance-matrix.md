# UI acceptance matrix (route × component × interaction × state)

Requirements: `.kiro/specs/codify-voice-production/requirements-v1.1.md` U1–U11. This matrix lists
every route that exists, what is on it, which states apply, which API backs it, and which test proves
it. Routes that later phases add are listed at the end with the phase that delivers them; they are not
claimed here. Update this file in the same PR as any screen change.

Legend for **States**: idle, focus, pressed, disabled, loading, refreshing, empty, zero, no data (—),
validation, error, retry, offline, timeout, permission, unauthenticated, expired, saving, saved,
failed save, dirty, conflict, confirmation, canceled, duplicate.

Test files: `S` = `apps/web/tests/e2e/smoke.spec.ts` (Chromium desktop 1440, laptop 1280, tablet 768,
Pixel 7, small 360, Firefox 1280, WebKit iPhone 13; no API), `J` = `tests/e2e-stack/journey.spec.ts`,
`D` = `tests/e2e-stack/dashboard.spec.ts` (full compose stack), `P` = `tests/python/test_identity.py`
(API against Postgres/Redis), `U` = `tests/unit/*.test.ts`. Phase 3: `A` =
`tests/e2e-stack/agents.spec.ts` (full stack), `PA` = `tests/python/test_agents.py` (API) and
`tests/python/test_agents_units.py` (domain and runtime).

## Public and authentication

| Route | Components | Interactions | States | API | Tests |
|---|---|---|---|---|---|
| `/` | Brand, status card, phases card, CTA links, footer | Sign in / Create account links | API ready / not configured / not ready; simulated badges | `GET /readyz` (server) | S: CSP nonce, axe, overflow, console errors |
| `/login` | AuthShell (charcoal panel, form card), Field ×2, submit, notices, footer | Submit, keyboard-only sign-in, forgot link | idle, focus, pending (button text "Working…"), generic error, rate limited (429), expired / signed out / reset notices, already signed in → `/app` | `POST /v1/auth/login` | S: axe ×7 viewports, keyboard; J: success, wrong password; P: no enumeration, rate limit, 503 when Redis down |
| `/login/verify` | Code or recovery-code field, method switch link | Verify, switch method | invalid code (field error), replay rejected, challenge expired → `/login?notice=expired`, rate limited | `POST /v1/auth/mfa/verify` | J; P: single use per step, recovery single use, challenge single use, rate limit |
| `/signup` | Name, email, password (hint), workspace fields | Create account | validation per field (input preserved, password never echoed), same response for new and existing addresses, "check your email" notice | `POST /v1/auth/signup` | S, J; P: no enumeration, weak password |
| `/activate` | Activate card | Activate account | link handed off to an HttpOnly cookie, invalid/expired/used link, first activation for an address wins | `POST /v1/auth/signup/activate` | J (via Mailpit); P: single use, first wins, expiry |
| `/forgot-password` | Email field | Send link | sent notice identical for known/unknown | `POST /v1/auth/password-reset/request` | S, J; P |
| `/reset-password` | Password field | Change password | link handed off from URL to HttpOnly cookie (303), invalid/expired link, weak password keeps link valid | `POST /v1/auth/password-reset/confirm` | S: token handoff; J; P: single use, newest only, expiry, sessions revoked, MFA kept |
| `/invite` | Accept card or sign-in/up choice | Accept | no/expired link, signed out, wrong email (403), accepted → `/app?notice=joined` | `POST /v1/invitations/accept` | J; P |
| any unknown path | Not-found page, footer | Links to workspace/home | 404 status, same response for missing and forbidden | — | S |

## Workspace shell (every `/app/*` route)

| Component | Interactions | States | API | Tests |
|---|---|---|---|---|
| Rail (expanded: logo + labels; collapsed: mark + icons) | Collapse/expand button (`aria-expanded`), hover/focus tooltips when collapsed, active route indicator (orange bar + inset), keyboard focus ring on charcoal | expanded, collapsed, saving preference, save failed (status message), preference conflict retried once | `GET/PUT /v1/workspace/preferences/shell` (versioned) | D: persists across reload, tooltip; P: isolation per user and workspace, 409 on stale version, validation |
| Mobile drawer (< 1024 px) | Open from menu button, Escape/close button, closes on any navigation | open, closed, focus returned to opener | — | D: Pixel 7 drawer navigation, axe |
| Top bar | Search trigger (Ctrl/⌘ K, "/"), workspace switcher, user, sign out | — | `POST /v1/auth/switch`, `POST /v1/auth/logout` | J: sign out → `/login?notice=signed_out` |
| Command search dialog | Type (debounced 200 ms), ↑/↓, Enter, Clear, Retry, Escape | hint (< 2 chars), loading, results grouped by type, no results, error with retry, timeout (8 s) → retry, expired session → sign-in | `GET /api/search` → `GET /v1/workspace/search` | D: finds API key, no-match, Enter navigates; P: tenant scoping, LIKE escaping, length bounds |
| Breadcrumbs, document titles | Links | current page marked | — | D: titles |
| Loading boundary (`app/app/loading.tsx`) | — | skeleton sized like the widget grid; shell stays | — | visual review |
| Error boundary (`app/app/error.tsx`) | Try again, go to overview | error with reference digest | — | manual fault injection (planned automated) |
| Footer | — | approved copy only ("© Falconova. All rights reserved.", "Developed by Jay Kakarla") | — | S: exact text on public, auth and not-found pages; A: agent builder page (customer Agent Panel); U: brand constants |

## `/app` — Overview (dashboard command center)

| Component | Interactions | States | API | Tests |
|---|---|---|---|---|
| Header | Refresh, Widgets menu (Add widgets, Edit layout; ↑/↓, Escape, Tab closes) | freshness time (IST), "may be out of date" after 5 min, offline notice, refreshing | `GET /v1/workspace/dashboard` | D |
| Widget grid | Drill-down links, chart columns focusable and tappable with exact values | ok, zero (0), no data (—), unavailable (later phase, no data), forbidden (role), empty dashboard with Add | same | D: exact values change with real API traffic; P: values exact and authorized, viewers get `forbidden` without data |
| Edit mode | Drag to reorder, Move earlier/later buttons, size menu (S/M/L), Hide, Add widgets, Reset to default, Cancel, Save | dirty, saving, saved, failed save (draft kept), conflict (load latest) | `PUT/DELETE /v1/workspace/dashboard/layout` (versioned) | D: hide, keyboard move, save, reload; P: 409, duplicates rejected, sanitised per role, reset |
| Widget catalog dialog | Search, category chips (`aria-pressed`), Select/Selected, Add N | on dashboard, selectable, not for your role, arrives with phase N, no matches | same | D: search, add back, axe |
| Unsaved-changes guard | Continue editing, Discard and leave, Save and leave — for in-app links, search results, the workspace switcher, sign out and the browser Back button; reload/close shows the browser's native prompt | only when dirty; no leftover Back step after saving or leaving | — | D: links, Back (continue / discard / save), single Back after save |
| New workspace card | Create | validation, created notice | `POST /v1/me/workspaces` | P |

Widget definitions (data source, permission, measurement, time range, denominator) live in
`packages/core/src/codify_core/dashboard/catalog.py`; values in `metrics.py`.

## `/app/members`, `/app/developers`, `/app/security`

| Route | Components | Interactions | States | API | Tests |
|---|---|---|---|---|---|
| `/app/members` | Members table (two-step column for owners), invite form, pending invitations | Change role, remove, invite, revoke | read-only for non-owners, last-owner protection (409), already a member (409), duplicate submit (idempotency key) | `/v1/workspace/members*`, `/v1/workspace/invitations*` | J, P |
| `/app/developers` | Create key form (scopes, consent attestation, expiry), key list | Create (token shown once), rotate (old secret dead at once), revoke | owners/admins only, calls scope needs attestation, replay hides token | `/v1/workspace/api-keys*` | J, D, P |
| `/app/security` | Two-step setup (key reveal, activate, recovery codes), disable, regenerate, sessions list, sign out everywhere | Start setup, Turn on, Turn off, new codes, sign out a session | on/off, invalid code, rate limited, current device badge | `/v1/me/mfa/*`, `/v1/me/sessions*`, `/v1/auth/logout-all` | J, P |

## `/app/agents` — agents, builder, history, rehearsal (Phase 3)

| Route | Components | Interactions | States | API | Tests |
|---|---|---|---|---|---|
| `/app/agents` | Filter chips (current, published, never published, paused, archived), name search, agents table (status, live version, blockers/warnings, languages, last edited) | Filter, search, open, New agent | empty workspace (create first agent), no matches, API error, read-only roles (no New agent) | `GET /v1/agents` | A: empty state, list after publish; PA: tenant isolation, archived excluded by default |
| `/app/agents/new` | Three-step wizard: purpose (campaign disabled, Phase 4), languages (Telugu/English evaluated, planned flagged), names | Create draft (idempotency key per form) | field errors preserved, owners/admins only | `GET /v1/agents/catalog`, `POST /v1/agents` | A; PA: campaign refused, RBAC |
| `/app/agents/{id}` | 7 tabs (Identity & modes, Conversation & languages, Knowledge, Variables, Outcomes, Actions, Voice & settings), readiness inspector, save-status bar, publish dialog, manage card (calendar connection, pause/resume, clone, archive with exact name) | Edit (autosave 1.2 s after the last change), arrow keys between tabs, Go to field from any issue, Review and publish, Load the latest draft, Try saving again | saved, unsaved, saving, conflict (409, edits kept until reload), invalid (field errors), offline (kept, retried when back online), read-only role, archived; blockers counted per tab | `GET/PUT /v1/agents/{id}[/draft]`, `/validation`, `/readiness`, `/publish/preview`, `/publish`, `/pause`, `/archive`, `/clone`, `/v1/workspace/connections/calendar` | A: blocker → Go to field → fixed, autosave, guard on leave (link, and browser Back with Continue editing / Discard and leave), offline edit kept and saved when back online, simulated calendar labelled "simulated (rehearsals only)", preview and publish; PA: optimistic concurrency, preview tokens, RBAC, archive name |
| Knowledge tab | Facts and rules with Approve / Move back to draft / Remove, Teach from text (suggestions with checkboxes, set-aside instructions), document upload and list (status, re-index, remove) | Add, approve, suggest, add selected, upload, re-index, remove | only approved items deploy; indexing status refreshes every 3 s; scanner and allowlist errors | `/v1/agents/{id}/teach*`, `/documents*` | A: approve fact; A: upload indexed by the real worker (Ready, 2 passages) and answered in a rehearsal with its document source; PA: teach once, injected instructions set aside, upload allowlist, scanner, size, production refusal without a production-grade scanner, async indexing, tenant-scoped search |
| `/app/agents/{id}/history` | Versions (live badge, publisher, source revision, documents, note), deployments timeline, rollback dialog with diff and reason | Compare and roll back, Restore to draft | nothing published, rollback blocked by current connections, stale preview | `/versions*`, `/deployments`, `/rollback/preview`, `/rollback`, `/restore` | A: v2 then roll back to v1 with reason; PA: append-only versions, pointer moves, audit reason, draft untouched |
| `/app/agents/{id}/rehearse` | Setup (draft or version, calendar scenario, text or simulated voice), transcript, composer with sample lines and "caller interrupts", trace panel (intent, language, knowledge source, actions with receipts, end reason, processing time), outcome, illustrative usage, evaluation suite with per-case transcripts | Start, send, speak (browser speech recognition where available), select a reply to see its trace, run the suite | simulated badge, ended conversation, speech unavailable or no Telugu voice notes, viewer read-only | `/rehearsals`, `/v1/rehearsals/{id}/turns`, `/evaluations*` | A: booking after confirmation with SIM receipt, fact answer, "Okay, wait a minute" after the readback books nothing, suite 9 passed with 3 for native review; PA: timeout → unknown, error → failed, WhatsApp never promised, opt-out ends, usage never charged, a pause or ambiguous answer never books, a changed time is read back before booking |
| Overview widgets | Published agents, Unpublished changes, Agent health (worst first) | Drill to the agents list or an agent | no agents (create link), exact counts | `GET /v1/workspace/dashboard` | A: values after publish; PA: exact counts, blockers after disconnecting the calendar |

Browser speech: replies are spoken with the browser's own voices and recognition uses the browser's
service where available (Chrome and Edge send audio to their vendor; Firefox has no recognition).
The page says so and asks for synthetic test phrases. Live voices arrive with the media layer.

## Not yet built (claimed by later phases; no UI exists, no data is shown)

Inbound, instant,
campaigns, contacts (phase 4); conversations, leads, performance, billing, webhooks, settings,
support (phase 5); public marketing site (phase 5b); platform admin, finance, notifications,
model routing, operations agent, integrations (phases 8–12). The dashboard catalog lists their
widgets as "Arrives with …" only.

## Known limitations (tracked)

- Browser limits on the unsaved-changes guard: a long-press on Back that jumps several entries at
  once, or a swipe-back gesture the browser completes before page script runs, can bypass the
  prompt; on reload or tab close only the browser's own confirmation text can be shown.
- Per-IP rate limits for browser traffic need `CODIFY_TRUSTED_PROXY_HOPS` set to the number of
  trusted proxies in front of the web app. With the default 0 only per-account limits apply.
