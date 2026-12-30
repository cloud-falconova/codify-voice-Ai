# Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[Server-rendered pages + app.js]
  end
  subgraph Web["Web process (src/main.ts)"]
    HTTP[HTTP pipeline<br/>CSP · sessions · CSRF · rate limits]
    PAGES[Page handlers]
    API[JSON API /api/*]
    HOOKS[Webhooks<br/>/api/webhooks/telephony/:provider<br/>/api/webhooks/sources/:id]
    DOMAIN[Domain services<br/>agents · validation · previews · knowledge<br/>rehearsals · inbound · instant · billing<br/>consent · metrics · exports · privacy]
  end
  subgraph Worker["Worker (src/worker-main.ts)"]
    W[DB queue: knowledge indexing,<br/>call-job dispatch, stale-lease sweep, retention]
  end
  subgraph Media["Simulated media plane"]
    ENGINE[Turn engine + deterministic test model]
    TOOLS[Policy-checked tool executor]
  end
  subgraph Adapters
    TEL[FakeTelephony]
    CAL[FakeCalendar]
    MSG[Messaging: unconfigured]
    SCAN[Dev scanner]
  end
  DB[(SQLite: migrations, append-only ledger/versions,<br/>FTS5 knowledge, encrypted secrets)]

  UI --> HTTP --> PAGES --> DOMAIN
  HTTP --> API --> DOMAIN
  HTTP --> HOOKS --> DOMAIN
  DOMAIN --> DB
  W --> DOMAIN
  DOMAIN -->|immutable version snapshot + scoped media token| ENGINE
  ENGINE --> TOOLS --> CAL
  TOOLS --> MSG
  W --> TEL
  DOMAIN --> SCAN
```

## Inbound simulated call

```mermaid
sequenceDiagram
  participant S as Simulator (UI/API)
  participant H as Telephony webhook handler
  participant D as DB
  participant M as Media sim (engine)
  S->>H: call.ringing (HMAC-signed, timestamp)
  H->>D: INSERT call_event (unique provider_event_id)
  H->>D: route → active version, hours, lease, reservation, session(ringing)
  S->>H: call.answered
  H->>D: advance → answered (forward-only)
  S->>M: run with pinned snapshot + media token
  M->>D: append turns (token-checked), tool executions
  S->>H: call.completed (duration)
  H->>D: tx: charge once (unique entry_key), outcome, callback, release lease+reservation, finalized
  Note over H,D: duplicates hit unique keys; late events cannot regress state
```

## Principles

- One domain layer for UI, API, worker and (later) MCP — same tenant, RBAC, consent, idempotency, billing and audit rules.
- org_id from verified membership only; generic 404 for missing or foreign ids.
- Webhook receipt persisted before processing; deduplicated by external id.
- Side effects use idempotency keys; uncertain outcomes are reconciled, never blindly retried.
- Money in integer paise; ledger and versions are append-only (DB triggers).
- The media plane never queries other tenants; it receives a snapshot and a token scoped to one session.
