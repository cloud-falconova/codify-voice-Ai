# Design — Codify Voice P0

See also `docs/ARCHITECTURE.md` (diagram, data flow) and `docs/RUNBOOK.md`.

## Environment constraint and deliberate deviation

The build sandbox had **no package-registry access**. The spec's baseline (Next.js App Router, Prisma, Postgres) could not be installed or verified. Rather than ship unverified code, P0 uses only Node 24 built-ins:

| Spec baseline          | P0 implementation                                                             | Migration path                                                                    |
| ---------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Next.js App Router     | `node:http` + typed router, server-rendered HTML, progressive-enhancement JS  | Domain layer is framework-free; Next.js route handlers can call the same services |
| PostgreSQL + Prisma    | `node:sqlite` with SQL migrations, composite tenant FKs, append-only triggers | SQL is mostly portable; replace `Db` wrapper; add RLS policies                    |
| Managed auth           | scrypt passwords, hashed server sessions, CSRF, rate limits                   | Swap `domain/auth.ts` for the provider; keep `AuthState`                          |
| Separate worker        | `src/worker-main.ts` (same DB queue) or inline loop in dev                    | unchanged                                                                         |
| Playwright test runner | `playwright-core` driven from `node:test`                                     | unchanged                                                                         |

## Layers

1. `src/domain/*` — all business rules. Signature `(ctx, actor, input)`. Used by pages, API, worker, seed and tests.
2. `src/adapters/*` — provider-neutral interfaces: `TelephonyAdapter`, `CalendarAdapter`, `MessagingAdapter`, `UploadScanner`. Fakes only.
3. `src/domain/runtime/*` — the "media plane" logic: language detection, deterministic test model, policy-checked tool executor, turn engine. It receives an immutable version snapshot and writes turns through a scoped HMAC media token (`calls.appendTurnWithToken`).
4. `src/http/*` — server pipeline (security headers, CSP, sessions, CSRF, rate limits), JSON API, page handlers.
5. `src/ui/*` — escaping templates, components, pages. Tokens from `src/theme/tokens.ts`.

## Key decisions

- **Preview/confirm tokens**: `base64url(payload).hmac`, payload `{org, actor, action, sha256(params), expected, exp, nonce}`; nonce stored on use → single-use. Services revalidate state at apply time.
- **Exactly-once charging**: ledger `entry_key = call:<session>:final` is UNIQUE; finalize runs in one transaction with outcome/lease/reservation release. Duplicate terminal events hit the unique key and no-op.
- **Webhook receipts first**: `INSERT OR IGNORE` on `(provider, provider_event_id)` / `(source_id, external_id)` before processing; duplicates return the stored result.
- **Forward-only session state** (`calls.advance`) makes out-of-order events harmless.
- **Eligibility in one function** (`instant.checkOutboundEligibility`) used at intake, retry and pre-dial.
- **Tool policy gate** (`runtime/tools.ts`): binding → connector verified → args → caller confirmation → slot was offered → execute with timeout → reconcile on timeout. Only `succeeded`/`simulated` receipts let the engine speak success.
- **Deterministic test model** instead of an LLM: honest, repeatable, testable. Replace behind the same `handleTurn` contract.
- **Server-rendered UI with URL state**: tabs, drawers and filters are links, so every secondary state is addressable and testable without JS.

## Data model

`migrations/001_init.sql` implements the P0 entities from spec §5 (users, sessions, orgs, members, settings, audit, encrypted secrets, provider connections, agents/versions/deployments, knowledge docs/chunks/FTS, numbers/routes/leases, contacts/consent/suppression, sources/events/leads/call jobs, call sessions/events/turns, tool executions, outcomes, callbacks, rates/accounts/reservations/usage/ledger, test sessions/turns/results, jobs, preview nonces, exports, compliance requests, outbox). `002_reference_data.sql` seeds the illustrative rate card and simulated voice labels.
