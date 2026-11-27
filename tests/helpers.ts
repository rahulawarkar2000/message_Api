import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import request from 'supertest';
import { createApp } from '../src/app';
import { openDb, runMigrations } from '../src/db';

export function makeApp(opts: { file?: string; webhookSecret?: string } = {}) {
  const file = opts.file ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'msgapi-')), 'test.db');
  const db = openDb(file);
  runMigrations(db);
  const app = createApp({ db, logger: pino({ level: 'silent' }), webhookSecret: opts.webhookSecret });
  return { app, db, file };
}

export async function createMessage(app: any, tenant = 'tenant-a', conversationId = 'conv-1', text = 'Your order has shipped') {
  const res = await request(app)
    .post('/api/v1/messages')
    .set('x-tenant-id', tenant)
    .send({ tenantId: tenant, conversationId, to: '+919876543210', text });
  return res;
}

let n = 0;
export const hook = (app: any, messageId: string, status: string, occurredAt = '2026-10-16T08:30:00.000Z', eventId = `evt-${++n}-${Math.random()}`) =>
  request(app).post('/api/v1/webhooks/provider').send({ eventId, messageId, status, occurredAt });
