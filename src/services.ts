import crypto from 'node:crypto';
import type { Db } from './db';
import { HttpError } from './errors';
import { decide, type MessageStatus, type ProviderStatus } from './transitions';
import { decodeCursor, encodeCursor } from './validation';

interface MessageRow {
  seq: number; id: string; tenant_id: string; conversation_id: string; recipient: string; text: string;
  status: MessageStatus; version: number; created_at: string; updated_at: string;
  sent_at: string | null; delivered_at: string | null; read_at: string | null; failed_at: string | null;
}

export function toDto(r: MessageRow) {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    conversationId: r.conversation_id,
    to: r.recipient,
    text: r.text,
    status: r.status,
    version: r.version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    timestamps: { sentAt: r.sent_at, deliveredAt: r.delivered_at, readAt: r.read_at, failedAt: r.failed_at },
  };
}

export class MessageService {
  constructor(private db: Db) {}

  create(input: { tenantId: string; conversationId: string; to: string; text: string }) {
    const id = `msg_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO messages (id, tenant_id, conversation_id, recipient, text, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'QUEUED', ?, ?)`,
      )
      .run(id, input.tenantId, input.conversationId, input.to, input.text, now, now);
    return this.getById(input.tenantId, id)!;
  }

  getById(tenantId: string, id: string) {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ? AND tenant_id = ?').get(id, tenantId) as MessageRow | undefined;
    return row ? toDto(row) : null;
  }

  list(tenantId: string, conversationId: string, limit: number, cursor?: string) {
    let after = 0;
    if (cursor !== undefined) {
      const decoded = decodeCursor(cursor);
      if (decoded === null) throw new HttpError(400, 'INVALID_CURSOR', 'cursor is not valid');
      after = decoded;
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE tenant_id = ? AND conversation_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(tenantId, conversationId, after, limit + 1) as MessageRow[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      items: page.map(toDto),
      nextCursor: hasMore ? encodeCursor(page[page.length - 1].seq) : null,
    };
  }
}

export type WebhookInput = { eventId: string; messageId: string; status: ProviderStatus; occurredAt: string };
export type WebhookResult = {
  eventId: string;
  messageId: string;
  duplicate: boolean;
  outcome: 'APPLIED' | 'IGNORED_STALE' | 'IGNORED_INVALID_TRANSITION';
  messageStatus: MessageStatus;
};

const TS_COLUMN = { SENT: 'sent_at', DELIVERED: 'delivered_at', READ: 'read_at', FAILED: 'failed_at' } as const;

export class WebhookService {
  constructor(private db: Db) {}

  
  handle(input: WebhookInput): { result: WebhookResult; created: boolean } {
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify([input.messageId, input.status, input.occurredAt]))
      .digest('hex');

    const tx = this.db.transaction((): { result: WebhookResult; created: boolean } => {
      const existing = this.db.prepare('SELECT * FROM webhook_events WHERE event_id = ?').get(input.eventId) as any;
      if (existing) {
        if (existing.payload_hash !== hash) {
          throw new HttpError(409, 'EVENT_ID_CONFLICT', 'eventId was already used with a different payload');
        }
        const m = this.db.prepare('SELECT status FROM messages WHERE id = ?').get(existing.message_id) as any;
        return {
          created: false,
          result: {
            eventId: existing.event_id, messageId: existing.message_id, duplicate: true,
            outcome: existing.outcome, messageStatus: m.status,
          },
        };
      }

      const msg = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(input.messageId) as MessageRow | undefined;
      if (!msg) throw new HttpError(404, 'MESSAGE_NOT_FOUND', 'No message with this messageId');

      const decision = decide(msg.status, input.status);
      const now = new Date().toISOString();
      let outcome: WebhookResult['outcome'];
      let newStatus = msg.status;

      if (decision === 'APPLY') {
        outcome = 'APPLIED';
        newStatus = input.status;
        const col = TS_COLUMN[input.status];
        const r = this.db
          .prepare(`UPDATE messages SET status = ?, ${col} = ?, updated_at = ?, version = version + 1 WHERE id = ? AND version = ?`)
          .run(newStatus, input.occurredAt, now, msg.id, msg.version);
        if (r.changes !== 1) throw new HttpError(409, 'CONCURRENT_UPDATE', 'Message was modified concurrently, retry');
      } else {
        outcome = decision === 'STALE' ? 'IGNORED_STALE' : 'IGNORED_INVALID_TRANSITION';

        if (decision === 'STALE' && input.status !== 'FAILED') {
          const col = TS_COLUMN[input.status];
          if (msg[col] === null) {
            this.db.prepare(`UPDATE messages SET ${col} = ?, updated_at = ?, version = version + 1 WHERE id = ? AND version = ?`)
              .run(input.occurredAt, now, msg.id, msg.version);
          }
        }
      }

      this.db
        .prepare(
          `INSERT INTO webhook_events (event_id, message_id, status, occurred_at, received_at, outcome, payload_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.eventId, input.messageId, input.status, input.occurredAt, now, outcome, hash);

      return {
        created: true,
        result: { eventId: input.eventId, messageId: input.messageId, duplicate: false, outcome, messageStatus: newStatus },
      };
    });
    return tx.immediate();
  }
}
