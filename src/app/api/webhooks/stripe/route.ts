import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { normalizeFailureReason } from '@/lib/dunning/failure-reasons';
import { ingestPaymentFailure } from '@/lib/dunning/ingest-failure';
import type { Database } from '@/types/database.types';
import type {
  GatewayMode,
  NormalizedPaymentFailureEvent,
} from '@/lib/dunning/types';

export const runtime = 'nodejs';

interface StripeSignatureHeader {
  timestamp: string;
  v1Signatures: string[];
}

function getServiceRoleClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return null;

  return createClient<Database>(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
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

function resolveTenantId(
  req: Request,
  stripeEvent: Record<string, unknown>,
  dataObj: Record<string, unknown>
): string | null {
  const url = new URL(req.url);
  const fromQuery = url.searchParams.get('tenantId')?.trim();
  if (fromQuery) return fromQuery;

  const metadataObj =
    typeof dataObj.metadata === 'object' && dataObj.metadata !== null
      ? (dataObj.metadata as Record<string, unknown>)
      : typeof stripeEvent.metadata === 'object' && stripeEvent.metadata !== null
        ? (stripeEvent.metadata as Record<string, unknown>)
        : null;

  const fromMeta =
    typeof metadataObj?.tenant_id === 'string'
      ? metadataObj.tenant_id.trim()
      : typeof metadataObj?.tenantId === 'string'
        ? metadataObj.tenantId.trim()
        : '';

  return fromMeta || null;
}

async function resolveStripeSecret(
  tenantId: string,
  mode: GatewayMode
): Promise<{ webhookSecret: string | null; disabled: boolean }> {
  const supabase = getServiceRoleClient();

  if (supabase) {
    const { data: conn } = await supabase
      .from('tenant_gateway_connections')
      .select('webhook_secret, secret_key, status')
      .eq('tenant_id', tenantId)
      .eq('provider', 'stripe')
      .eq('mode', mode)
      .maybeSingle();

    if (conn?.status === 'disabled') {
      return { webhookSecret: null, disabled: true };
    }

    const secretFromDb =
      conn?.webhook_secret?.trim() || conn?.secret_key?.trim() || null;
    if (secretFromDb) {
      return { webhookSecret: secretFromDb, disabled: false };
    }
  }

  const envSecret =
    mode === 'live'
      ? process.env.STRIPE_LIVE_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET || null
      : process.env.STRIPE_TEST_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET || null;

  return {
    webhookSecret: envSecret?.trim() || null,
    disabled: false,
  };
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

  const eventData =
    typeof stripeEvent.data === 'object' && stripeEvent.data !== null
      ? (stripeEvent.data as Record<string, unknown>)
      : null;
  const dataObj =
    typeof eventData?.object === 'object' && eventData.object !== null
      ? (eventData.object as Record<string, unknown>)
      : null;

  if (!dataObj) return null;

  const mode: GatewayMode = stripeEvent.livemode === true ? 'live' : 'test';
  const externalEventId = String(stripeEvent.id ?? `${eventType}:${Date.now()}`);
  const createdUnix = Number(stripeEvent.created ?? Math.floor(Date.now() / 1000));
  const occurredAt = Number.isFinite(createdUnix)
    ? new Date(createdUnix * 1000).toISOString()
    : new Date().toISOString();

  let amountMinor = 0;
  let currency = 'USD';
  let externalReference = String(dataObj.id ?? externalEventId);
  let customerEmail: string | null = null;
  let customerName: string | null = null;
  let customerExternalId: string | null = null;
  let rawFailureCode: string | null = null;
  let rawFailureMessage: string | null = null;

  if (eventType === 'invoice.payment_failed') {
    amountMinor = Math.max(
      0,
      Math.round(Number(dataObj.amount_due ?? dataObj.amount_remaining ?? 0) || 0)
    );
    currency = String(dataObj.currency ?? 'usd').trim().toUpperCase() || 'USD';
    externalReference = String(
      dataObj.id ?? dataObj.payment_intent ?? externalEventId
    );

    const customerObj =
      typeof dataObj.customer === 'object' && dataObj.customer !== null
        ? (dataObj.customer as Record<string, unknown>)
        : null;

    customerExternalId =
      typeof dataObj.customer === 'string'
        ? dataObj.customer
        : typeof customerObj?.id === 'string'
          ? customerObj.id
          : null;
    customerEmail =
      typeof dataObj.customer_email === 'string' && dataObj.customer_email.trim()
        ? dataObj.customer_email.trim()
        : typeof customerObj?.email === 'string' && customerObj.email.trim()
          ? customerObj.email.trim()
          : null;
    customerName =
      typeof dataObj.customer_name === 'string' && dataObj.customer_name.trim()
        ? dataObj.customer_name.trim()
        : typeof customerObj?.name === 'string' && customerObj.name.trim()
          ? customerObj.name.trim()
          : null;

    const lastError =
      (typeof dataObj.last_payment_error === 'object' && dataObj.last_payment_error !== null
        ? (dataObj.last_payment_error as Record<string, unknown>)
        : null) ??
      (typeof dataObj.last_finalization_error === 'object' &&
      dataObj.last_finalization_error !== null
        ? (dataObj.last_finalization_error as Record<string, unknown>)
        : null);

    rawFailureCode =
      typeof lastError?.decline_code === 'string' && lastError.decline_code.trim()
        ? lastError.decline_code.trim()
        : typeof lastError?.code === 'string' && lastError.code.trim()
          ? lastError.code.trim()
          : null;
    rawFailureMessage =
      typeof lastError?.message === 'string' && lastError.message.trim()
        ? lastError.message.trim()
        : null;
  } else if (eventType === 'payment_intent.payment_failed') {
    amountMinor = Math.max(0, Math.round(Number(dataObj.amount ?? 0) || 0));
    currency = String(dataObj.currency ?? 'usd').trim().toUpperCase() || 'USD';
    externalReference = String(dataObj.id ?? externalEventId);
    customerExternalId =
      typeof dataObj.customer === 'string' ? dataObj.customer : null;
    customerEmail =
      typeof dataObj.receipt_email === 'string' && dataObj.receipt_email.trim()
        ? dataObj.receipt_email.trim()
        : null;

    const lastPaymentError =
      typeof dataObj.last_payment_error === 'object' && dataObj.last_payment_error !== null
        ? (dataObj.last_payment_error as Record<string, unknown>)
        : null;
    rawFailureCode =
      typeof lastPaymentError?.decline_code === 'string' && lastPaymentError.decline_code.trim()
        ? lastPaymentError.decline_code.trim()
        : typeof lastPaymentError?.code === 'string' && lastPaymentError.code.trim()
          ? lastPaymentError.code.trim()
          : null;
    rawFailureMessage =
      typeof lastPaymentError?.message === 'string' && lastPaymentError.message.trim()
        ? lastPaymentError.message.trim()
        : null;
  } else if (eventType === 'charge.failed') {
    amountMinor = Math.max(0, Math.round(Number(dataObj.amount ?? 0) || 0));
    currency = String(dataObj.currency ?? 'usd').trim().toUpperCase() || 'USD';
    externalReference = String(
      dataObj.payment_intent ?? dataObj.id ?? externalEventId
    );
    customerExternalId =
      typeof dataObj.customer === 'string' ? dataObj.customer : null;

    const billingDetails =
      typeof dataObj.billing_details === 'object' && dataObj.billing_details !== null
        ? (dataObj.billing_details as Record<string, unknown>)
        : null;
    customerEmail =
      typeof billingDetails?.email === 'string' && billingDetails.email.trim()
        ? billingDetails.email.trim()
        : typeof dataObj.receipt_email === 'string' && dataObj.receipt_email.trim()
          ? dataObj.receipt_email.trim()
          : null;
    customerName =
      typeof billingDetails?.name === 'string' && billingDetails.name.trim()
        ? billingDetails.name.trim()
        : null;

    rawFailureCode =
      typeof dataObj.failure_code === 'string' && dataObj.failure_code.trim()
        ? dataObj.failure_code.trim()
        : null;
    rawFailureMessage =
      typeof dataObj.failure_message === 'string' && dataObj.failure_message.trim()
        ? dataObj.failure_message.trim()
        : null;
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
    customerName,
    customerExternalId,
    amountMinor,
    currency,
    rawFailureCode,
    rawFailureMessage,
    normalizedReason,
    occurredAt,
    rawPayload: stripeEvent,
  } as NormalizedPaymentFailureEvent;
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

  const eventData =
    typeof stripeEvent.data === 'object' && stripeEvent.data !== null
      ? (stripeEvent.data as Record<string, unknown>)
      : {};
  const dataObj =
    typeof eventData.object === 'object' && eventData.object !== null
      ? (eventData.object as Record<string, unknown>)
      : {};

  const tenantId = resolveTenantId(req, stripeEvent, dataObj);
  if (!tenantId) {
    return NextResponse.json(
      { error: 'Missing tenantId query parameter or metadata.tenant_id' },
      { status: 400 }
    );
  }

  const mode: GatewayMode = stripeEvent.livemode === true ? 'live' : 'test';
  const { webhookSecret, disabled } = await resolveStripeSecret(tenantId, mode);

  if (disabled) {
    return NextResponse.json(
      { error: `Stripe ${mode} connection is disabled for this workspace` },
      { status: 403 }
    );
  }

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

  const normalizedEvent = mapStripeFailureToNormalizedEvent(stripeEvent, tenantId);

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
    const message = err instanceof Error ? err.message : 'Failed to ingest Stripe event';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}