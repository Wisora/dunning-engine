import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { normalizeFailureReason } from '@/lib/dunning/failure-reasons';
import { ingestPaymentFailure } from '@/lib/dunning/ingest-failure';
import type { Database, Json } from '@/types/database.types';
import type {
  GatewayMode,
  NormalizedPaymentFailureEvent,
} from '@/lib/dunning/types';

export const runtime = 'nodejs';

const SUPPORTED_FAILURE_TYPES = new Set([
  'invoice.payment_failed',
  'payment_intent.payment_failed',
  'charge.failed',
]);

interface StripeSignatureHeader {
  timestamp: string;
  v1Signatures: string[];
}

function getServiceRoleClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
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
    const val = rest.join('=').trim();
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
  supabase: NonNullable<ReturnType<typeof getServiceRoleClient>>,
  tenantId: string,
  mode: GatewayMode
): Promise<{ webhookSecret: string | null; disabled: boolean }> {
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

  const envSecret =
    mode === 'live'
      ? process.env.STRIPE_LIVE_WEBHOOK_SECRET ||
        process.env.STRIPE_WEBHOOK_SECRET ||
        null
      : process.env.STRIPE_TEST_WEBHOOK_SECRET ||
        process.env.STRIPE_WEBHOOK_SECRET ||
        null;

  return {
    webhookSecret: envSecret?.trim() || null,
    disabled: false,
  };
}

function extractSubscriptionId(dataObj: Record<string, unknown>): string | null {
  const sub = dataObj.subscription;
  if (typeof sub === 'string' && sub.trim()) return sub.trim();
  if (typeof sub === 'object' && sub !== null && !Array.isArray(sub)) {
    const id = (sub as Record<string, unknown>).id;
    if (typeof id === 'string' && id.trim()) return id.trim();
  }
  return null;
}

function mapStripeFailureToNormalizedEvent(
  stripeEvent: Record<string, unknown>,
  tenantId: string
): NormalizedPaymentFailureEvent | null {
  const eventType = String(stripeEvent.type ?? '').trim();
  if (!SUPPORTED_FAILURE_TYPES.has(eventType)) {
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
  const externalEventId = String(stripeEvent.id ?? `${eventType}:${Date.now()}`).trim();
  const createdUnix = Number(stripeEvent.created ?? Math.floor(Date.now() / 1000));
  const occurredAt = Number.isFinite(createdUnix)
    ? new Date(createdUnix * 1000).toISOString()
    : new Date().toISOString();

  let amountMinor = 0;
  let currency = 'USD';
  let externalReference = String(dataObj.id ?? externalEventId).trim();
  let customerEmail: string | null = null;
  let customerName: string | null = null;
  let customerExternalId: string | null = null;
  let rawFailureCode: string | null = null;
  let rawFailureMessage: string | null = null;
  const externalSubscriptionId = extractSubscriptionId(dataObj);

  if (eventType === 'invoice.payment_failed') {
    amountMinor = Math.max(
      0,
      Math.round(Number(dataObj.amount_due ?? dataObj.amount_remaining ?? 0) || 0)
    );
    currency = String(dataObj.currency ?? 'usd').trim().toUpperCase() || 'USD';
    externalReference = String(
      dataObj.id ?? dataObj.payment_intent ?? externalEventId
    ).trim();

    const customerObj =
      typeof dataObj.customer === 'object' && dataObj.customer !== null
        ? (dataObj.customer as Record<string, unknown>)
        : null;

    customerExternalId =
      typeof dataObj.customer === 'string' && dataObj.customer.trim()
        ? dataObj.customer.trim()
        : typeof customerObj?.id === 'string' && customerObj.id.trim()
          ? customerObj.id.trim()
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
    externalReference = String(dataObj.id ?? externalEventId).trim();
    customerExternalId =
      typeof dataObj.customer === 'string' && dataObj.customer.trim()
        ? dataObj.customer.trim()
        : null;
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
    ).trim();
    customerExternalId =
      typeof dataObj.customer === 'string' && dataObj.customer.trim()
        ? dataObj.customer.trim()
        : null;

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
    externalSubscriptionId,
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

  const supabase = getServiceRoleClient();
  if (!supabase) {
    return NextResponse.json(
      { error: 'Server database configuration is missing' },
      { status: 500 }
    );
  }

  const mode: GatewayMode = stripeEvent.livemode === true ? 'live' : 'test';
  const { webhookSecret, disabled } = await resolveStripeSecret(
    supabase,
    tenantId,
    mode
  );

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

  const rawEventType = String(stripeEvent.type ?? 'stripe.payment_failed').trim();

  try {
    const { data: existingEvent } = await supabase
      .from('webhook_events')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('provider', 'stripe')
      .eq('mode', mode)
      .eq('external_event_id', normalizedEvent.externalEventId)
      .maybeSingle();

    if (existingEvent) {
      return NextResponse.json({
        received: true,
        duplicate: true,
        webhookEventId: existingEvent.id,
      });
    }

    const { data: recordedEvent, error: webhookInsertError } = await supabase
      .from('webhook_events')
      .insert({
        tenant_id: tenantId,
        provider: 'stripe',
        mode,
        event_type: rawEventType,
        external_event_id: normalizedEvent.externalEventId,
        payload: stripeEvent as Json,
        created_at: new Date().toISOString(),
      })
      .select('id')
      .single();

    if (webhookInsertError) {
      if (webhookInsertError.code === '23505') {
        return NextResponse.json({
          received: true,
          duplicate: true,
        });
      }
      console.error('Failed to record Stripe webhook event:', webhookInsertError.message);
    }

    const ingestion = await ingestPaymentFailure(supabase, {
      tenantId,
      provider: 'stripe',
      mode,
      failure: normalizedEvent,
      webhookEventId: recordedEvent?.id ?? null,
    });

    return NextResponse.json({
      received: true,
      webhookEventId: recordedEvent?.id ?? null,
      caseId: ingestion.caseId,
      failedInvoiceId: ingestion.failedInvoiceId,
      recoveryToken: ingestion.recoveryToken,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to ingest Stripe event';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}