export type GatewayMode = 'test' | 'live';

export type GatewayProvider =
  | 'paystack'
  | 'stripe'
  | 'payoneer'
  | 'generic'
  | 'paddle'
  | 'adyen';

export type DunningCaseStatus =
  | 'pending'
  | 'retrying'
  | 'recovered'
  | 'failed'
  | 'cancelled';

export type NormalizedFailureReason =
  | 'insufficient_funds'
  | 'card_expired_or_invalid'
  | 'issuer_declined'
  | 'authentication_required'
  | 'gateway_or_network_error'
  | 'unknown';

export interface NormalizedPaymentFailureEvent {
  tenantId: string;
  provider: GatewayProvider;
  mode: GatewayMode;
  externalEventId: string;
  externalReference: string; // e.g., transaction reference, invoice ID, or payment intent ID
  externalSubscriptionId?: string | null;
  customerEmail: string | null;
  customerName?: string | null;
  customerExternalId: string | null;
  amountMinor: number; // integer minor units (e.g., 129900 for ZAR 1,299.00)
  currency: string; // uppercase ISO-4217 code (e.g., 'ZAR', 'USD', 'EUR', 'GBP')
  rawFailureCode: string | null;
  rawFailureMessage: string | null;
  normalizedReason: NormalizedFailureReason;
  occurredAt: string; // ISO-8601 UTC timestamp
  rawPayload: unknown;
}