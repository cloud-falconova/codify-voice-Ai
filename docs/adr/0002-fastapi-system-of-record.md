# ADR 0002: FastAPI is the system of record; Next.js is UI + BFF

Status: proposed

**Context.** The spec asks for one typed domain layer shared by UI, REST and MCP (§13). The clarification requires a Python/FastAPI backend.

**Decision.** All business rules, persistence and authorization live in Python (`packages/core`, exposed by `services/api`). Next.js renders UI and acts as a backend-for-frontend: it holds the session cookie, exchanges it for short-lived API tokens server-side, and calls the API through a client generated from OpenAPI. Next.js route handlers contain no business logic.

**Consequences.** One place to audit tenancy and RBAC. The web app cannot bypass API checks. Extra network hop per request (mitigated by server components and caching of read models).
