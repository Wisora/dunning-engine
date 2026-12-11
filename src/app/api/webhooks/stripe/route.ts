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

interface StripeSignatureHeader {
  timestamp: string;
  v1Signatures: string[];
}

function parseStripeSignature(header: string | null): StripeSignatureHeader | null {
  if (!header) return null;

  let timestamp = '';
  const v1Signatures: string[] = [];

  for (const part of header.split(',')) {
    const [rawKey, ...rest] = part.trim().split('=');
    const val = rest.join('=');
    if (!rawKey || !val) continue;

    if (rawKey === 't') {
      timestamp = val;
    } else if (rawKey === 'v1') {
      v1Signatures.push(val);
    }
  }

  if (!timestamp || v1Signatures.length === 0) return null;
  return { timestamp, v1Signatures };
}

function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string,
  toleranceSeconds = 300
): boolean {
  const parsed = parseStripeSignature(signatureHeader);
  if (!parsed || !webhookSecret) return false;

  const tsNum = Number(parsed.timestamp);
  if (!Number.isFinite(tsNum)) return false;

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - tsNum) > toleranceSeconds) {
    return false;
  }

  const signedPayload = `${parsed.timestamp}.${rawBody}`;
  const expectedHex = crypto
    .createHmac('sha256', webhookSecret)
    .update(signedPayload, 'utf8')
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'utf8');

  return parsed.v1Signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, 'utf8');
    if (sigBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expectedBuf);
  });
}

async function resolveStripeSecret(
  tenantId: string | null,
  mode: GatewayMode
): Promise<{ tenantId: string | null; webhookSecret: string | null }> {
  // 1. Try per-tenant saved connection in tenant_gateway_connections
  if (tenantId && process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false, autoRefreshToken: false } }
    );

    const { data: conn } = await supabase
      .from('tenant_gateway_connections')
      .select('webhook_secret, secret_key')
      .eq('tenant_id', tenantId)
      .eq('provider', 'stripe')
      .eq('mode', mode)
      .maybeSingle();

    const secretFromDb = conn?.webhook_secret || conn?.secret_key || null;
    if (secretFromDb) {
      return { tenantId, webhookSecret: secretFromDb };
    }
  }

  // 2. Fallback to environment variable by mode
  const envSecret =
    mode === 'live'
      ? process.env.STRIPE_LIVE_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET || null
      : process.env.STRIPE_TEST_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET || null;

  return { tenantId, webhookSecret: envSecret };
}

