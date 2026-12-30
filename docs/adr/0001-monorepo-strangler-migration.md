# ADR 0001: Monorepo with strangler migration from the Node app

Status: proposed

**Context.** `main` contains a working, tested Node/TypeScript app (simulation build). The target stack is Next.js + FastAPI + Postgres + Celery + LiveKit.

**Decision.** One repository with `apps/`, `services/`, `packages/`, `migrations/`, `deploy/`. The Node app moves to `legacy/` and stays runnable and tested until each area is replaced and passes ported parity tests, then it is deleted (Phase 6).

**Consequences.** Two stacks coexist for several phases; CI runs both. No feature is lost during migration. Legacy tests serve as the acceptance oracle.
