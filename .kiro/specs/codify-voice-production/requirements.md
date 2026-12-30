# Requirements — Codify Voice production build

The functional requirements are unchanged from the master specification (`Codify_Voice_Kiro_Final_Prompt.txt`) and the P0 acceptance criteria in `.kiro/specs/codify-voice-p0/requirements.md` (R1–R10), which remain the behavioural contract. This file adds the production non-functional requirements from the 30 Dec instructions.

## N1 Architecture

- N1.1 Next.js + TypeScript (strict) web app; Python FastAPI backend; PostgreSQL with SQLAlchemy 2.0 and Alembic; Redis + Celery for background jobs; LiveKit for real-time media; Docker for local and deployment environments.
- N1.2 Domain logic, API, persistence, providers, jobs, validation, configuration and UI components live in separate modules with enforced import boundaries.
- N1.3 Locked dependencies for every language; reproducible container builds.
- N1.4 Deviations are recorded as ADRs in `docs/adr/`.

## N2 Security

- N2.1 Least-privilege RBAC and tenant isolation on every API route, query, background task, media session and object-storage operation, backed by Postgres RLS.
- N2.2 Argon2id passwords, MFA (TOTP + recovery codes), session rotation and revocation, password reset without enumeration.
- N2.3 CSRF, XSS, SQL injection and SSRF protections; input validation at every boundary; rate limits.
- N2.4 Encrypted secrets with rotation; no secrets in code, logs or responses after creation.
- N2.5 Signed webhooks (in and out) with replay protection; idempotency on consequential writes.
- N2.6 Audit log for privileged actions; retention and deletion workflows.
- N2.7 Consent, DNC and tool-truth policies enforced server-side; live provider actions disabled until verified credentials and compliance sign-off.
- N2.8 Threat model maintained (`docs/threat-model.md`) with a test per mitigation, including authorization bypass, cross-tenant access, malicious input, race conditions and webhook replay.

## N3 Engineering quality

- N3.1 CI/CD: lint, format, static types, unit, integration (real Postgres/Redis), security, browser E2E, accessibility (axe), load (k6), migration up/down, container build.
- N3.2 Secret scanning, dependency and image vulnerability scanning, code scanning.
- N3.3 Health and readiness checks; OpenTelemetry tracing, metrics and structured logs.
- N3.4 Backup and restore procedure with an automated drill.
- N3.5 Coverage gates on critical business and security paths (domain, auth, billing, eligibility, webhooks): ≥ 90 % lines in `packages/core/domain` and `services/api/auth`.

## N4 Product quality

- N4.1 Every screen, action, setting and state in the master spec route map, with loading, empty, error and disabled states.
- N4.2 Original premium UI in the ivory / charcoal / burnt-orange token system; WCAG 2.2 AA; responsive to 360 px.
- N4.3 Multilingual conversation quality for Telugu and English measured with an evaluation suite and native-speaker review before live use.
- N4.4 Provider adapters report an explicit state (simulated / unconfigured / configured-unverified / verified / revoked) with evidence; the UI never shows "connected" without it.
