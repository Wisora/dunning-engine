import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { normalizeFailureReason } from '@/lib/dunning/failure-reasons';
import { ingestPaymentFailure } from '@/lib/dunning/ingest-failure';
import type {
  GatewayMode,
  NormalizedPaymentFailureEvent,
} from '@/lib/dunning/types';

export const runtime = 'nodejs';

const SIGNATURE_HEADERS = [
  'x-signature-sha256',
  'x-payoneer-signature',
  'x-hook-signature',
  'x-hub-signature-256',
  'hmac-sha256',
];

const FAILURE_STATUSES = new Set([
  'failed',
  'declined',
  'rejected',
  'debit_failed',
  'debit_declined',
  'preauthorization_failed',
  'payment_failed',
  'payout_failed',
  'error',
]);

function extractSignature(req: Request): string | null {
  for (const headerName of SIGNATURE_HEADERS) {
    const raw = req.headers.get(headerName)?.trim();
    if (raw) {
      return raw.replace(/^sha256=/i, '').trim();
    }
  }
  return null;
}

function verifyHmacSha256(
  rawBody: string,
  providedSignature: string | null,
  secret: string
): boolean {
  if (!providedSignature || !secret) return false;

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(rawBody, 'utf8')
    .digest('hex');

  const expectedBase64 = crypto
    .createHmac('sha256', secret)
    .update(rawBody, 'utf8')
    .digest('base64');

  const providedBuf = Buffer.from(providedSignature, 'utf8');
  const hexBuf = Buffer.from(expectedHex, 'utf8');
  const b64Buf = Buffer.from(expectedBase64, 'utf8');

  if (providedBuf.length === hexBuf.length && crypto.timingSafeEqual(providedBuf, hexBuf)) {
    return true;
  }
  if (providedBuf.length === b64Buf.length && crypto.timingSafeEqual(providedBuf, b64Buf)) {
    return true;
  }

  return false;
}

function resolveMode(payload: Record<string, unknown>, req: Request): GatewayMode {
  const urlMode = new URL(req.url).searchParams.get('mode')?.toLowerCase();
  if (urlMode === 'live' || urlMode === 'test') return urlMode;

  if (payload.livemode === true || String(payload.mode ?? '').toLowerCase() === 'live') {
    return 'live';
  }
  const envStr = String(payload.environment ?? '').toLowerCase();
  if (envStr.includes('prod') || envStr.includes('live')) {
    return 'live';
  }
  return 'test';
}

async function resolvePayoneerSecret(
  tenantId: string | null,
  mode: GatewayMode
): Promise<{ tenantId: string | null; webhookSecret: string | null }> {
  if (
    tenantId &&
    process.env.NEXT_PUBLIC_SUPABASE_URL &&
    process.env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false, autoRefreshToken: false } }
    );

    const { data: conn } = await supabase
      .from('tenant_gateway_connections')
      .select('webhook_secret, secret_key')
      .eq('tenant_id', tenantId)
      .eq('provider', 'payoneer')
      .eq('mode', mode)
      .maybeSingle();

    const dbSecret = conn?.webhook_secret || conn?.secret_key || null;
    if (dbSecret) {
      return { tenantId, webhookSecret: dbSecret };
    }
  }

  const envSecret =
    mode === 'live'
      ? process.env.PAYONEER_LIVE_WEBHOOK_SECRET ||
        process.env.PAYONEER_WEBHOOK_SECRET ||
        null
      : process.env.PAYONEER_TEST_WEBHOOK_SECRET ||
        process.env.PAYONEER_WEBHOOK_SECRET ||
        null;

  return { tenantId, webhookSecret: envSecret };
}

function parseAmountMinor(rawObj: Record<string, unknown>, currency: string): number {
  if (typeof rawObj.amount_minor === 'number' && Number.isFinite(rawObj.amount_minor)) {
    return Math.round(rawObj.amount_minor);
  }
  if (typeof rawObj.amount_cents === 'number' && Number.isFinite(rawObj.amount_cents)) {
    return Math.round(rawObj.amount_cents);
  }

  const rawAmount = rawObj.amount ?? rawObj.total_amount ?? rawObj.payment_amount ?? 0;
  const numeric = typeof rawAmount === 'number' ? rawAmount : Number(rawAmount);
  if (!Number.isFinite(numeric)) return 0;

  // Zero-decimal currencies (e.g., JPY, KRW) do not multiply by 100
  const zeroDecimal = new Set(['JPY', 'KRW']);
  const factor = zeroDecimal.has(currency.toUpperCase()) ? 1 : 100;

  if (typeof rawAmount === 'string' && !rawAmount.includes('.')) {
    return Math.round(numeric);
  }
  return Math.round(numeric * factor);
}

