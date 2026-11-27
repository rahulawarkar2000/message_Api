# Multi-tenant Messaging API (Node.js + TypeScript + SQLite)

REST API for a simplified multi-tenant messaging platform. Providers send webhook events
(`SENT`, `DELIVERED`, `READ`, `FAILED`); the service is **idempotent**, **out-of-order safe**, and
**tenant isolated**. No frontend or real WhatsApp/Meta integration; webhooks are simulated with curl/tests.

Stack: Node 20+ (tested on 22), Express 5, better-sqlite3 (SQLite, WAL), zod, pino, vitest + supertest.

## Quick start

```bash
npm install
cp .env.example .env        # optional; all values are placeholders / defaults
npm run migrate             # creates ./data/app.db and applies migrations/*.sql
npm run dev                 # http://localhost:3000   (hot reload)
# or production style:
npm run build && npm start
```

> If `npm install` ever tries to compile better-sqlite3 (needs a C++ toolchain), the bundled `.npmrc` sets `ignore-scripts=true` so the prebuilt binary shipped inside the package is used.

Tests: `npm test`  (20 tests, each uses its own temp DB file). Type check: `npm run typecheck`.

Docker: `docker compose up --build` (DB lives on the `msgdata` volume).

Demo of every scenario (needs server running): `./scripts/demo.sh`. A Postman collection is in `postman_collection.json`.

Migrations are plain SQL in `migrations/`, tracked in a `schema_migrations` table. `npm run migrate` applies them;
the server also applies pending migrations on boot, so a fresh checkout works either way.

### Environment variables (`.env.example`)

| Var | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DATABASE_PATH` | `./data/app.db` | SQLite file |
| `LOG_LEVEL` | `info` | pino level |
| `WEBHOOK_SECRET` | unset | If set, webhook calls must send `x-webhook-secret` with this value |

## API

Success envelope: `{ "data": ... }`. Error envelope: `{ "error": { "code", "message", "details?", "requestId" } }`.
Every response carries `x-request-id` (an inbound valid `x-request-id` is reused as correlation id).

### `POST /api/v1/messages`  (header `x-tenant-id`)
```bash
curl -X POST localhost:3000/api/v1/messages -H 'content-type: application/json' -H 'x-tenant-id: tenant-a' \
  -d '{"tenantId":"tenant-a","conversationId":"conv-100","to":"+919876543210","text":"Your Order has shipped"}'
```
`201`:
```json
{ "data": { "id": "msg_7f0c…", "tenantId": "tenant-a", "conversationId": "conv-100", "to": "+919876543210",
  "text": "Your Order has shipped", "status": "QUEUED", "version": 0,
  "createdAt": "…", "updatedAt": "…",
  "timestamps": { "sentAt": null, "deliveredAt": null, "readAt": null, "failedAt": null } } }
```
Validation: `tenantId`/`conversationId` 1-64 chars `[A-Za-z0-9_-]`; `to` E.164; `text` non-blank, max 4096; unknown fields rejected;
body max 16 KB. Errors: `400 VALIDATION_ERROR | INVALID_JSON`, `401 TENANT_REQUIRED`, `403 TENANT_MISMATCH` (body `tenantId` ≠ header), `413`.

### `GET /api/v1/conversations/:conversationId/messages?limit=20&cursor=...`
Oldest first, stable order. `limit` 1-100 (default 20). Response:
```json
{ "data": [ /* messages */ ], "pagination": { "limit": 20, "nextCursor": "Mw" } }
```
`nextCursor` is `null` on the last page. Bad `limit`/`cursor` → `400`.

### `GET /api/v1/messages/:messageId`  (header `x-tenant-id`)
Returns the message (same shape as above). Another tenant's message → `404` (existence is not leaked).

### `POST /api/v1/webhooks/provider`
```bash
curl -X POST localhost:3000/api/v1/webhooks/provider -H 'content-type: application/json' \
  -d '{"eventId":"evt-001","messageId":"msg_…","status":"DELIVERED","occurredAt":"2026-10-16T08:30:00.000Z"}'
