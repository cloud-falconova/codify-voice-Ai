# Runbook (P0 simulation build)

## Deploy (single host)

1. Node 24+. Set `APP_SECRET_KEY` (32 random bytes base64) from a secrets manager, `COOKIE_SECURE=1` behind TLS, `WORKER_INLINE=0`.
2. `npm ci --omit=dev` (no runtime deps) · `npm run migrate`.
3. Run `npm start` (web) and `npm run worker` (worker) under a supervisor (systemd/PM2). Health: `GET /healthz`, readiness: `GET /readyz`.
4. Keep the database file on persistent, encrypted storage. One web instance only while rate limiting is in-memory.

## Backup and recovery

- SQLite in WAL mode: back up with `sqlite3 data/codify.db ".backup 'backup-$(date +%F).db'"` (or stop the processes and copy `codify.db`, `-wal`, `-shm`). Schedule daily; keep 14 days; test restore monthly.
- Restore: stop web+worker, replace the file, start, check `/readyz`, spot-check latest ledger entries.
- `APP_SECRET_KEY` must be backed up separately: without it stored provider/source secrets cannot be decrypted and all sessions are invalid.
- Deleted data can survive in backups until they expire; document this in deletion-request responses.

## Incident: suspected duplicate or wrong charge

1. Find the session in Conversations → drawer → Usage. Each call has at most one `call:<session>:final` ledger entry (DB-unique).
2. Compare `usage_events` and `ledger_entries` for the session id; check `call_events` for duplicates/late events (`processing_result`).
3. Correct with **Billing → Record an adjustment** (owner): a new immutable entry with a reason. Never edit ledger rows (triggers block it).

## Incident: calls not answering

- Inbound → Overview lists every reason per route (route off, agent paused/unpublished, connector not verified, balance, hours).
- Check Settings → Connections (simulator status) and Billing (available balance, hard limit).

## Incident: stuck instant calls

- Queue tab: `blocked` shows the reason. `failed` with "needs operator review" means a dial outcome was uncertain; verify with the provider before retrying.
- Support → dead-letter jobs → Requeue (idempotent handlers).

## Secret rotation

- Settings → Connections → Rotate secret (simulator) and Instant → Sources → Rotate secret. Old secrets stop working immediately; update senders.
- Rotating `APP_SECRET_KEY` requires re-encrypting `secrets` rows (not automated in P0) and invalidates sessions.

## Before any live launch (not done)

Professional review of TRAI commercial-communication/consent rules, DPDP Act obligations, recording rules, provider terms, GST; verified provider integration from official docs; approved test number; controlled pilot with measured latency and costs.
