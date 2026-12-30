# ADR 0004: Celery on Redis, with a Postgres transactional outbox as the source of truth

Status: proposed (per 30 Dec clarification)

**Context.** The spec prefers a durable DB-backed queue; the clarification specifies Redis + Celery. Redis alone can lose messages on failover, and Celery's Redis transport redelivers based on a visibility timeout.

**Decision.** Business transactions write `outbox_events`. A beat-scheduled relay publishes them to Celery with the outbox id as the task id. Tasks are idempotent on that id and on domain keys (ledger entry key, provider idempotency key). `acks_late` and `task_reject_on_worker_lost` are on; retries are bounded with backoff; exhausted tasks land in a dead-letter table with operator requeue. Queues are split (`dispatch`, `delivery`, `ingest`, `maintenance`) with separate worker pools.

**Validation required (cannot be done in the build sandbox).** Visibility-timeout and long-running task behaviour must be confirmed against the current Celery documentation and exercised in CI with worker kill tests.

**Consequences.** At-least-once delivery with logical exactly-once side effects; a lost Redis message is re-published from the outbox.
