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

function getServiceRoleClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    {
      auth: { persistSession: false, autoRefreshToken: false },
    }
  );
}

function resolveMode(
  payload: Record<string, unknown>,
  dataObj: Record<string, unknown>
): GatewayMode {
  const domain = String(dataObj.domain ?? payload.domain ?? '').toLowerCase();
  if (domain === 'live') return 'live';
  if (domain === 'test') return 'test';

  const keyStr = `${String(dataObj.reference ?? '')} ${String(
    (dataObj.authorization as Record<string, unknown> | undefined)?.authorization_code ?? ''
  )}`;
  if (keyStr.includes('_live_')) return 'live';
  return 'test';
}

async function resolvePaystackSecret(
  tenantId: string | null,
  mode: GatewayMode
): Promise<{ tenantId: string | null; secretKey: string | null }> {
  if (
    tenantId &&
    process.env.NEXT_PUBLIC_SUPABASE_URL &&
    process.env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    const supabase = getServiceRoleClient();
    const { data: conn } = await supabase
      .from('tenant_gateway_connections')
      .select('secret_key')
      .eq('tenant_id', tenantId)
      .eq('provider', 'paystack')
      .eq('mode', mode)
      .maybeSingle();

    const dbSecret = typeof conn?.secret_key === 'string' && conn.secret_key.trim()
      ? conn.secret_key.trim()
      : null;

    if (dbSecret) {
      return { tenantId, secretKey: dbSecret };
    }
  }

  const envSecret =
    mode === 'live'
      ? process.env.PAYSTACK_LIVE_SECRET_KEY || process.env.PAYSTACK_SECRET_KEY || null
      : process.env.PAYSTACK_TEST_SECRET_KEY || process.env.PAYSTACK_SECRET_KEY || null;

  return { tenantId, secretKey: envSecret };
}

function verifyPaystackSignature(
  rawBody: string,
  signatureHeader: string | null,
  secretKey: string
): boolean {
  if (!signatureHeader || !secretKey) return false;

  const expectedHex = crypto
    .createHmac('sha512', secretKey)
    .update(rawBody, 'utf8')
    .digest('hex');

  const providedBuf = Buffer.from(signatureHeader.trim(), 'utf8');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');

  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function mapPaystackFailureToNormalizedEvent(
  payload: Record<string, unknown>,
  tenantId: string,
  mode: GatewayMode
): NormalizedPaymentFailureEvent | null {
  const eventName = String(payload.event ?? '').toLowerCase();
  const dataObj =
    typeof payload.data === 'object' && payload.data !== null
      ? (payload.data as Record<string, unknown>)
      : null;

  if (!dataObj) return null;

  const status = String(dataObj.status ?? '').toLowerCase();
  const isFailureEvent =
    eventName.includes('failed') ||
    eventName.includes('declined') ||
    status === 'failed' ||
    status === 'abandoned';

  if (!isFailureEvent) {
    return null;
  }

  // Paystack amounts are already in minor units (e.g., ZAR 1,299.00 -> 129900 kobo/cents)
  const rawAmount = dataObj.amount ?? 0;
  const amountMinor = Math.round(Number(rawAmount) || 0);
  const currency = String(dataObj.currency ?? 'ZAR').toUpperCase();

  const reference = String(
    dataObj.reference ?? dataObj.id ?? `paystack_${Date.now()}`
  );
  const externalEventId = String(
    payload.id ?? dataObj.id ?? `${eventName}:${reference}:${status}`
  );

  const customerObj =
    typeof dataObj.customer === 'object' && dataObj.customer !== null
      ? (dataObj.customer as Record<string, unknown>)
      : null;

  const customerEmail =
    typeof customerObj?.email === 'string' ? customerObj.email : null;
  const customerExternalId =
    customerObj?.customer_code !== undefined
      ? String(customerObj.customer_code)
      : customerObj?.id !== undefined
        ? String(customerObj.id)
        : null;

  const rawFailureCode =
    typeof dataObj.gateway_response === 'string' && dataObj.gateway_response.trim()
      ? dataObj.gateway_response.trim()
      : status || null;
  const rawFailureMessage =
    typeof dataObj.message === 'string' && dataObj.message.trim()
      ? dataObj.message.trim()
      : typeof dataObj.gateway_response === 'string'
        ? dataObj.gateway_response.trim()
        : null;

  const occurredAtRaw = dataObj.paid_at ?? dataObj.created_at ?? payload.created_at;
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
    tenantId,
    provider: 'paystack',
    mode,
    externalEventId,
    externalReference: reference,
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
  const signatureHeader = req.headers.get('x-paystack-signature');

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
  }

  const dataObj =
    typeof payload.data === 'object' && payload.data !== null
      ? (payload.data as Record<string, unknown>)
      : {};

  const mode = resolveMode(payload, dataObj);
  const url = new URL(req.url);
  const queryTenantId = url.searchParams.get('tenantId')?.trim() || null;

  const { tenantId, secretKey } = await resolvePaystackSecret(queryTenantId, mode);

  if (!secretKey) {
    return NextResponse.json(
      { error: 'Paystack secret key not configured' },
      { status: 400 }
    );
  }

  const isValid = verifyPaystackSignature(rawBody, signatureHeader, secretKey);
  if (!isValid) {
    return NextResponse.json({ error: 'Invalid Paystack signature' }, { status: 401 });
  }

  if (!tenantId) {
    return NextResponse.json(
      { error: 'Missing tenantId query parameter' },
      { status: 400 }
    );
  }

  const normalizedEvent = mapPaystackFailureToNormalizedEvent(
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
      err instanceof Error ? err.message : 'Failed to ingest Paystack event';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}