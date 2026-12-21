import type { GenericWebhookPayload } from './schema';

export type DunningStatus =
  | 'healthy'
  | 'past_due'
  | 'recovering'
  | 'canceled'
  | 'refunded';

export type WebhookEventType = GenericWebhookPayload['event_type'];

export interface DunningEventRecord {
  eventType: WebhookEventType;
  occurredAt: string; // ISO 8601
  sequence?: number;
}

export type TransitionReason =
  | 'applied'
  | 'stale_sequence'
  | 'stale_timestamp'
  | 'invalid_timestamp'
  | 'terminal_state_protected'
  | 'tie_breaker_protected';

export interface TransitionDecision {
  accept: boolean;
  nextStatus: DunningStatus;
  reason: TransitionReason;
}

const TERMINAL_STATUSES = new Set<DunningStatus>(['canceled', 'refunded']);

const EVENT_PRIORITY: Record<WebhookEventType, number> = {
  'payment.failed': 1,
  'subscription.past_due': 1,
  'payment_method.updated': 2,
  'payment.succeeded': 3,
  'payment.refunded': 4,
  'subscription.canceled': 4,
};

const STATUS_BY_EVENT: Record<WebhookEventType, DunningStatus> = {
  'payment.succeeded': 'healthy',
  'payment_method.updated': 'recovering',
  'payment.failed': 'past_due',
  'subscription.past_due': 'past_due',
  'subscription.canceled': 'canceled',
  'payment.refunded': 'refunded',
};

/**
 * Guards dunning state transitions against out-of-order webhook deliveries,
 * malformed timestamps, and regressions out of terminal states.
 */
export function resolveDunningTransition(
  currentStatus: DunningStatus,
  lastApplied: DunningEventRecord | null,
  incoming: DunningEventRecord
): TransitionDecision {
  const incomingMs = Date.parse(incoming.occurredAt);
  if (!Number.isFinite(incomingMs)) {
    return {
      accept: false,
      nextStatus: currentStatus,
      reason: 'invalid_timestamp',
    };
  }

  if (lastApplied) {
    if (
      incoming.sequence !== undefined &&
      lastApplied.sequence !== undefined &&
      incoming.sequence < lastApplied.sequence
    ) {
      return {
        accept: false,
        nextStatus: currentStatus,
        reason: 'stale_sequence',
      };
    }

    const lastMs = Date.parse(lastApplied.occurredAt);
    if (Number.isFinite(lastMs)) {
      if (incomingMs < lastMs) {
        return {
          accept: false,
          nextStatus: currentStatus,
          reason: 'stale_timestamp',
        };
      }

      if (
        incomingMs === lastMs &&
        EVENT_PRIORITY[incoming.eventType] < EVENT_PRIORITY[lastApplied.eventType]
      ) {
        return {
          accept: false,
          nextStatus: currentStatus,
          reason: 'tie_breaker_protected',
        };
      }
    }
  }

  // Protect terminal states from non-recovery regressions unless explicitly canceled/refunded again
  if (
    TERMINAL_STATUSES.has(currentStatus) &&
    incoming.eventType !== 'subscription.canceled' &&
    incoming.eventType !== 'payment.refunded'
  ) {
    return {
      accept: false,
      nextStatus: currentStatus,
      reason: 'terminal_state_protected',
    };
  }

  // Updating a payment method while healthy stays healthy; during dunning it moves to recovering
  if (incoming.eventType === 'payment_method.updated' && currentStatus === 'healthy') {
    return {
      accept: true,
      nextStatus: 'healthy',
      reason: 'applied',
    };
  }

  return {
    accept: true,
    nextStatus: STATUS_BY_EVENT[incoming.eventType],
    reason: 'applied',
  };
}