import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Enums, Json } from '@/types/database.types';
import type { GatewayMode, NormalizedPaymentFailureEvent } from '@/lib/dunning/types';

export type RecoveryEventType = Enums<'recovery_event_type'>;

export interface IngestPaymentFailureInput {
  tenantId: string;
  provider: 'paystack' | 'stripe' | 'payoneer';
  mode: GatewayMode;
  failure: NormalizedPaymentFailureEvent;
  webhookEventId?: string | null;
  tokenTtlDays?: number;
}

export interface IngestPaymentFailureResult {
  caseId: string;
  failedInvoiceId: string | null;
  recoveryToken: string | null;
}

const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW']);
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function readOptionalString(
  record: Record<string, unknown>,
  keys: string[]
): string | null {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function minorToMajor(amountMinor: number, currency: string): number {
  const factor = ZERO_DECIMAL_CURRENCIES.has(currency) ? 1 : 100;
  return Number((amountMinor / factor).toFixed(2));
}

function summarizeTokenForLog(token: string | null): Json {
  if (!token) return null;
  return {
    tokenPrefix: token.slice(0, 6),
    tokenSha256: crypto
      .createHash('sha256')
      .update(token)
      .digest('hex')
      .slice(0, 16),
  };
}

function asJsonRecord(value: Json | null | undefined): Record<string, Json> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, Json>;
  }
  return {};
}

