# Threat model — Codify Voice (v2 target)

Method: STRIDE per trust boundary. Each threat lists the mitigation and the test that must prove it. "Legacy" marks mitigations that already exist and are tested in the current Node app; they must be carried over.

## Assets

Tenant data (agents, knowledge, transcripts, recordings, contacts, consent evidence), credentials (passwords, sessions, API keys, provider secrets, webhook secrets), money (ledger, reservations, payments), the ability to place calls or send messages in a tenant's name, and audit integrity.

## Trust boundaries

1. Browser ⇄ Next.js BFF
2. BFF ⇄ FastAPI
3. Third parties ⇄ inbound webhooks (telephony, lead sources, payments)
4. API / workers ⇄ outbound egress (webhook targets, custom HTTP actions, providers)
5. Media service (LiveKit agent) ⇄ API
6. Services ⇄ Postgres / Redis / object storage
7. Operators ⇄ production (deploys, migrations, backups)

## Threats

| #   | Boundary | Threat (STRIDE)                                            | Mitigation                                                                                                                 | Test                                                                                    |
| --- | -------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| T1  | 1        | Credential stuffing, enumeration (S, I)                    | Argon2id, uniform responses/timing, per-IP + per-account rate limits, MFA                                                  | auth enumeration + 429 tests (legacy)                                                   |
| T2  | 1        | Session theft / fixation (S)                               | HttpOnly, Secure, SameSite=Lax cookies; rotation on login and privilege change; refresh reuse detection revokes the family | refresh-reuse test                                                                      |
| T3  | 1        | CSRF (T)                                                   | SameSite + double-submit token + Origin check on state-changing BFF routes                                                 | legacy CSRF tests                                                                       |
| T4  | 1        | XSS (T, I)                                                 | React escaping, nonce CSP, no `dangerouslySetInnerHTML`, lint rule                                                         | stored-XSS test (legacy), CSP header test                                               |
| T5  | 2        | Cross-tenant access by id guessing (I, E)                  | Org from verified token only; repository filters; Postgres RLS; uniform 404                                                | cross-tenant route matrix; RLS bypass test                                              |
| T6  | 2        | Privilege escalation via role/scope (E)                    | Domain-level permission checks; API-key role capped by creator role                                                        | RBAC matrix test (legacy subset)                                                        |
| T7  | 3        | Forged or replayed webhooks (S, T)                         | HMAC over timestamp+body, 300 s window, receipt-first unique event id                                                      | replay / stale / bad-signature tests (legacy)                                           |
| T8  | 3        | Duplicate or out-of-order events causing double charge (T) | Unique ledger entry key per session; forward-only state machine                                                            | replay + late-event tests (legacy) + parallel-worker race test                          |
| T9  | 4        | SSRF to metadata/internal services (I, E)                  | Egress client: https only, DNS resolve + private-range block, pin resolved IP, no redirects, timeouts                      | egress guard tests (legacy) + DNS-rebinding test                                        |
| T10 | 4        | Data over-disclosure to webhook receivers (I)              | Transcripts opt-in per subscription; payload minimisation                                                                  | delivery payload test (legacy)                                                          |
| T11 | 5        | Media worker abuse of broad credentials (E)                | Per-session scoped token, no DB access, writes via API only                                                                | scoped-token tests (legacy)                                                             |
| T12 | 5        | Prompt injection via caller speech or knowledge (T)        | Retrieved/caller text treated as data; tool calls policy-checked server-side; success only with receipts                   | tool-truth evaluation suite (legacy)                                                    |
| T13 | 6        | SQL injection (T)                                          | SQLAlchemy bound params; raw SQL banned outside migrations                                                                 | injection-shaped input test (legacy) + lint                                             |
| T14 | 6        | Secret leakage at rest / in logs (I)                       | Envelope encryption; redacting logger; secrets never returned after creation                                               | secret-leak scan test (legacy) + gitleaks                                               |
| T15 | 6        | Race conditions on budget/capacity (T)                     | Serializable transactions or `SELECT … FOR UPDATE` on reservations and leases                                              | concurrent reservation test (legacy, to be re-run under Postgres with parallel clients) |
| T16 | —        | Unauthorized outbound calls / messages (E, repudiation)    | Consent + DNC + hours + budget checks at intake and pre-dial; live providers disabled until verified; audit                | eligibility tests (legacy)                                                              |
| T17 | —        | Destructive or costly actions by API/MCP clients (E)       | Preview → signed single-use token → confirm; scope checks per tool                                                         | preview-token tests (legacy)                                                            |
| T18 | —        | Audit tampering (R)                                        | Append-only triggers; audit writes in the same transaction                                                                 | append-only trigger test (legacy)                                                       |
| T19 | 7        | Supply-chain compromise (T)                                | Locked deps, pip-audit/pnpm audit/Trivy, pinned base images, CodeQL, branch protection                                     | CI scanners                                                                             |
| T20 | 7        | Data loss (D)                                              | WAL archiving + daily dumps, restore drill                                                                                 | backup/restore CI job                                                                   |
| T21 | 1–3      | Resource exhaustion (D)                                    | Body size limits, request timeouts, rate limits, queue isolation per workload                                              | 413 / 429 tests (legacy) + load tests                                                   |

## Residual risks (accepted until stated phase)

- No independent penetration test (before any live launch).
- KMS/Vault integration validated only with a local implementation until production infrastructure exists.
- Legal/regulatory interpretation (TRAI, DPDP, recording consent) is outside engineering scope and must be reviewed by counsel before Phase 7.
