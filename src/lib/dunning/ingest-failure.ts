import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database.types';
import type { NormalizedPaymentFailureEvent } from './types';

function getServiceRoleClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) {
    throw new Error('Missing Supabase URL or service role key');
  }

  return createClient<Database>(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function resolveWebhookEventType(rawPayload: unknown): string {
  if (typeof rawPayload === 'object' && rawPayload !== null && !Array.isArray(rawPayload)) {
    const obj = rawPayload as Record<string, unknown>;
    const candidate = obj.event ?? obj.event_type ?? obj.type;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return 'payment.failed';
}

async function findCaseByInvoice(
  supabase: ReturnType<typeof getServiceRoleClient>,
  event: NormalizedPaymentFailureEvent
) {
  const { data, error } = await supabase
    .from('dunning_cases')
    .select('id, attempt_count, customer_name')
    .eq('tenant_id', event.tenantId)
    .eq('provider', event.provider)
    .eq('mode', event.mode)
    .eq('external_invoice_id', event.externalReference)
    .maybeSingle();

  if (error) {
    throw new Error(`dunning_cases lookup failed: ${error.message}`);
  }

  return data;
}

export async function ingestPaymentFailure(
  event: NormalizedPaymentFailureEvent
): Promise<{ id: string } | null> {
  const supabase = getServiceRoleClient();
  const nowIso = new Date().toISOString();
  const customerName = event.customerName?.trim() || null;
  const customerEmail = event.customerEmail?.trim() || null;
  const webhookEventType = resolveWebhookEventType(event.rawPayload);

  // 1. Record raw webhook event for idempotency
  const { data: existingEvent, error: existingEventError } = await supabase
    .from('webhook_events')
    .select('id')
    .eq('tenant_id', event.tenantId)
    .eq('provider', event.provider)
    .eq('external_event_id', event.externalEventId)
    .maybeSingle();

  if (existingEventError) {
    throw new Error(`webhook_events lookup failed: ${existingEventError.message}`);
  }

  if (existingEvent?.id) {
    const existingCase = await findCaseByInvoice(supabase, event);
    return existingCase ? { id: existingCase.id } : null;
  }

  const { data: insertedEvent, error: eventError } = await supabase
    .from('webhook_events')
    .insert({
      tenant_id: event.tenantId,
      provider: event.provider,
      mode: event.mode,
      event_type: webhookEventType,
      external_event_id: event.externalEventId,
      payload:
        event.rawPayload as Database['public']['Tables']['webhook_events']['Insert']['payload'],
    })
    .select('id')
    .single();

  if (eventError) {
    if (eventError.code === '23505') {
      const existingCase = await findCaseByInvoice(supabase, event);
      return existingCase ? { id: existingCase.id } : null;
    }
    throw new Error(`webhook_events insert failed: ${eventError.message}`);
  }

  const insertedEventId = insertedEvent?.id ?? null;

  // 2. Check if an existing dunning case already exists for this reference
  const existingCase = await findCaseByInvoice(supabase, event);

  const nextRetryAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const graceExpiresAt = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
  const failureReason =
    event.rawFailureMessage ?? event.rawFailureCode ?? event.normalizedReason;

  if (existingCase?.id) {
    const updatePayload: Database['public']['Tables']['dunning_cases']['Update'] = {
      status: 'retrying',
      customer_name: customerName ?? existingCase.customer_name ?? null,
      amount_minor: event.amountMinor,
      currency: event.currency,
      failure_code: event.normalizedReason,
      failure_reason: failureReason,
      attempt_count: (existingCase.attempt_count ?? 1) + 1,
      next_retry_at: nextRetryAt,
      last_event_id: insertedEventId,
      updated_at: nowIso,
    };

    if (customerEmail) {
      updatePayload.customer_email = customerEmail;
    }

    const { data: updated, error: updateError } = await supabase
      .from('dunning_cases')
      .update(updatePayload)
      .eq('id', existingCase.id)
      .select('id')
      .single();

    if (updateError) {
      throw new Error(`dunning_cases update failed: ${updateError.message}`);
    }

    return updated;
  }

  // 3. Create new dunning case using live table columns
  const { data: created, error: insertError } = await supabase
    .from('dunning_cases')
    .insert({
      id: crypto.randomUUID(),
      tenant_id: event.tenantId,
      provider: event.provider,
      mode: event.mode,
      external_invoice_id: event.externalReference,
      external_customer_id: event.customerExternalId,
      customer_email: customerEmail,
      customer_name: customerName,
      amount_minor: event.amountMinor,
      recovered_amount_minor: 0,
      currency: event.currency,
      status: 'retrying',
      failure_code: event.normalizedReason,
      failure_reason: failureReason,
      attempt_count: 1,
      next_retry_at: nextRetryAt,
      grace_expires_at: graceExpiresAt,
      last_event_id: insertedEventId,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select('id')
    .single();

  if (insertError) {
    if (insertError.code === '23505') {
      const racedCase = await findCaseByInvoice(supabase, event);
      return racedCase ? { id: racedCase.id } : null;
    }
    throw new Error(`dunning_cases insert failed: ${insertError.message}`);
  }

  return created;
}