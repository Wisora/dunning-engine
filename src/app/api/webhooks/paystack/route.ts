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

function getServiceRoleClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return null;

  return createClient<Database>(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function resolveMode(
  payload: Record<string, unknown>,
  dataObj: Record<string, unknown>
): GatewayMode {
  const domain = String(dataObj.domain ?? payload.domain ?? '').toLowerCase();
  if (domain === 'live') return 'live';
  if (domain === 'test') return 'test';

  const authObj =
    typeof dataObj.authorization === 'object' && dataObj.authorization !== null
      ? (dataObj.authorization as Record<string, unknown>)
      : null;

  const keyStr = `${String(dataObj.reference ?? '')} ${String(
    authObj?.authorization_code ?? ''
  )}`;
  if (keyStr.includes('_live_')) return 'live';
  return 'test';
}

function resolveTenantId(
  req: Request,
  payload: Record<string, unknown>,
  dataObj: Record<string, unknown>
): string | null {
  const url = new URL(req.url);
  const fromQuery = url.searchParams.get('tenantId')?.trim();
  if (fromQuery) return fromQuery;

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

  return fromMeta || null;
}

async function resolvePaystackSecret(
  tenantId: string,
  mode: GatewayMode
): Promise<{ secretKey: string | null; disabled: boolean }> {
  const supabase = getServiceRoleClient();

  if (supabase) {
    const { data: conn } = await supabase
      .from('tenant_gateway_connections')
      .select('secret_key, status')
      .eq('tenant_id', tenantId)
      .eq('provider', 'paystack')
      .eq('mode', mode)
      .maybeSingle();

    if (conn?.status === 'disabled') {
      return { secretKey: null, disabled: true };
    }

    const dbSecret =
      typeof conn?.secret_key === 'string' && conn.secret_key.trim()
        ? conn.secret_key.trim()
        : null;

    if (dbSecret) {
      return { secretKey: dbSecret, disabled: false };
    }
  }

  const envSecret =
    mode === 'live'
      ? process.env.PAYSTACK_LIVE_SECRET_KEY || process.env.PAYSTACK_SECRET_KEY || null
      : process.env.PAYSTACK_TEST_SECRET_KEY || process.env.PAYSTACK_SECRET_KEY || null;

  return {
    secretKey: envSecret?.trim() || null,
    disabled: false,
  };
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

function extractCustomerName(customerObj: Record<string, unknown> | null): string | null {
  if (!customerObj) return null;
  const first = typeof customerObj.first_name === 'string' ? customerObj.first_name.trim() : '';
  const last = typeof customerObj.last_name === 'string' ? customerObj.last_name.trim() : '';
  const full = `${first} ${last}`.trim();
  if (full) return full;
  return typeof customerObj.name === 'string' && customerObj.name.trim()
    ? customerObj.name.trim()
    : null;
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

  // Paystack amounts are already in minor units (e.g., ZAR 1,299.00 -> 129900 cents)
  const amountMinor = Math.max(0, Math.round(Number(dataObj.amount ?? 0) || 0));
  const currency = String(dataObj.currency ?? 'ZAR').trim().toUpperCase() || 'ZAR';

  const reference = String(
    dataObj.reference ?? dataObj.id ?? `paystack_${Date.now()}`
  );
  const externalEventId = String(
    payload.id ?? `${eventName || 'event'}:${reference}:${status || 'failed'}`
  );

  const customerObj =
    typeof dataObj.customer === 'object' && dataObj.customer !== null
      ? (dataObj.customer as Record<string, unknown>)
      : null;

  const customerEmail =
    typeof customerObj?.email === 'string' && customerObj.email.trim()
      ? customerObj.email.trim()
      : null;
  const customerName = extractCustomerName(customerObj);
  const customerExternalId =
    customerObj?.customer_code !== undefined && customerObj?.customer_code !== null
      ? String(customerObj.customer_code)
      : customerObj?.id !== undefined && customerObj?.id !== null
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

  const occurredAtRaw = dataObj.created_at ?? payload.created_at ?? dataObj.paid_at;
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
    customerName,
    customerExternalId,
    amountMinor,
    currency,
    rawFailureCode,
    rawFailureMessage,
    normalizedReason,
    occurredAt,
    rawPayload: payload,
  } as NormalizedPaymentFailureEvent;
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

  const tenantId = resolveTenantId(req, payload, dataObj);
  if (!tenantId) {
    return NextResponse.json(
      { error: 'Missing tenantId query parameter or metadata.tenant_id' },
      { status: 400 }
    );
  }

  const mode = resolveMode(payload, dataObj);
  const { secretKey, disabled } = await resolvePaystackSecret(tenantId, mode);

  if (disabled) {
    return NextResponse.json(
      { error: `Paystack ${mode} connection is disabled for this workspace` },
      { status: 403 }
    );
  }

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