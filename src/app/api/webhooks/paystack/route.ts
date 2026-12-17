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

const SIGNATURE_HEADERS = [
  'x-paystack-signature',
  'x-signature-sha256',
  'x-hook-signature',
  'x-hub-signature-256',
  'hmac-sha256',
];

const FAILURE_STATUSES = new Set([
  'failed',
  'declined',
  'rejected',
  'abandoned',
  'debit_failed',
  'debit_declined',
  'preauthorization_failed',
  'payment_failed',
  'payout_failed',
  'error',
]);

const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW']);

function getServiceRoleClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) return null;

  return createClient<Database>(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function extractSignature(req: Request): string | null {
  for (const headerName of SIGNATURE_HEADERS) {
    const raw = req.headers.get(headerName)?.trim();
    if (raw) {
      return raw.replace(/^(sha512|sha256)=/i, '').trim();
    }
  }
  return null;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyPaystackSignature(
  rawBody: string,
  providedSignature: string | null,
  secret: string
): boolean {
  if (!providedSignature || !secret) return false;

  // Paystack signs webhook payloads with HMAC-SHA512 (hex); keep SHA-256 fallback for custom/test callers
  const expectedSha512Hex = crypto
    .createHmac('sha512', secret)
    .update(rawBody, 'utf8')
    .digest('hex');

  if (constantTimeEquals(providedSignature.toLowerCase(), expectedSha512Hex.toLowerCase())) {
    return true;
  }

  const expectedSha256Hex = crypto
    .createHmac('sha256', secret)
    .update(rawBody, 'utf8')
    .digest('hex');

  const expectedSha256Base64 = crypto
    .createHmac('sha256', secret)
    .update(rawBody, 'utf8')
    .digest('base64');

  return (
    constantTimeEquals(providedSignature.toLowerCase(), expectedSha256Hex.toLowerCase()) ||
    constantTimeEquals(providedSignature, expectedSha256Base64)
  );
}

function resolveMode(
  payload: Record<string, unknown>,
  dataObj: Record<string, unknown>,
  req: Request
): GatewayMode {
  if (payload.livemode === true || dataObj.livemode === true) {
    return 'live';
  }
  if (payload.livemode === false || dataObj.livemode === false) {
    return 'test';
  }

  const modeField = String(dataObj.mode ?? payload.mode ?? '').toLowerCase();
  if (modeField === 'live' || modeField === 'production') return 'live';
  if (modeField === 'test' || modeField === 'sandbox') return 'test';

  const envStr = String(
    dataObj.environment ?? payload.environment ?? ''
  ).toLowerCase();
  if (envStr.includes('prod') || envStr.includes('live')) {
    return 'live';
  }
  if (envStr.includes('test') || envStr.includes('sandbox')) {
    return 'test';
  }

  const urlMode = new URL(req.url).searchParams.get('mode')?.toLowerCase();
  if (urlMode === 'live' || urlMode === 'test') return urlMode;

  return process.env.NODE_ENV === 'production' ? 'live' : 'test';
}

function resolveTenantId(
  req: Request,
  payload: Record<string, unknown>,
  dataObj: Record<string, unknown>
): string | null {
  const metadataObj =
    typeof dataObj.metadata === 'object' && dataObj.metadata !== null
      ? (dataObj.metadata as Record<string, unknown>)
      : typeof payload.metadata === 'object' && payload.metadata !== null
        ? (payload.metadata as Record<string, unknown>)
        : null;

  const fromMeta =
    typeof metadataObj?.tenant_id === 'string'
      ? metadataObj.tenant_id.trim()
      : typeof metadataObj?.tenantId === 'string'
        ? metadataObj.tenantId.trim()
        : '';

  if (fromMeta) return fromMeta;

  const url = new URL(req.url);
  const fromQuery = url.searchParams.get('tenantId')?.trim();
  return fromQuery || null;
}

async function resolvePaystackSecret(
  supabase: NonNullable<ReturnType<typeof getServiceRoleClient>>,
  tenantId: string,
  mode: GatewayMode
): Promise<{ webhookSecret: string | null; disabled: boolean }> {
  const { data: conn } = await supabase
    .from('tenant_gateway_connections')
    .select('webhook_secret, status')
    .eq('tenant_id', tenantId)
    .eq('provider', 'paystack')
    .eq('mode', mode)
    .maybeSingle();

  if (conn?.status === 'disabled') {
    return { webhookSecret: null, disabled: true };
  }

  const dbSecret = conn?.webhook_secret?.trim() || null;
  if (dbSecret) {
    return { webhookSecret: dbSecret, disabled: false };
  }

  const envSecret =
    mode === 'live'
      ? process.env.PAYSTACK_LIVE_WEBHOOK_SECRET ||
        process.env.PAYSTACK_WEBHOOK_SECRET ||
        null
      : process.env.PAYSTACK_TEST_WEBHOOK_SECRET ||
        process.env.PAYSTACK_WEBHOOK_SECRET ||
        null;

  return {
    webhookSecret: envSecret?.trim() || null,
    disabled: false,
  };
}

function parseAmountMinor(
  rawObj: Record<string, unknown>,
  currency: string
): number {
  if (
    typeof rawObj.amount_minor === 'number' &&
    Number.isFinite(rawObj.amount_minor)
  ) {
    return Math.max(0, Math.round(rawObj.amount_minor));
  }
  if (
    typeof rawObj.amount_cents === 'number' &&
    Number.isFinite(rawObj.amount_cents)
  ) {
    return Math.max(0, Math.round(rawObj.amount_cents));
  }

  const rawAmount =
    rawObj.amount ?? rawObj.total_amount ?? rawObj.payment_amount ?? 0;
  const factor = ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase()) ? 1 : 100;

  if (typeof rawAmount === 'string') {
    const trimmed = rawAmount.trim();
    if (!trimmed) return 0;
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric)) return 0;
    // Paystack sends minor units as integer strings; only scale decimal major amounts
    return trimmed.includes('.')
      ? Math.max(0, Math.round(numeric * factor))
      : Math.max(0, Math.round(numeric));
  }

  if (typeof rawAmount === 'number' && Number.isFinite(rawAmount)) {
    // If a fractional major amount is passed, scale by factor; if already an integer, treat as minor units
    return Number.isInteger(rawAmount)
      ? Math.max(0, Math.round(rawAmount))
      : Math.max(0, Math.round(rawAmount * factor));
  }

  return 0;
}