function mapStripeFailureToNormalizedEvent(
  stripeEvent: Record<string, unknown>,
  tenantId: string
): NormalizedPaymentFailureEvent | null {
  const eventType = String(stripeEvent.type ?? '');
  const supportedTypes = new Set([
    'invoice.payment_failed',
    'payment_intent.payment_failed',
    'charge.failed',
  ]);

  if (!supportedTypes.has(eventType)) {
    return null;
  }

  const dataObj = (stripeEvent.data as Record<string, unknown> | undefined)?.object as
    | Record<string, unknown>
    | undefined;
  if (!dataObj) return null;

  const mode: GatewayMode = stripeEvent.livemode === true ? 'live' : 'test';
  const externalEventId = String(stripeEvent.id ?? '');
  const createdUnix = Number(stripeEvent.created ?? Math.floor(Date.now() / 1000));
  const occurredAt = new Date(createdUnix * 1000).toISOString();

  let amountMinor = 0;
  let currency = 'USD';
  let externalReference = String(dataObj.id ?? externalEventId);
  let customerEmail: string | null = null;
  let customerExternalId: string | null = null;
  let rawFailureCode: string | null = null;
  let rawFailureMessage: string | null = null;

  if (eventType === 'invoice.payment_failed') {
    amountMinor = Number(dataObj.amount_due ?? dataObj.amount_remaining ?? 0);
    currency = String(dataObj.currency ?? 'usd').toUpperCase();
    externalReference = String(dataObj.id ?? dataObj.payment_intent ?? externalEventId);
    customerEmail = typeof dataObj.customer_email === 'string' ? dataObj.customer_email : null;
    customerExternalId = typeof dataObj.customer === 'string' ? dataObj.customer : null;

    const lastError = dataObj.last_finalization_error as Record<string, unknown> | undefined;
    rawFailureCode = typeof lastError?.code === 'string' ? lastError.code : null;
    rawFailureMessage = typeof lastError?.message === 'string' ? lastError.message : null;
  } else if (eventType === 'payment_intent.payment_failed') {
    amountMinor = Number(dataObj.amount ?? 0);
    currency = String(dataObj.currency ?? 'usd').toUpperCase();
    externalReference = String(dataObj.id ?? externalEventId);
    customerExternalId = typeof dataObj.customer === 'string' ? dataObj.customer : null;
    customerEmail =
      typeof dataObj.receipt_email === 'string' ? dataObj.receipt_email : null;

    const lastPaymentError = dataObj.last_payment_error as Record<string, unknown> | undefined;
    rawFailureCode =
      typeof lastPaymentError?.decline_code === 'string'
        ? lastPaymentError.decline_code
        : typeof lastPaymentError?.code === 'string'
          ? lastPaymentError.code
          : null;
    rawFailureMessage =
      typeof lastPaymentError?.message === 'string' ? lastPaymentError.message : null;
  } else if (eventType === 'charge.failed') {
    amountMinor = Number(dataObj.amount ?? 0);
    currency = String(dataObj.currency ?? 'usd').toUpperCase();
    externalReference = String(dataObj.payment_intent ?? dataObj.id ?? externalEventId);
    customerExternalId = typeof dataObj.customer === 'string' ? dataObj.customer : null;

    const billingDetails = dataObj.billing_details as Record<string, unknown> | undefined;
    customerEmail =
      typeof billingDetails?.email === 'string'
        ? billingDetails.email
        : typeof dataObj.receipt_email === 'string'
          ? dataObj.receipt_email
          : null;

    rawFailureCode =
      typeof dataObj.failure_code === 'string' ? dataObj.failure_code : null;
    rawFailureMessage =
      typeof dataObj.failure_message === 'string' ? dataObj.failure_message : null;
  }

  const normalizedReason = normalizeFailureReason(
    'stripe',
    rawFailureCode,
    rawFailureMessage
  );

  return {
    tenantId,
    provider: 'stripe',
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
    rawPayload: stripeEvent,
  };
}

export async function POST(req: Request) {
  const rawBody = await req.text();
  const signatureHeader = req.headers.get('stripe-signature');

  let stripeEvent: Record<string, unknown>;
  try {
    stripeEvent = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
  }

  const mode: GatewayMode = stripeEvent.livemode === true ? 'live' : 'test';
  const url = new URL(req.url);
  const queryTenantId = url.searchParams.get('tenantId')?.trim() || null;

  const { tenantId, webhookSecret } = await resolveStripeSecret(queryTenantId, mode);

  if (!webhookSecret) {
    return NextResponse.json(
      { error: 'Stripe webhook secret not configured' },
      { status: 400 }
    );
  }

  const isValid = verifyStripeSignature(rawBody, signatureHeader, webhookSecret);
  if (!isValid) {
    return NextResponse.json({ error: 'Invalid Stripe signature' }, { status: 401 });
  }

  if (!tenantId) {
    return NextResponse.json(
      { error: 'Missing tenantId query parameter' },
      { status: 400 }
    );
  }

  const normalizedEvent = mapStripeFailureToNormalizedEvent(stripeEvent, tenantId);

  if (!normalizedEvent) {
    // Acknowledge non-failure Stripe events so Stripe does not retry them unnecessarily
    return NextResponse.json({ received: true, ignored: true });
  }

  try {
    const dunningCase = await ingestPaymentFailure(normalizedEvent);
    return NextResponse.json({
      received: true,
      caseId: dunningCase?.id ?? null,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to ingest Stripe event';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}