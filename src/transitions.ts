export const MESSAGE_STATUSES = ['QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED'] as const;
export const PROVIDER_STATUSES = ['SENT', 'DELIVERED', 'READ', 'FAILED'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];
export type ProviderStatus = (typeof PROVIDER_STATUSES)[number];
export type Decision = 'APPLY' | 'STALE' | 'INVALID';

const RANK: Record<Exclude<MessageStatus, 'FAILED'>, number> = { QUEUED: 0, SENT: 1, DELIVERED: 2, READ: 3 };


export function decide(current: MessageStatus, incoming: ProviderStatus): Decision {
  if (current === 'FAILED') return 'INVALID';
  if (incoming === 'FAILED') return current === 'QUEUED' || current === 'SENT' ? 'APPLY' : 'INVALID';
  return RANK[incoming] > RANK[current] ? 'APPLY' : 'STALE';
}
