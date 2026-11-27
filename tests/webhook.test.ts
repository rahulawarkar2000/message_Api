import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { decide } from '../src/transitions';
import { createMessage, hook, makeApp } from './helpers';

const getMsg = (app: any, id: string) => request(app).get(`/api/v1/messages/${id}`).set('x-tenant-id', 'tenant-a').then((r) => r.body.data);

describe('webhook happy path', () => {
  it('applies SENT -> DELIVERED -> READ and records timestamps', async () => {
    const { app } = makeApp();
    const id = (await createMessage(app)).body.data.id;
    for (const [s, t] of [['SENT', '2026-10-16T08:00:00.000Z'], ['DELIVERED', '2026-10-16T08:30:00.000Z'], ['READ', '2026-10-16T09:00:00.000Z']]) {
      const r = await hook(app, id, s, t);
      expect(r.status).toBe(201);
      expect(r.body.data).toMatchObject({ outcome: 'APPLIED', duplicate: false, messageStatus: s });
    }
    const m = await getMsg(app, id);
    expect(m.status).toBe('READ');
    expect(m.timestamps).toMatchObject({ sentAt: '2026-10-16T08:00:00.000Z', deliveredAt: '2026-10-16T08:30:00.000Z', readAt: '2026-10-16T09:00:00.000Z' });
  });
});

describe('idempotency', () => {
  it('repeated eventId creates one record and has no second effect', async () => {
    const { app, db } = makeApp();
    const id = (await createMessage(app)).body.data.id;
    const first = await hook(app, id, 'SENT', undefined, 'evt-dup');
    const again = await hook(app, id, 'SENT', undefined, 'evt-dup');
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ duplicate: true, outcome: 'APPLIED' });
    expect((db.prepare('SELECT COUNT(*) c FROM webhook_events').get() as any).c).toBe(1);
    expect((await getMsg(app, id)).version).toBe(1); // applied exactly once
  });

  it('same eventId with a different payload is a 409 conflict', async () => {
    const { app } = makeApp();
    const id = (await createMessage(app)).body.data.id;
    await hook(app, id, 'SENT', undefined, 'evt-x');
    const res = await hook(app, id, 'DELIVERED', undefined, 'evt-x');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EVENT_ID_CONFLICT');
  });

  it('concurrent duplicate deliveries are applied once', async () => {
    const { app, db } = makeApp();
    const id = (await createMessage(app)).body.data.id;
    const results = await Promise.all(Array.from({ length: 10 }, () => hook(app, id, 'DELIVERED', undefined, 'evt-race')));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(9);
    expect((db.prepare('SELECT COUNT(*) c FROM webhook_events').get() as any).c).toBe(1);
  });
});

describe('out-of-order handling', () => {
  it('a late SENT after READ does not move the message backwards (but backfills sentAt)', async () => {
    const { app } = makeApp();
    const id = (await createMessage(app)).body.data.id;
    await hook(app, id, 'READ', '2026-10-16T09:00:00.000Z');
    const late = await hook(app, id, 'SENT', '2026-10-16T08:00:00.000Z');
    expect(late.status).toBe(201);
    expect(late.body.data).toMatchObject({ outcome: 'IGNORED_STALE', messageStatus: 'READ' });
    const m = await getMsg(app, id);
    expect(m.status).toBe('READ');
    expect(m.timestamps.sentAt).toBe('2026-10-16T08:00:00.000Z');
  });

  it('FAILED after DELIVERED is rejected as an invalid transition; FAILED is terminal', async () => {
    const { app } = makeApp();
    const a = (await createMessage(app)).body.data.id;
    await hook(app, a, 'DELIVERED');
    const f = await hook(app, a, 'FAILED');
    expect(f.body.data).toMatchObject({ outcome: 'IGNORED_INVALID_TRANSITION', messageStatus: 'DELIVERED' });

    const b = (await createMessage(app)).body.data.id;
    await hook(app, b, 'FAILED');
    const after = await hook(app, b, 'READ');
    expect(after.body.data).toMatchObject({ outcome: 'IGNORED_INVALID_TRANSITION', messageStatus: 'FAILED' });
  });

  it('decide() truth table', () => {
    expect(decide('QUEUED', 'DELIVERED')).toBe('APPLY');
    expect(decide('SENT', 'SENT')).toBe('STALE');
    expect(decide('READ', 'DELIVERED')).toBe('STALE');
    expect(decide('QUEUED', 'FAILED')).toBe('APPLY');
    expect(decide('SENT', 'FAILED')).toBe('APPLY');
    expect(decide('READ', 'FAILED')).toBe('INVALID');
    expect(decide('FAILED', 'SENT')).toBe('INVALID');
  });
});

describe('webhook validation & unknown messages', () => {
  it('returns 400 for invalid payloads', async () => {
    const { app } = makeApp();
    const bad = [
      {},
      { eventId: 'e', messageId: 'm', status: 'BOGUS', occurredAt: '2026-10-16T08:30:00.000Z' },
      { eventId: 'e', messageId: 'm', status: 'SENT', occurredAt: 'yesterday' },
      { eventId: '', messageId: 'm', status: 'SENT', occurredAt: '2026-10-16T08:30:00.000Z' },
    ];
    for (const body of bad) {
      const r = await request(app).post('/api/v1/webhooks/provider').send(body);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('returns 404 for an unknown messageId and persists nothing', async () => {
    const { app, db } = makeApp();
    const r = await hook(app, 'msg-does-not-exist', 'SENT');
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('MESSAGE_NOT_FOUND');
    expect((db.prepare('SELECT COUNT(*) c FROM webhook_events').get() as any).c).toBe(0);
  });

  it('enforces the optional shared secret when configured', async () => {
    const { app } = makeApp({ webhookSecret: 'placeholder-secret' });
    const id = (await createMessage(app)).body.data.id;
    const payload = { eventId: 'e1', messageId: id, status: 'SENT', occurredAt: '2026-10-16T08:30:00.000Z' };
    expect((await request(app).post('/api/v1/webhooks/provider').send(payload)).status).toBe(401);
    expect((await request(app).post('/api/v1/webhooks/provider').set('x-webhook-secret', 'placeholder-secret').send(payload)).status).toBe(201);
  });
});