export async function ingestPaymentFailure(
  supabase: SupabaseClient<Database>,
  input: IngestPaymentFailureInput
): Promise<IngestPaymentFailureResult> {
  const {
    tenantId,
    provider,
    mode,
    failure,
    webhookEventId = null,
    tokenTtlDays = 7,
  } = input;
  const rawFailure = failure as unknown as Record<string, unknown>;

  const now = new Date();
  const nowIso = now.toISOString();
  const safeTtlDays = Math.max(1, tokenTtlDays);
  const tokenExpiresAt = new Date(
    now.getTime() + safeTtlDays * MS_PER_DAY
  ).toISOString();

  const amountMinor = Math.max(
    0,
    Math.round(Number(failure.amountMinor ?? 0) || 0)
  );
  const currency = (failure.currency || 'ZAR').trim().toUpperCase();
  const amountMajor = minorToMajor(amountMinor, currency);
  const customerEmail =
    (failure.customerEmail || '').trim().toLowerCase() || 'unknown@example.com';
  const customerName = readOptionalString(rawFailure, [
    'customerName',
    'customer_name',
  ]);

  const externalInvoiceId = readOptionalString(rawFailure, [
    'externalInvoiceId',
    'invoiceId',
    'externalReference',
    'reference',
    'external_invoice_id',
  ]);
  const externalCustomerId = readOptionalString(rawFailure, [
    'externalCustomerId',
    'customerExternalId',
    'customerId',
    'customerCode',
    'external_customer_id',
  ]);
  const externalSubscriptionId = readOptionalString(rawFailure, [
    'externalSubscriptionId',
    'subscriptionId',
    'subscriptionCode',
    'external_subscription_id',
  ]);
  const failureCode = readOptionalString(rawFailure, [
    'rawFailureCode',
    'failureCode',
    'failure_code',
  ]);
  const failureReason =
    readOptionalString(rawFailure, [
      'rawFailureReason',
      'rawFailureMessage',
      'failureReason',
      'failureMessage',
      'reason',
      'message',
      'failure_reason',
    ]) || 'Payment failed';

  // 1. Upsert/update the active dunning case when an external invoice identifier is available.
  let existingCase: {
    id: string;
    attempt_count: number | null;
    status: string | null;
  } | null = null;

  if (externalInvoiceId) {
    const { data, error: lookupError } = await supabase
      .from('dunning_cases')
      .select('id, attempt_count, status')
      .eq('tenant_id', tenantId)
      .eq('provider', provider)
      .eq('mode', mode)
      .eq('external_invoice_id', externalInvoiceId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (lookupError) {
      throw new Error(
        `Failed to query dunning_cases: ${lookupError.message}`
      );
    }
    existingCase = data ?? null;
  }

  let caseId: string;

  if (existingCase) {
    const isAlreadyRecovered = existingCase.status === 'recovered';
    const nextAttemptCount = (existingCase.attempt_count ?? 1) + 1;

    const { data: updatedCase, error: updateCaseError } = await supabase
      .from('dunning_cases')
      .update({
        status: isAlreadyRecovered ? 'recovered' : 'retrying',
        attempt_count: nextAttemptCount,
        amount_minor: amountMinor,
        currency,
        customer_email: customerEmail,
        customer_name: customerName,
        failure_code: failureCode,
        failure_reason: failureReason,
        last_event_id: webhookEventId,
        updated_at: nowIso,
      })
      .eq('id', existingCase.id)
      .select('id')
      .single();

    if (updateCaseError || !updatedCase) {
      throw new Error(
        `Failed to update dunning_cases: ${updateCaseError?.message || 'Unknown error'}`
      );
    }

    caseId = updatedCase.id;
  } else {
    const { data: insertedCase, error: insertCaseError } = await supabase
      .from('dunning_cases')
      .insert({
        tenant_id: tenantId,
        provider,
        mode,
        external_invoice_id: externalInvoiceId,
        external_customer_id: externalCustomerId,
        external_subscription_id: externalSubscriptionId,
        customer_email: customerEmail,
        customer_name: customerName,
        amount_minor: amountMinor,
        currency,
        status: 'retrying',
        attempt_count: 1,
        failure_code: failureCode,
        failure_reason: failureReason,
        last_event_id: webhookEventId,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select('id')
      .single();

    if (insertCaseError || !insertedCase) {
      throw new Error(
        `Failed to insert into dunning_cases: ${insertCaseError?.message || 'Unknown error'}`
      );
    }

    caseId = insertedCase.id;
  }

  // 2. Ensure a failed_invoices row exists with recovery_token and token_expires_at.
  let failedInvoiceId: string | null = null;
  let recoveryToken: string | null = null;

  let existingInvoice: {
    id: string;
    recovery_token: string | null;
    token_expires_at: string | null;
    status: string | null;
    attempt_count: number | null;
    metadata: Json | null;
  } | null = null;

  if (externalInvoiceId) {
    const { data, error: invoiceLookupError } = await supabase
      .from('failed_invoices')
      .select(
        'id, recovery_token, token_expires_at, status, attempt_count, metadata'
      )
      .eq('tenant_id', tenantId)
      .eq('paystack_invoice_code', externalInvoiceId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (invoiceLookupError) {
      console.error(
        'Failed to query failed_invoices:',
        invoiceLookupError.message
      );
    } else {
      existingInvoice = data ?? null;
    }
  }

  const invoiceMetadata: Json = {
    ...asJsonRecord(existingInvoice?.metadata),
    dunning_case_id: caseId,
    provider,
    mode,
    amount_minor: amountMinor,
    failure_code: failureCode,
    failure_reason: failureReason,
  };

  if (existingInvoice) {
    const nextToken = existingInvoice.recovery_token || crypto.randomUUID();
    const nextExpiresAt = existingInvoice.token_expires_at || tokenExpiresAt;
    const nextAttempts = (existingInvoice.attempt_count ?? 1) + 1;

    const { data: updatedInvoice, error: updateInvoiceError } = await supabase
      .from('failed_invoices')
      .update({
        customer_email: customerEmail,
        customer_name: customerName,
        paystack_customer_code: externalCustomerId,
        paystack_subscription_code: externalSubscriptionId,
        amount: amountMajor,
        currency,
        status:
          existingInvoice.status === 'recovered' ? 'recovered' : 'retrying',
        recovery_token: nextToken,
        token_expires_at: nextExpiresAt,
        attempt_count: nextAttempts,
        last_attempt_at: nowIso,
        updated_at: nowIso,
        metadata: invoiceMetadata,
      })
      .eq('id', existingInvoice.id)
      .select('id, recovery_token')
      .single();

    if (updateInvoiceError) {
      console.error(
        'Failed to update failed_invoices:',
        updateInvoiceError.message
      );
    } else if (updatedInvoice) {
      failedInvoiceId = updatedInvoice.id;
      recoveryToken = updatedInvoice.recovery_token;
    }
  } else {
    const generatedToken = crypto.randomUUID();

    const { data: insertedInvoice, error: insertInvoiceError } = await supabase
      .from('failed_invoices')
      .insert({
        tenant_id: tenantId,
        paystack_invoice_code: externalInvoiceId,
        paystack_customer_code: externalCustomerId,
        paystack_subscription_code: externalSubscriptionId,
        customer_email: customerEmail,
        customer_name: customerName,
        amount: amountMajor,
        currency,
        status: 'retrying',
        recovery_token: generatedToken,
        token_expires_at: tokenExpiresAt,
        attempt_count: 1,
        last_attempt_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
        metadata: invoiceMetadata,
      })
      .select('id, recovery_token')
      .single();

    if (insertInvoiceError) {
      console.error(
        'Failed to insert into failed_invoices:',
        insertInvoiceError.message
      );
    } else if (insertedInvoice) {
      failedInvoiceId = insertedInvoice.id;
      recoveryToken = insertedInvoice.recovery_token;
    }
  }

  // 3. Log ingestion event in recovery_logs.
  if (failedInvoiceId) {
    const eventType: RecoveryEventType = 'card_update_attempted';
    const logPayload: Json = {
      caseId,
      failedInvoiceId,
      recoveryTokenMeta: summarizeTokenForLog(recoveryToken),
      webhookEventId,
      provider,
      mode,
      amountMinor,
      currency,
      failureCode,
      failureReason,
    };

    const { error: logError } = await supabase.from('recovery_logs').insert({
      tenant_id: tenantId,
      failed_invoice_id: failedInvoiceId,
      event_type: eventType,
      status: 'pending',
      message: `Ingested ${provider} failure (${externalInvoiceId || caseId}): ${failureReason}`,
      payload: logPayload,
    });

    if (logError) {
      console.error(
        'Failed to write initial recovery_logs entry:',
        logError.message
      );
    }
  }

  return {
    caseId,
    failedInvoiceId,
    recoveryToken,
  };
}