import { createClient } from '@supabase/supabase-js';
import type { NormalizedPaymentFailureEvent } from './types';

function getServiceRoleClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    {
      auth: { persistSession: false, autoRefreshToken: false },
    }
  );
}

export async function ingestPaymentFailure(event: NormalizedPaymentFailureEvent) {
  const supabase = getServiceRoleClient();
  const currencyCode = event.currency.toUpperCase();

  // 1. Record raw webhook delivery idempotently
  const { error: webhookErr } = await supabase
    .from('webhook_events')
    .upsert(
      {
        tenant_id: event.tenantId,
        provider: event.provider,
        mode: event.mode,
        external_event_id: event.externalEventId,
        event_type: 'payment.failed',
        payload: event.rawPayload,
        occurred_at: event.occurredAt,
      },
      {
        onConflict: 'tenant_id,provider,external_event_id',
        ignoreDuplicates: true,
      }
    );

  if (webhookErr) {
    throw new Error(`Failed writing webhook_events: ${webhookErr.message}`);
  }

  // 2. Upsert active dunning case for this gateway reference
  const { data: dunningCase, error: caseErr } = await supabase
    .from('dunning_cases')
    .upsert(
      {
        tenant_id: event.tenantId,
        provider: event.provider,
        mode: event.mode,
        external_reference: event.externalReference,
        customer_email: event.customerEmail,
        customer_external_id: event.customerExternalId,
        amount_minor: event.amountMinor,
        currency: currencyCode,
        failure_code: event.rawFailureCode,
        failure_reason: event.normalizedReason,
        status: 'open',
        last_failed_at: event.occurredAt,
      },
      {
        onConflict: 'tenant_id,provider,mode,external_reference',
      }
    )
    .select()
    .single();

  if (caseErr) {
    throw new Error(`Failed upserting dunning_cases: ${caseErr.message}`);
  }

  return dunningCase;
}