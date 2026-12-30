# Codify Voice

Multilingual (Telugu + English) AI voice-agent SaaS for Indian businesses. This repository contains the **simulation build** (P0 plus the P2 platform features): you can sign up, build an appointment-reception agent, teach it approved facts, rehearse it, publish immutable versions, route a simulated number, run simulated inbound and instant-lead calls, and review conversations, outcomes, usage and cost.

> **Everything is simulated.** No real calls, phone numbers, speech, LLM, WhatsApp messages or money. Simulated items are labelled in the UI. This is not production-ready and makes no compliance claims. See [Not implemented / not verified](#not-implemented--not-verified).

Product spec: [`Codify_Voice_Kiro_Final_Prompt.txt`](Codify_Voice_Kiro_Final_Prompt.txt) · Kiro spec: [`.kiro/specs/codify-voice-p0/`](.kiro/specs/codify-voice-p0) · Architecture: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · Runbook: [`docs/RUNBOOK.md`](docs/RUNBOOK.md) · Screen matrix: [`docs/TRACEABILITY.md`](docs/TRACEABILITY.md)

## Quick start

Requires **Node.js 24+**. No runtime dependencies.

```bash
npm install                      # dev tools only: typescript, @types/node, prettier, playwright-core
cp .env.example .env             # then set APP_SECRET_KEY (command in the file)
set -a; . ./.env; set +a
npm run migrate
SEED_PASSWORD='choose-a-local-password1' npm run seed   # optional synthetic demo workspace
npm run dev                      # http://127.0.0.1:3000 (worker runs inline)
```

Production-style: `WORKER_INLINE=0 npm start` plus `npm run worker` in a second process.

## Checks

| Command                 | What it runs                                                                                                            |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `npm run lint`          | `tsc --strict` typecheck, project lint rules (`scripts/lint.ts`), Prettier check                                        |
| `npm test`              | unit + integration tests (`node:test`, in-memory SQLite, fake adapters)                                                 |
| `npm run test:e2e`      | browser walkthrough with Playwright (needs Chromium; set `CHROMIUM_PATH` or run `npx playwright-core install chromium`) |
| `npm run test:coverage` | unit + integration with coverage                                                                                        |

## Walkthrough (sign-up → logout)

1. **Sign up** at `/signup`, sign in, then **create a workspace** at `/onboarding` (terms + simulation policy).
2. **Agents → New agent**: inbound receptionist, Telugu + English.
3. **Knowledge** tab: add a fact ("What are your opening hours?" → "9 am to 6 pm") and **Approve** it. Only approved facts are deployed.
4. Try a broken greeting such as `Hello from {{clinic_address}}` → **Preview publish** shows a blocker with the field and a Fix link. Correct it.
5. **Rehearse**: use _Code-switch_ (`naaku tomorrow 11:30 ki appointment kavali`), give a name, say `avunu`. The booking action shows **simulated success** with a `SIM-BK-…` reference. Ask for WhatsApp: the agent refuses to promise it. Switch the scenario to _Calendar times out_ to see `unknown` and no confirmation. Run the **evaluation suite** (7 cases, Telugu ones flagged for native review).
6. **Preview publish → Confirm publish v1**.
7. **Inbound**: add a simulated number, save the route, **Simulate call** (try _Replay every event_).
8. **Open conversation**: transcript, actions, outcome, signed events (duplicates shown), usage and ledger charge, timeline.
9. **Billing**: balance, reservation, one charge, rate card. **Performance**: denominators and "—" for no data.
10. **Teach**: in Knowledge, paste a paragraph about the business; review the suggested facts and rules and add them as drafts.
11. **Contacts**: create a list, import a CSV with `consent_text`/`consent_captured_at` columns, review the preview (duplicates, invalid numbers, missing consent, DNC) and commit.
12. **Campaigns**: create a draft, read the launch review (eligible/skipped counts, cost bound, prerequisites, first window), tick the consent attestation and launch. Pause, resume or cancel from the campaign page.
13. **Developers**: create a read-only API key, add a webhook endpoint (signed, retried, dead-lettered), send a signed test, and connect an AI assistant to `/api/mcp`.
14. **Voice rehearsal**: start a rehearsal on the _Simulated voice session_ channel in Chrome, press **Speak** and talk in Telugu or English; tick _Read agent replies aloud_. Speaking over a reply stops it and records an interruption.
15. **Sign out**. `/app/*` now redirects to sign-in.

Screenshots of each step: [`docs/screenshots/`](docs/screenshots).

## Repository layout

```
migrations/            SQL migrations (001 schema, 002 illustrative rates + voice labels)
public/                app.css (tokens only), app.js (progressive enhancement), favicon
scripts/               migrate, seed (synthetic), lint
src/
  adapters/            provider-neutral interfaces + fakes (telephony, calendar, messaging, scanner)
  db/                  node:sqlite wrapper, transactions, migration runner
  domain/              all business rules (agents, publish validation, previews, knowledge,
                       rehearsals, inbound, instant, calls, billing, consent, metrics, exports, privacy…)
  domain/runtime/      language detection, deterministic test model, tool policy/executor, turn engine
  http/                server pipeline, JSON API, page handlers, CSRF/cookies, rate limits
  theme/               typed color tokens + WCAG contrast
  ui/                  escaping templates, components, layout, pages
  main.ts, worker-main.ts
test/unit, test/integration, test/e2e
.kiro/specs/codify-voice-p0/   requirements, design, tasks
docs/                  architecture, runbook, traceability matrix, screenshots
```

## Environment variables

See [`.env.example`](.env.example). All values there are fake placeholders.

| Variable                          | Purpose                                                                                                               |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `APP_SECRET_KEY`                  | 32-byte base64 master key: signs sessions/CSRF/preview/media tokens, encrypts stored secrets. Required in production. |
| `DATABASE_PATH`                   | SQLite file path                                                                                                      |
| `PORT`, `HOST`, `PUBLIC_BASE_URL` | HTTP binding and URLs shown in webhook docs                                                                           |
| `COOKIE_SECURE`                   | `1` behind HTTPS                                                                                                      |
| `WORKER_INLINE`                   | `1` runs the worker loop inside the web process (dev)                                                                 |

## Integration / provider status

| Capability                     | Provider                                  | Status                                                                                                                        |
| ------------------------------ | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Telephony                      | Simulator (`fake`)                        | Working, simulated only                                                                                                       |
| Telephony                      | Exotel (or other approved India provider) | **Not integrated.** Needs account, KYC, official webhook/media-stream spec, approved test number, launch approval             |
| Calendar                       | Fake calendar                             | Working, simulated; scenarios: normal, timeout, error, no slots                                                               |
| Messaging                      | WhatsApp                                  | **Not integrated**; the agent never promises messages                                                                         |
| Speech in production (ASR/TTS) | e.g. ElevenLabs                           | **Not integrated**; the official docs could not be reached from the build environment and no key was provided                 |
| Speech in rehearsal            | Browser Web Speech API                    | Working where the browser supports it (Chrome: recognition via Google). Labelled as a rehearsal aid, not the production voice |
| LLM                            | Deterministic test model                  | Working; rule-based, not a real LLM                                                                                           |
| Outbound webhooks              | Your HTTPS endpoints                      | Working: HMAC-signed, retries with backoff, dead-letter, redelivery, SSRF-guarded egress                                      |
| Developer API / MCP            | Built in                                  | Working: scoped, expiring, hashed API keys; request log; JSON-RPC MCP endpoint                                                |
| Custom HTTP actions            | Your HTTPS endpoints                      | Define and test (dry run, then explicit real request). Not invoked by the test model during calls                             |
| Payments                       | —                                         | **Not integrated**; top-up disabled                                                                                           |
| Malware scanning               | Dev-only EICAR check                      | Not production-grade; production refuses uploads                                                                              |

## Test results (this commit)

- Unit 23/23 · Integration 52/52 · Security 7/7 · Browser E2E 2/2 (desktop + mobile, a11y heuristics on every visited route, zero console errors)
- Coverage (unit + integration + security): 75.7% lines, 74.7% branches. UI page modules are exercised mainly by the E2E runs, which are not counted.

## Not implemented / not verified

- **Stack deviation**: the spec's Next.js + Postgres + Prisma baseline could not be installed in the offline build environment; P0 uses Node built-ins and SQLite. See `.kiro/specs/codify-voice-p0/design.md` for the migration path. No Postgres RLS yet.
- No live telephony, ASR, TTS, LLM, WhatsApp, CRM, calendar, payment or email provider. Password-reset and invite emails are not sent (invite links are shown once to the inviter).
- No real latency measurement (ASR→TTS); latency shown is server processing of the test model.
- Telugu replies are template-based and **need native-speaker review**; Hindi/Tamil/Kannada are accepted but not evaluated.
- Invoices and payments: gated. GST details are format-checked only, not verified with the GST network.
- MCP uses JSON-RPC over plain HTTP POST (no streaming/SSE); OAuth for MCP clients is not implemented (API keys only).
- Rate card is illustrative. GST, provider costs and margins are unverified.
- Regulatory review (TRAI, DPDP, recording rules, provider terms) has **not** been done. Controls exist but are not a compliance claim.
- In-memory rate limiter (single instance only). No visual-regression diffing (screenshots only). No Dockerfile.
