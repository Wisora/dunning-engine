import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/types/database.types';
import type { GatewayMode, GatewayProvider } from './types';

export interface RetryableDunningCase {
  id: string;
  tenant_id: string;
  provider: string;
  mode: string;
  external_invoice_id: string | null;
  external_customer_id: string | null;
  customer_email: string | null;
  amount_minor: number;
  currency: string;
  attempt_count: number;
  last_event_id: string | null;
}

export interface RetryChargeOutcome {
  attempted: boolean;
  recoveredNow: boolean;
  reason?: string;
}

function asRecord(value: Json | Record<string, unknown> | null | undefined): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function extractPaystackAuthCode(
  connConfig: Record<string, unknown>,
  webhookPayload: Record<string, unknown>
): string | null {
  const dataObj = asRecord(webhookPayload.data as Json);
  const authObj = asRecord(dataObj.authorization as Json);
  const candidate =
    (typeof connConfig.paystack_authorization_code === 'string' &&
      connConfig.paystack_authorization_code) ||
    (typeof authObj.authorization_code === 'string' && authObj.authorization_code) ||
    (typeof webhookPayload.authorization_code === 'string' && webhookPayload.authorization_code) ||
    null;

  return candidate?.trim() || null;
}

function extractStripePaymentMethod(
  connConfig: Record<string, unknown>,
  webhookPayload: Record<string, unknown>
): string | null {
  const dataObj = asRecord(webhookPayload.data as Json);
  const piObj = asRecord(dataObj.object as Json);
  const invoiceObj = asRecord(piObj.invoice ? {} : dataObj.object as Json);

  const candidate =
    (typeof connConfig.stripe_payment_method_id === 'string' &&
      connConfig.stripe_payment_method_id) ||
    (typeof piObj.payment_method === 'string' && piObj.payment_method) ||
    (typeof invoiceObj.default_payment_method === 'string' && invoiceObj.default_payment_method) ||
    null;

  return candidate?.trim() || null;
}

async function resolveGatewayConnection(
  supabase: SupabaseClient<Database>,
  tenantId: string,
  provider: GatewayProvider,
  mode: GatewayMode
) {
  const { data } = await supabase
    .from('tenant_gateway_connections')
    .select('secret_key, status, config')
    .eq('tenant_id', tenantId)
    .eq('provider', provider)
    .eq('mode', mode)
    .maybeSingle();

  if (data?.status === 'disabled') {
    return { disabled: true, secretKey: null, config: {} as Record<string, unknown> };
  }

  const dbSecret =
    typeof data?.secret_key === 'string' && data.secret_key.trim()
      ? data.secret_key.trim()
      : null;

  const envSecret =
    provider === 'paystack'
      ? mode === 'live'
        ? process.env.PAYSTACK_LIVE_SECRET_KEY || process.env.PAYSTACK_SECRET_KEY || null
        : process.env.PAYSTACK_TEST_SECRET_KEY || process.env.PAYSTACK_SECRET_KEY || null
      : mode === 'live'
        ? process.env.STRIPE_LIVE_SECRET_KEY || process.env.STRIPE_SECRET_KEY || null
        : process.env.STRIPE_TEST_SECRET_KEY || process.env.STRIPE_SECRET_KEY || null;

  return {
    disabled: false,
    secretKey: dbSecret || envSecret?.trim() || null,
    config: asRecord(data?.config),
  };
}

export async function executeGatewayRetry(
  supabase: SupabaseClient<Database>,
  dunningCase: RetryableDunningCase,
  nextAttempt: number
): Promise<RetryChargeOutcome> {
  const provider = dunningCase.provider as GatewayProvider;
  const mode: GatewayMode = dunningCase.mode === 'live' ? 'live' : 'test';

  if (provider !== 'paystack' && provider !== 'stripe') {
    return { attempted: false, recoveredNow: false, reason: 'Unsupported retry provider' };
  }

  const conn = await resolveGatewayConnection(supabase, dunningCase.tenant_id, provider, mode);
  if (conn.disabled || !conn.secretKey) {
    return {
      attempted: false,
      recoveredNow: false,
      reason: `Missing or disabled ${provider} (${mode}) credentials`,
    };
  }

  let webhookPayload: Record<string, unknown> = {};
  if (dunningCase.last_event_id) {
    const { data: ev } = await supabase
      .from('webhook_events')
      .select('payload')
      .eq('id', dunningCase.last_event_id)
      .maybeSingle();
    webhookPayload = asRecord(ev?.payload);
  }

  const amountMinor = Math.max(1, Math.round(Number(dunningCase.amount_minor || 0)));
  const currency = (dunningCase.currency || 'ZAR').trim().toUpperCase();
  const idempotencyKey = `dunning-retry-${dunningCase.id}-attempt-${nextAttempt}`;

  if (provider === 'paystack') {
    const email = dunningCase.customer_email?.trim();
    const authCode = extractPaystackAuthCode(conn.config, webhookPayload);

    if (!email || !authCode) {
      return {
        attempted: false,
        recoveredNow: false,
        reason: 'Missing customer_email or reusable Paystack authorization_code',
      };
    }

    const res = await fetch('https://api.paystack.co/transaction/charge_authorization', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${conn.secretKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        authorization_code: authCode,
        email,
        amount: amountMinor,
        currency,
        reference: `${dunningCase.id.slice(0, 8)}-retry-${nextAttempt}-${Date.now()}`,
        metadata: {
          dunning_case_id: dunningCase.id,
          tenant_id: dunningCase.tenant_id,
          attempt: nextAttempt,
        },
      }),
    });

    const json = (await res.json().catch(() => null)) as {
      status?: boolean;
      message?: string;
      data?: { status?: string };
    } | null;

    if (!res.ok || !json?.status) {
      return {
        attempted: true,
        recoveredNow: false,
        reason: json?.message || 'Paystack charge retry declined',
      };
    }

    return {
      attempted: true,
      recoveredNow: json.data?.status === 'success',
      reason: json.message,
    };
  }

  // Stripe off-session PaymentIntent retry
  const paymentMethod = extractStripePaymentMethod(conn.config, webhookPayload);
  if (!paymentMethod) {
    return {
      attempted: false,
      recoveredNow: false,
      reason: 'Missing reusable Stripe payment_method',
    };
  }

  const params = new URLSearchParams({
    amount: String(amountMinor),
    currency: currency.toLowerCase(),
    payment_method: paymentMethod,
    confirm: 'true',
    off_session: 'true',
    'metadata[dunning_case_id]': dunningCase.id,
    'metadata[tenant_id]': dunningCase.tenant_id,
    'metadata[attempt]': String(nextAttempt),
  });

  if (dunningCase.external_customer_id?.trim()) {
    params.set('customer', dunningCase.external_customer_id.trim());
  }

  const res = await fetch('https://api.stripe.com/v1/payment_intents', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${conn.secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': idempotencyKey,
    },
    body: params.toString(),
  });

  const json = (await res.json().catch(() => null)) as {
    status?: string;
    error?: { message?: string };
  } | null;

  if (!res.ok) {
    return {
      attempted: true,
      recoveredNow: false,
      reason: json?.error?.message || 'Stripe off-session retry failed',
    };
  }

  return {
    attempted: true,
    recoveredNow: json?.status === 'succeeded',
    reason: json?.status,
  };
}