function mapPaystackFailureToNormalizedEvent(
  payload: Record<string, unknown>,
  rawBody: string,
  tenantId: string,
  mode: GatewayMode
): { event: NormalizedPaymentFailureEvent; rawEventType: string } | null {
  const dataObj =
    typeof payload.data === 'object' && payload.data !== null
      ? (payload.data as Record<string, unknown>)
      : payload;

  const rawEventType = String(
    payload.event ??
      payload.event_type ??
      payload.type ??
      'invoice.payment_failed'
  ).trim();
  const eventTypeLower = rawEventType.toLowerCase();

  const status = String(
    dataObj.status ??
      dataObj.transaction_status ??
      dataObj.payment_status ??
      payload.status ??
      ''
  ).toLowerCase();

  const isFailureEvent =
    eventTypeLower.includes('fail') ||
    eventTypeLower.includes('decline') ||
    eventTypeLower.includes('reject') ||
    eventTypeLower.includes('not_renew') ||
    FAILURE_STATUSES.has(status);

  if (!isFailureEvent) {
    return null;
  }

  const currency =
    String(
      dataObj.currency ?? dataObj.currency_code ?? payload.currency ?? 'ZAR'
    )
      .trim()
      .toUpperCase() || 'ZAR';
  const amountMinor = parseAmountMinor(dataObj, currency);

  const externalReference = String(
    dataObj.reference ??
      dataObj.transaction_id ??
      dataObj.payment_id ??
      dataObj.order_id ??
      dataObj.id ??
      ''
  ).trim();

  const fallbackDigest = crypto
    .createHash('sha256')
    .update(rawBody, 'utf8')
    .digest('hex')
    .slice(0, 24);

  const externalEventId = String(
    payload.event_id ??
      payload.id ??
      dataObj.event_id ??
      (externalReference
        ? `${eventTypeLower || 'event'}:${externalReference}:${status || 'failed'}`
        : `paystack:${fallbackDigest}`)
  );

  const resolvedReference = externalReference || externalEventId;

  const customerObj =
    typeof dataObj.customer === 'object' && dataObj.customer !== null
      ? (dataObj.customer as Record<string, unknown>)
      : null;

  const customerEmail =
    typeof dataObj.customer_email === 'string' && dataObj.customer_email.trim()
      ? dataObj.customer_email.trim()
      : typeof dataObj.email === 'string' && dataObj.email.trim()
        ? dataObj.email.trim()
        : typeof customerObj?.email === 'string' && customerObj.email.trim()
          ? customerObj.email.trim()
          : null;

  const customerName =
    typeof dataObj.customer_name === 'string' && dataObj.customer_name.trim()
      ? dataObj.customer_name.trim()
      : typeof customerObj?.first_name === 'string' ||
          typeof customerObj?.last_name === 'string'
        ? [customerObj?.first_name, customerObj?.last_name]
            .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
            .join(' ')
            .trim() || null
        : null;

  const customerExternalId =
    typeof customerObj?.customer_code === 'string' &&
    customerObj.customer_code.trim()
      ? customerObj.customer_code.trim()
      : typeof dataObj.customer_id === 'string' && dataObj.customer_id.trim()
        ? dataObj.customer_id.trim()
        : typeof dataObj.account_id === 'string' && dataObj.account_id.trim()
          ? dataObj.account_id.trim()
          : null;

  const rawFailureCode =
    typeof dataObj.gateway_response === 'string' &&
    dataObj.gateway_response.trim()
      ? dataObj.gateway_response.trim()
      : typeof dataObj.failure_code === 'string' &&
          dataObj.failure_code.trim()
        ? dataObj.failure_code.trim()
        : typeof dataObj.decline_code === 'string' &&
            dataObj.decline_code.trim()
          ? dataObj.decline_code.trim()
          : typeof dataObj.code === 'string' && dataObj.code.trim()
            ? dataObj.code.trim()
            : status || null;

  const rawFailureMessage =
    typeof dataObj.gateway_response === 'string' &&
    dataObj.gateway_response.trim()
      ? dataObj.gateway_response.trim()
      : typeof dataObj.failure_reason === 'string' &&
          dataObj.failure_reason.trim()
        ? dataObj.failure_reason.trim()
        : typeof dataObj.failure_message === 'string' &&
            dataObj.failure_message.trim()
          ? dataObj.failure_message.trim()
          : typeof dataObj.reason === 'string' && dataObj.reason.trim()
            ? dataObj.reason.trim()
            : typeof dataObj.message === 'string' && dataObj.message.trim()
              ? dataObj.message.trim()
              : null;

  const occurredAtRaw =
    dataObj.paid_at ??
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
    'paystack',
    rawFailureCode,
    rawFailureMessage
  );

  return {
    rawEventType,
    event: {
      tenantId,
      provider: 'paystack',
      mode,
      externalEventId,
      externalReference: resolvedReference,
      customerEmail,
      customerName,
      customerExternalId,
      amountMinor,
      currency,
      rawFailureCode,
      rawFailureMessage,
      normalizedReason,
      occurredAt,
      rawPayload: payload,
    },
  };
}

