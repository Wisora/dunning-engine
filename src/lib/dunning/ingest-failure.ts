import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import type { NormalizedPaymentFailureEvent } from './types';

function getServiceRoleClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
}

export async function ingestPaymentFailure(
  event: NormalizedPaymentFailureEvent
): Promise<{ id: string } | null> {
  const supabase = getServiceRoleClient();
  const nowIso = new Date().toISOString();

  // 1. Record raw webhook event for idempotency
  const { data: existingEvent } = await supabase
    .from('webhook_events')
    .select('id')
    .eq('tenant_id', event.tenantId)
    .eq('provider', event.provider)
    .eq('external_event_id', event.externalEventId)
    .maybeSingle();

  if (existingEvent?.id) {
    const { data: existingCase } = await supabase
      .from('dunning_cases')
      .select('id')
      .eq('tenant_id', event.tenantId)
      .eq('provider', event.provider)
      .eq('mode', event.mode)
      .eq('external_invoice_id', event.externalReference)
      .maybeSingle();

    return existingCase ? { id: existingCase.id } : null;
  }

  const { data: insertedEvent, error: eventError } = await supabase
    .from('webhook_events')
    .insert({
      tenant_id: event.tenantId,
      provider: event.provider,
      mode: event.mode,
      external_event_id: event.externalEventId,
      payload: event.rawPayload,
    })
    .select('id')
    .single();

  if (eventError) {
    throw new Error(`webhook_events insert failed: ${eventError.message}`);
  }

  // 2. Check if an active/existing dunning case already exists for this reference
  const { data: existingCase } = await supabase
    .from('dunning_cases')
    .select('id, attempt_count')
    .eq('tenant_id', event.tenantId)
    .eq('provider', event.provider)
    .eq('mode', event.mode)
    .eq('external_invoice_id', event.externalReference)
    .maybeSingle();

  const nextRetryAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const graceExpiresAt = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();

  if (existingCase?.id) {
    const { data: updated, error: updateError } = await supabase
      .from('dunning_cases')
      .update({
        status: 'retrying',
        failure_code: event.normalizedReason,
        failure_reason: event.rawFailureMessage ?? event.rawFailureCode ?? event.normalizedReason,
        attempt_count: (existingCase.attempt_count ?? 1) + 1,
        next_retry_at: nextRetryAt,
        last_event_id: insertedEvent?.id ?? null,
        updated_at: nowIso,
      })
      .eq('id', existingCase.id)
      .select('id')
      .single();

    if (updateError) {
      throw new Error(`dunning_cases update failed: ${updateError.message}`);
    }

    return updated;
  }

  // 3. Create new dunning case using exact live table columns
  const { data: created, error: insertError } = await supabase
    .from('dunning_cases')
    .insert({
      id: crypto.randomUUID(),
      tenant_id: event.tenantId,
      provider: event.provider,
      mode: event.mode,
      external_invoice_id: event.externalReference,
      external_customer_id: event.customerExternalId,
      customer_email: event.customerEmail,
      amount_minor: event.amountMinor,
      recovered_amount_minor: 0,
      currency: event.currency,
      status: 'retrying',
      failure_code: event.normalizedReason,
      failure_reason: event.rawFailureMessage ?? event.rawFailureCode ?? event.normalizedReason,
      attempt_count: 1,
      next_retry_at: nextRetryAt,
      grace_expires_at: graceExpiresAt,
      last_event_id: insertedEvent?.id ?? null,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select('id')
    .single();

  if (insertError) {
    throw new Error(`dunning_cases insert failed: ${insertError.message}`);
  }

  return created;
}