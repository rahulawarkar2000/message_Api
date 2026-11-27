import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createMessage, makeApp } from './helpers';

describe('POST /api/v1/messages', () => {
  it('creates a QUEUED message and returns it', async () => {
    const { app } = makeApp();
    const res = await createMessage(app);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ tenantId: 'tenant-a', conversationId: 'conv-1', status: 'QUEUED', to: '+919876543210' });
    expect(res.body.data.id).toMatch(/^msg_/);
  });

  it('rejects invalid payloads with 400 and field details', async () => {
    const { app } = makeApp();
    const res = await request(app).post('/api/v1/messages').set('x-tenant-id', 'tenant-a')
      .send({ tenantId: 'tenant-a', conversationId: 'c', to: '12345', text: '   ' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.map((d: any) => d.field).sort()).toEqual(['text', 'to']);
  });

  it('rejects over-long text and malformed JSON', async () => {
    const { app } = makeApp();
    const long = await createMessage(app, 'tenant-a', 'c', 'x'.repeat(4097));
    expect(long.status).toBe(400);
    const bad = await request(app).post('/api/v1/messages').set('x-tenant-id', 'tenant-a')
      .set('content-type', 'application/json').send('{not json');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');
  });

  it('requires x-tenant-id (401) and rejects a body tenantId that differs from it (403)', async () => {
    const { app } = makeApp();
    const none = await request(app).post('/api/v1/messages').send({ tenantId: 'tenant-a', conversationId: 'c', to: '+919876543210', text: 'hi' });
    expect(none.status).toBe(401);
    const mismatch = await request(app).post('/api/v1/messages').set('x-tenant-id', 'tenant-b')
      .send({ tenantId: 'tenant-a', conversationId: 'c', to: '+919876543210', text: 'hi' });
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.error.code).toBe('TENANT_MISMATCH');
  });
});

describe('GET /api/v1/messages/:id', () => {
  it('returns the message for its tenant and 404 for another tenant', async () => {
    const { app } = makeApp();
    const id = (await createMessage(app)).body.data.id;
    const ok = await request(app).get(`/api/v1/messages/${id}`).set('x-tenant-id', 'tenant-a');
    expect(ok.status).toBe(200);
    expect(ok.body.data.timestamps).toEqual({ sentAt: null, deliveredAt: null, readAt: null, failedAt: null });
    const other = await request(app).get(`/api/v1/messages/${id}`).set('x-tenant-id', 'tenant-b');
    expect(other.status).toBe(404);
    const missing = await request(app).get('/api/v1/messages/nope').set('x-tenant-id', 'tenant-a');
    expect(missing.status).toBe(404);
  });
});

describe('GET /api/v1/conversations/:id/messages', () => {
  it('paginates in stable chronological order without gaps or duplicates', async () => {
    const { app } = makeApp();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await createMessage(app, 'tenant-a', 'conv-1', `m${i}`)).body.data.id);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const res = await request(app).get('/api/v1/conversations/conv-1/messages').query({ limit: 2, ...(cursor ? { cursor } : {}) }).set('x-tenant-id', 'tenant-a');
      expect(res.status).toBe(200);
      seen.push(...res.body.data.map((m: any) => m.id));
      cursor = res.body.pagination.nextCursor ?? undefined;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(ids);
  });

  it('is tenant isolated and only returns the requested conversation', async () => {
    const { app } = makeApp();
    await createMessage(app, 'tenant-a', 'conv-1');
    await createMessage(app, 'tenant-b', 'conv-1');
    await createMessage(app, 'tenant-a', 'conv-2');
    const res = await request(app).get('/api/v1/conversations/conv-1/messages').set('x-tenant-id', 'tenant-a');
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].tenantId).toBe('tenant-a');
  });

  it('rejects bad limit and bad cursor with 400', async () => {
    const { app } = makeApp();
    const a = await request(app).get('/api/v1/conversations/c/messages?limit=0').set('x-tenant-id', 'tenant-a');
    const b = await request(app).get('/api/v1/conversations/c/messages?cursor=!!!').set('x-tenant-id', 'tenant-a');
    expect(a.status).toBe(400);
    expect(b.status).toBe(400);
    expect(b.body.error.code).toBe('INVALID_CURSOR');
  });
});

describe('persistence & health', () => {
  it('messages survive a "restart" (new app/db handle on the same file)', async () => {
    const first = makeApp();
    const id = (await createMessage(first.app)).body.data.id;
    first.db.close();
    const second = makeApp({ file: first.file });
    const res = await request(second.app).get(`/api/v1/messages/${id}`).set('x-tenant-id', 'tenant-a');
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(id);
  });

  it('GET /health reports database status', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', database: 'up' });
  });
});
