import crypto from 'crypto';
import { z } from 'zod';

export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024; // 256 KB

export const webhookEventTypeSchema = z.enum([
  'payment.failed',
  'payment.succeeded',
  'payment.refunded',
  'subscription.past_due',
  'subscription.canceled',
  'payment_method.updated',
]);

export const failureCategorySchema = z.enum([
  'soft_decline',
  'hard_decline',
  'authentication_required',
  'processor_error',
]);

const httpsUrlSchema = z
  .url()
  .max(2048)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { error: 'URL must use https://' }
  );

export const genericWebhookSchema = z.object({
  schema_version: z.literal('1.0').default('1.0'),
  event_id: z.string().trim().min(1).max(128),
  event_type: webhookEventTypeSchema,
  occurred_at: z.iso.datetime({ offset: true }), // ISO 8601 with Z or timezone offset
  provider: z.object({
    name: z.string().trim().min(1).max(64),
    mode: z.enum(['live', 'test']).default('live'),
    raw_event_type: z.string().trim().max(128).optional(),
  }),
  payment: z.object({
    id: z.string().trim().min(1).max(128),
    invoice_id: z.string().trim().max(128).optional(),
    subscription_id: z.string().trim().max(128).optional(),
    amount_minor: z.number().int().nonnegative().max(9_007_199_254_740_991),
    currency: z
      .string()
      .trim()
      .length(3)
      .transform((c) => c.toUpperCase()),
    attempt_number: z.number().int().positive().max(1000).default(1),
    payment_method_type: z.string().trim().max(64).optional(),
    failure: z
      .object({
        category: failureCategorySchema,
        code: z.string().trim().min(1).max(128),
        message: z.string().trim().max(512).optional(),
        retryable: z.boolean().default(true),
      })
      .optional(),
  }),
  customer: z.object({
    external_id: z.string().trim().min(1).max(128),
    email: z.email().max(320), // Zod v4 top-level email validator
    name: z.string().trim().max(200).optional(),
    locale: z.string().trim().max(32).optional(),
  }),
  recovery: z
    .object({
      hosted_update_url: httpsUrlSchema.optional(),
      grace_period_ends_at: z.iso.datetime({ offset: true }).optional(),
      metadata: z.record(z.string().max(64), z.unknown()).optional(),
    })
    .optional(),
});

export type GenericWebhookPayload = z.infer<typeof genericWebhookSchema>;

export interface TenantWebhookSecrets {
  currentSecret: string;
  previousSecret?: string | null;
  previousSecretExpiresAt?: Date | string | null;
}

interface VerifySignatureInput {
  rawBody: string;
  signatureHeader: string | null;
  timestampHeader: string | null;
  eventIdHeader?: string | null;
  secrets: TenantWebhookSecrets;
  toleranceSeconds?: number;
  nowSeconds?: number;
}

export interface SignatureVerificationResult {
  valid: boolean;
  matchedSlot?: 'current' | 'previous';
  internalReason?: string;
}

function timingSafeHexEquals(expectedHex: string, providedHex: string): boolean {
  const cleanProvided = providedHex.replace(/^sha256=/i, '').trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(cleanProvided) || cleanProvided.length % 2 !== 0) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'hex');
  const providedBuf = Buffer.from(cleanProvided, 'hex');
  if (expectedBuf.length === 0 || expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function computeHmacHex(secret: string, signingInput: string): string {
  return crypto.createHmac('sha256', secret).update(signingInput, 'utf8').digest('hex');
}

function isPreviousSecretActive(secrets: TenantWebhookSecrets, nowMs: number): boolean {
  const prev = secrets.previousSecret?.trim();
  if (!prev) return false;
  if (!secrets.previousSecretExpiresAt) return true;
  const expiresMs =
    secrets.previousSecretExpiresAt instanceof Date
      ? secrets.previousSecretExpiresAt.getTime()
      : Date.parse(secrets.previousSecretExpiresAt);
  return Number.isFinite(expiresMs) && nowMs < expiresMs;
}

/**
 * Verifies HMAC-SHA256 signatures across dual secrets (with optional expiry for
 * previousSecret), replay-window timestamps, and optional event_id binding.
 */
export function verifyHmacSignature({
  rawBody,
  signatureHeader,
  timestampHeader,
  eventIdHeader,
  secrets,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
}: VerifySignatureInput): SignatureVerificationResult {
  if (!signatureHeader || !timestampHeader) {
    return { valid: false, internalReason: 'missing_headers' };
  }

  const currentSecret = secrets.currentSecret?.trim();
  if (!currentSecret) {
    return { valid: false, internalReason: 'missing_current_secret' };
  }

  const timestamp = Number(timestampHeader);
  if (!Number.isInteger(timestamp) || timestamp <= 0) {
    return { valid: false, internalReason: 'invalid_timestamp' };
  }

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { valid: false, internalReason: 'timestamp_outside_tolerance' };
  }

  const candidates = signatureHeader
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  if (candidates.length === 0) {
    return { valid: false, internalReason: 'empty_signature_header' };
  }

  const signingInputs = eventIdHeader
    ? [`${eventIdHeader}.${timestamp}.${rawBody}`, `${timestamp}.${rawBody}`]
    : [`${timestamp}.${rawBody}`];

  const activeSecrets: Array<{ slot: 'current' | 'previous'; secret: string }> = [
    { slot: 'current', secret: currentSecret },
  ];

  const previousSecret = secrets.previousSecret?.trim();
  if (previousSecret && isPreviousSecretActive(secrets, nowSeconds * 1000)) {
    activeSecrets.push({ slot: 'previous', secret: previousSecret });
  }

  for (const { slot, secret } of activeSecrets) {
    for (const input of signingInputs) {
      const expectedHex = computeHmacHex(secret, input);
      if (candidates.some((sig) => timingSafeHexEquals(expectedHex, sig))) {
        return { valid: true, matchedSlot: slot };
      }
    }
  }

  return { valid: false, internalReason: 'signature_mismatch' };
}

export function formatWebhookValidationError(error: z.ZodError) {
  return z.flattenError(error); // Zod v4 flattened error helper
}