import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Logger } from 'pino';
import type { Db } from './db';
import { HttpError } from './errors';
import { Metrics } from './metrics';
import { MessageService, WebhookService } from './services';
import { CONVERSATION_ID, TENANT_ID, createMessageSchema, listQuerySchema, webhookSchema } from './validation';
import type { ZodError } from 'zod';

declare module 'express-serve-static-core' {
  interface Request {
    id: string;
    log: Logger;
    tenantId?: string;
  }
}

export interface AppDeps {
  db: Db;
  logger: Logger;
  webhookSecret?: string;
}

const zodDetails = (e: ZodError) => e.issues.map((i) => ({ field: i.path.join('.') || '(body)', message: i.message }));

function parse<T>(schema: { safeParse(v: unknown): any }, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request', zodDetails(r.error));
  return r.data as T;
}

export function createApp({ db, logger, webhookSecret }: AppDeps) {
  const app = express();
  const messages = new MessageService(db);
  const webhooks = new WebhookService(db);
  const metrics = new Metrics();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  app.use((req, res, next) => {
    const inbound = req.header('x-request-id');
    req.id = inbound && /^[A-Za-z0-9._-]{1,64}$/.test(inbound) ? inbound : crypto.randomUUID();
    res.setHeader('x-request-id', req.id);
    req.log = logger.child({ requestId: req.id });
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      metrics.inc(`http_responses_${Math.floor(res.statusCode / 100)}xx`);
      req.log.info(
        { method: req.method, path: req.path, status: res.statusCode, tenantId: req.tenantId, durationMs: Number(process.hrtime.bigint() - start) / 1e6 },
        'request completed',
      );
    });
    next();
  });

  
  const requireTenant = (req: Request, _res: Response, next: NextFunction) => {
    const raw = req.header('x-tenant-id');
    if (!raw) throw new HttpError(401, 'TENANT_REQUIRED', 'x-tenant-id header is required');
    const r = TENANT_ID.safeParse(raw);
    if (!r.success) throw new HttpError(400, 'INVALID_TENANT_ID', 'x-tenant-id is malformed');
    req.tenantId = r.data;
    next();
  };

  app.get('/health', (_req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.json({ status: 'ok', database: 'up', uptimeSeconds: Math.round(process.uptime()) });
    } catch {
      res.status(503).json({ status: 'degraded', database: 'down' });
    }
  });

  app.get('/metrics', (_req, res) => {
    res.json(metrics.snapshot());
  });

  app.post('/api/v1/messages', requireTenant, (req, res) => {
    const body = parse<{ tenantId: string; conversationId: string; to: string; text: string }>(createMessageSchema, req.body);
    if (body.tenantId !== req.tenantId) {
      throw new HttpError(403, 'TENANT_MISMATCH', 'tenantId in body does not match authenticated tenant');
    }
    const message = messages.create(body);
    metrics.inc('messages_created');
    req.log.info({ messageId: message.id, conversationId: message.conversationId }, 'message created');
    res.status(201).json({ data: message });
  });

  app.get('/api/v1/conversations/:conversationId/messages', requireTenant, (req, res) => {
    const conversationId = parse<string>(CONVERSATION_ID, req.params.conversationId);
    const q = parse<{ limit: number; cursor?: string }>(listQuerySchema, req.query);
    const page = messages.list(req.tenantId!, conversationId, q.limit, q.cursor);
    res.json({ data: page.items, pagination: { limit: q.limit, nextCursor: page.nextCursor } });
  });

  app.get('/api/v1/messages/:messageId', requireTenant, (req, res) => {
    const message = messages.getById(req.tenantId!, String(req.params.messageId));
    if (!message) throw new HttpError(404, 'MESSAGE_NOT_FOUND', 'Message not found');
    res.json({ data: message });
  });

  app.post('/api/v1/webhooks/provider', (req, res) => {
    if (webhookSecret) {
      const given = Buffer.from(req.header('x-webhook-secret') ?? '');
      const want = Buffer.from(webhookSecret);
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
        throw new HttpError(401, 'INVALID_WEBHOOK_SECRET', 'Invalid or missing x-webhook-secret');
      }
    }
    const body = parse<{ eventId: string; messageId: string; status: any; occurredAt: string }>(webhookSchema, req.body);
    let out;
    try {
      out = webhooks.handle(body);
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) metrics.inc('webhook_unknown_message');
      throw e;
    }
    metrics.inc(out.created ? `webhook_${out.result.outcome.toLowerCase()}` : 'webhook_duplicate');
    req.log.info(
      { eventId: body.eventId, messageId: body.messageId, status: body.status, outcome: out.result.outcome, duplicate: out.result.duplicate },
      'webhook processed',
    );
    res.status(out.created ? 201 : 200).json({ data: out.result });
  });

  app.use((_req, _res, next) => next(new HttpError(404, 'ROUTE_NOT_FOUND', 'Route not found')));

  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    let status = 500, code = 'INTERNAL_ERROR', message = 'Internal server error', details: unknown;
    if (err instanceof HttpError) {
      ({ status, code, message, details } = err);
    } else if (err?.type === 'entity.parse.failed') {
      status = 400; code = 'INVALID_JSON'; message = 'Request body is not valid JSON';
    } else if (err?.type === 'entity.too.large') {
      status = 413; code = 'PAYLOAD_TOO_LARGE'; message = 'Request body too large';
    }
    if (status >= 500) req.log.error({ err: { name: err?.name, message: err?.message, stack: err?.stack } }, 'unhandled error');
    res.status(status).json({ error: { code, message, details, requestId: req.id } });
  });

  return app;
}
