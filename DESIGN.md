# Design note

## Idempotency
`webhook_events.event_id` is the primary key. The handler runs in a single `BEGIN IMMEDIATE` transaction:
look up `event_id` → if present, return the stored outcome with `duplicate:true` and change nothing; otherwise decide the transition,
update the message, insert the event row, commit. Because SQLite serialises writers, ten concurrent deliveries of one `eventId`
yield exactly one `201` and nine `200`s (covered by a test). A stored `payload_hash` (sha256 of messageId+status+occurredAt) distinguishes a true retry
from a buggy provider reusing an id for different content (`409`). Even without the pre-check, the PK would make a second insert fail rather than double-apply.

## Status transitions & out-of-order events
Deterministic state machine in `src/transitions.ts` (`decide()`), documented in the README and unit-tested as a truth table.
Rank-based rather than timestamp-based so clock skew cannot corrupt state. Ignored events are recorded with their outcome for debugging/audit.

## Concurrency
Two layers: (1) the immediate transaction serialises all webhook writes; (2) the `UPDATE ... WHERE id=? AND version=?` optimistic check
fails loudly (`409 CONCURRENT_UPDATE`) if anything else ever modifies the row between read and write (e.g. after moving to a database
with weaker isolation or adding another writer), so lost updates are impossible rather than silent.

## Tenant isolation
Every message query includes `tenant_id` in its WHERE clause (index `(tenant_id, conversation_id, seq)`), cross-tenant reads return `404`
(no existence oracle), the body `tenantId` must equal the authenticated tenant, and tenant is validated at the edge.
Production: tenant from a verified token; consider Postgres row-level security as defence in depth, or per-tenant schemas/DBs for stricter isolation.

## Pagination
Cursor = opaque base64 of the last returned `seq` (autoincrement). Keyset (`seq > ?`) rather than OFFSET, so inserts during paging never
cause skips or duplicates and the cost is constant. Timestamps are not used as the sort key because they can collide.

## Durability / acknowledgement
Success is returned only after COMMIT (WAL mode). No in-process fire-and-forget work exists, so a crash cannot lose an acknowledged event.

## Observability
pino JSON logs with a per-request correlation id (`x-request-id`), no bodies, no phone numbers, no message text; redaction of sensitive keys as a backstop. `/metrics` exposes counters.

## At high throughput (what changes)
- **Ingress:** the webhook handler becomes a thin, stateless validator that verifies the signature, writes the raw event to a broker
  (Kafka/SQS/Pub/Sub) and returns 2xx once the broker acknowledges. Idempotency moves to the consumer.
- **Workers:** consumers partitioned by `messageId` (or tenant+message) so events for one message are processed in order by one worker;
  retries with exponential backoff + jitter; poison events go to a dead-letter queue with alerting and replay tooling.
- **Storage:** PostgreSQL (partitioned by tenant/time) or a distributed store (DynamoDB/Cassandra/CockroachDB). Idempotency key = unique
  constraint / conditional write (`INSERT ... ON CONFLICT DO NOTHING`); status change via conditional update (`WHERE status_rank < :new`) or optimistic version.
  Read replicas serve conversation history.
- **Dedup retention:** keep event ids for the provider's maximum retry window, then archive.
- **Unmatched events:** park in a holding table/queue and replay when the message appears.
- **Metrics:** Prometheus/OpenTelemetry for ingest rate, outcome ratios, consumer lag, DLQ depth; trace ids propagated from `x-request-id`.
