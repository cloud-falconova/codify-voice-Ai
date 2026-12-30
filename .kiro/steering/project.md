# Codify Voice — project conventions

- Runtime: Node.js ≥ 24 running TypeScript directly (type stripping). Only erasable TS syntax: no `enum`, `namespace`, or constructor parameter properties.
- Zero runtime dependencies. Dev-only: `typescript`, `@types/node`, `prettier`, `playwright-core`.
- All domain logic lives in `src/domain/*` and takes `(ctx, actor, input)`. UI pages (`src/http/pages.ts`) and JSON API (`src/http/api.ts`) both call the same services; never put business rules in handlers.
- `org_id` comes from the verified session membership (`actorOf(req)`), never from client input. Missing and cross-tenant ids both return the same 404.
- Money is integer paise. Ledger rows, agent versions and deployments are append-only (DB triggers enforce it).
- Consequential actions (publish, rollback, deletion request) use signed, single-use preview tokens (`src/domain/previews.ts`).
- Colors come only from `src/theme/tokens.ts`. CSP forbids inline scripts and `style=` attributes; `npm run lint` enforces both.
- Never claim live behavior: anything simulated is labelled; unfinished features render `gatedFeature(...)` with the missing prerequisites.
- Before committing: `npm run lint && npm test` (and `npm run test:e2e` when a Chromium is available).