function mapPayoneerFailureToNormalizedEvent(
  payload: Record<string, unknown>,
  tenantId: string,
  mode: GatewayMode
): NormalizedPaymentFailureEvent | null {
  const dataObj =
    typeof payload.data === 'object' && payload.data !== null
      ? (payload.data as Record<string, unknown>)
      : payload;

  const eventType = String(
    payload.event_type ?? payload.type ?? payload.event ?? ''
  ).toLowerCase();
  const status = String(
    dataObj.status ??
      dataObj.transaction_status ??
      dataObj.payment_status ??
      payload.status ??
      ''
  ).toLowerCase();

  const isFailureEvent =
    eventType.includes('fail') ||
    eventType.includes('decline') ||
    eventType.includes('reject') ||
    FAILURE_STATUSES.has(status);

  if (!isFailureEvent) {
    return null;
  }

  const currency = String(
    dataObj.currency ?? dataObj.currency_code ?? payload.currency ?? 'USD'
  ).toUpperCase();
  const amountMinor = parseAmountMinor(dataObj, currency);

  const externalEventId = String(
    payload.event_id ??
      payload.id ??
      dataObj.event_id ??
      dataObj.transaction_id ??
      dataObj.payment_id ??
      crypto.randomUUID()
  );

  const externalReference = String(
    dataObj.reference ??
      dataObj.transaction_id ??
      dataObj.payment_id ??
      dataObj.order_id ??
      dataObj.id ??
      externalEventId
  );

  const customerEmail =
    typeof dataObj.customer_email === 'string'
      ? dataObj.customer_email
      : typeof dataObj.email === 'string'
        ? dataObj.email
        : typeof dataObj.payee_email === 'string'
          ? dataObj.payee_email
          : null;

  const customerExternalId =
    typeof dataObj.payee_id === 'string'
      ? dataObj.payee_id
      : typeof dataObj.customer_id === 'string'
        ? dataObj.customer_id
        : typeof dataObj.account_id === 'string'
          ? dataObj.account_id
          : null;

  const rawFailureCode =
    typeof dataObj.failure_code === 'string'
      ? dataObj.failure_code
      : typeof dataObj.decline_code === 'string'
        ? dataObj.decline_code
        : typeof dataObj.result_code === 'string'
          ? dataObj.result_code
          : typeof dataObj.code === 'string'
            ? dataObj.code
            : status || null;

  const rawFailureMessage =
    typeof dataObj.failure_reason === 'string'
      ? dataObj.failure_reason
      : typeof dataObj.failure_message === 'string'
        ? dataObj.failure_message
        : typeof dataObj.reason === 'string'
          ? dataObj.reason
          : typeof dataObj.message === 'string'
            ? dataObj.message
            : null;

  const occurredAtRaw =
    dataObj.occurred_at ??
    dataObj.timestamp ??
    dataObj.created_at ??
    payload.timestamp ??
    payload.created_at;

  const parsedDate = occurredAtRaw ? new Date(String(occurredAtRaw)) : new Date();
  const occurredAt = Number.isNaN(parsedDate.getTime())
    ? new Date().toISOString()
    : parsedDate.toISOString();

  const normalizedReason = normalizeFailureReason(
    'payoneer',
    rawFailureCode,
    rawFailureMessage
  );

  return {
    tenantId,
    provider: 'payoneer',
    mode,
    externalEventId,
    externalReference,
    customerEmail,
    customerExternalId,
    amountMinor,
    currency,
    rawFailureCode,
    rawFailureMessage,
    normalizedReason,
    occurredAt,
    rawPayload: payload,
  };
}

export async function POST(req: Request) {
  const rawBody = await req.text();
  const signature = extractSignature(req);

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
  }

  const mode = resolveMode(payload, req);
  const url = new URL(req.url);
  const queryTenantId = url.searchParams.get('tenantId')?.trim() || null;

  const { tenantId, webhookSecret } = await resolvePayoneerSecret(queryTenantId, mode);

  if (!webhookSecret) {
    return NextResponse.json(
      { error: 'Payoneer webhook secret not configured' },
      { status: 400 }
    );
  }

  const isValid = verifyHmacSha256(rawBody, signature, webhookSecret);
  if (!isValid) {
    return NextResponse.json({ error: 'Invalid Payoneer signature' }, { status: 401 });
  }

  if (!tenantId) {
    return NextResponse.json(
      { error: 'Missing tenantId query parameter' },
      { status: 400 }
    );
  }

  const normalizedEvent = mapPayoneerFailureToNormalizedEvent(
    payload,
    tenantId,
    mode
  );

  if (!normalizedEvent) {
    return NextResponse.json({ received: true, ignored: true });
  }

  try {
    const dunningCase = await ingestPaymentFailure(normalizedEvent);
    return NextResponse.json({
      received: true,
      caseId: dunningCase?.id ?? null,
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Failed to ingest Payoneer event';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}