export async function POST(req: Request) {
  const rawBody = await req.text();
  const signature = extractSignature(req);

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON payload' },
      { status: 400 }
    );
  }

  const dataObj =
    typeof payload.data === 'object' && payload.data !== null
      ? (payload.data as Record<string, unknown>)
      : payload;

  const tenantId = resolveTenantId(req, payload, dataObj);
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

  const mode = resolveMode(payload, dataObj, req);
  const { webhookSecret, disabled } = await resolvePaystackSecret(
    supabase,
    tenantId,
    mode
  );

  if (disabled) {
    return NextResponse.json(
      { error: `Paystack ${mode} connection is disabled for this workspace` },
      { status: 403 }
    );
  }

  if (!webhookSecret) {
    return NextResponse.json(
      { error: 'Paystack webhook secret not configured' },
      { status: 400 }
    );
  }

  const isValid = verifyPaystackSignature(rawBody, signature, webhookSecret);
  if (!isValid) {
    return NextResponse.json(
      { error: 'Invalid Paystack signature' },
      { status: 401 }
    );
  }

  const mapped = mapPaystackFailureToNormalizedEvent(
    payload,
    rawBody,
    tenantId,
    mode
  );

  if (!mapped) {
    return NextResponse.json({ received: true, ignored: true });
  }

  const { event: normalizedEvent, rawEventType } = mapped;

  try {
    const { data: existingEvent } = await supabase
      .from('webhook_events')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('provider', 'paystack')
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
        provider: 'paystack',
        mode,
        event_type: rawEventType,
        external_event_id: normalizedEvent.externalEventId,
        payload: payload as Json,
        signature_valid: true,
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
      console.error(
        'Failed to record Paystack webhook event:',
        webhookInsertError.message
      );
    }

    const ingestion = await ingestPaymentFailure(supabase, {
      tenantId,
      provider: 'paystack',
      mode,
      failure: normalizedEvent,
      webhookEventId: recordedEvent?.id ?? null,
    });

    return NextResponse.json({
      received: true,
      webhookEventId: recordedEvent?.id ?? null,
      caseId: ingestion.caseId,
      failedInvoiceId: ingestion.failedInvoiceId,
    });
  } catch (err) {
    console.error('Paystack webhook ingestion error:', err);
    return NextResponse.json(
      { error: 'Failed to ingest Paystack event' },
      { status: 500 }
    );
  }
}