```
| Case | HTTP | Body |
|---|---|---|
| New event | `201` | `{data:{eventId,messageId,duplicate:false,outcome,messageStatus}}` |
| Repeated `eventId`, same payload | `200` | same, `duplicate:true`, original `outcome` |
| Repeated `eventId`, different payload | `409 EVENT_ID_CONFLICT` | |
| Invalid payload | `400 VALIDATION_ERROR` with per-field `details` | |
| Unknown `messageId` | `404 MESSAGE_NOT_FOUND` | nothing stored |
| Bad/missing secret (if configured) | `401` | |

`outcome` is `APPLIED`, `IGNORED_STALE` or `IGNORED_INVALID_TRANSITION`. Ignored events are still **recorded** (audit trail) and acknowledged.

### `GET /health`, `GET /metrics`
`/health` → `{status:"ok",database:"up",uptimeSeconds}` (503 + `database:"down"` if `SELECT 1` fails; no connection details exposed).
`/metrics` → in-process JSON counters (messages created, webhook outcomes, duplicates, 2xx/4xx/5xx).

## Schema (`migrations/001_init.sql`)

`messages(seq PK autoinc, id UNIQUE, tenant_id, conversation_id, recipient, text, status, version, created_at, updated_at, sent_at, delivered_at, read_at, failed_at)`
with index `(tenant_id, conversation_id, seq)`.
`webhook_events(event_id PK, message_id FK, status, occurred_at, received_at, outcome, payload_hash)` with index `(message_id, received_at)`.

## Status transition rules

Ladder: `QUEUED < SENT < DELIVERED < READ`, plus terminal `FAILED`.

1. Only forward moves on the ladder are applied; steps may be skipped (e.g. `QUEUED → DELIVERED` if `SENT` is delayed).
2. Same-or-lower rank = **stale**: recorded as `IGNORED_STALE`, status unchanged (READ never goes back to SENT).
   If the late event is `SENT`/`DELIVERED` and that timestamp is still empty, the timestamp is back-filled with its `occurredAt`.
3. `FAILED` is accepted from `QUEUED` or `SENT` only. After `DELIVERED`/`READ` it is `IGNORED_INVALID_TRANSITION`.
4. `FAILED` is terminal: anything afterwards is `IGNORED_INVALID_TRANSITION`.

Ordering is by **state rank, not by `occurredAt`**: provider clocks can skew, whereas the state machine is deterministic. `occurredAt` is stored and used for the per-status timestamps.

## Assumptions, trade-offs, limitations

- **Tenancy:** `x-tenant-id` stands in for an authenticated tenant (production: derive from JWT/API key, never trust a client header). Body `tenantId` must match it. Every read query filters by tenant.
  The webhook endpoint is provider-authenticated rather than tenant-authenticated: it looks up `messageId` globally (IDs are random UUIDs) and may be protected with `WEBHOOK_SECRET`. Real providers would sign payloads (HMAC) which should replace the static secret.
- **Synchronous processing:** the event row and message update are committed in **one transaction before the 2xx is returned**, so an acknowledged event is never lost and no in-process async work can be dropped on crash. Trade-off: webhook latency includes the DB write (a few ms on SQLite); there is no worker queue, retry/backoff or dead-letter table (stretch goal not implemented, see design note).
- **Unknown message:** `404` (nothing stored). Providers normally retry non-2xx, which also covers "event arrived before the message row was visible". A production variant could park such events in an `unmatched_events` table for later replay.
- **SQLite:** single-writer, single node. Fine for this exercise; see DESIGN.md for scaling.
- Messages are only persisted as `QUEUED`; actually sending them to a provider is out of scope.
- Message text and phone numbers are never logged; request logs contain ids, status codes and timings only.
- `/metrics` counters are per-process and reset on restart.

See **DESIGN.md** for idempotency, concurrency, tenant isolation and the high-throughput design.
