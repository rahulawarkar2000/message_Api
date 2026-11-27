import { z } from 'zod';
import { PROVIDER_STATUSES } from './transitions';

const ident = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'must be 1-64 chars of letters, digits, "_" or "-"');

export const TENANT_ID = ident;
export const CONVERSATION_ID = ident;

export const createMessageSchema = z
  .object({
    tenantId: ident,
    conversationId: ident,
    to: z.string().regex(/^\+[1-9]\d{6,14}$/, 'must be an E.164 phone number, e.g. +919876543210'),
    text: z.string().refine((s) => s.trim().length > 0, 'must not be blank').pipe(z.string().max(4096)),
  })
  .strict();

export const webhookSchema = z
  .object({
    eventId: z.string().min(1).max(128),
    messageId: z.string().min(1).max(64),
    status: z.enum(PROVIDER_STATUSES),
    occurredAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(64).optional(),
});

export function encodeCursor(seq: number): string {
  return Buffer.from(String(seq)).toString('base64url');
}
export function decodeCursor(cursor: string): number | null {
  const s = Buffer.from(cursor, 'base64url').toString('utf8');
  return /^\d{1,15}$/.test(s) ? Number(s) : null;
}
