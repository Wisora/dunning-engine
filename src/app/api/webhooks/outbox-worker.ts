import type { SupabaseClient } from '@supabase/supabase-js';
import {
  resolveDunningTransition,
  type DunningEventRecord,
  type DunningStatus,
} from './dunning-state';
import {
  genericWebhookSchema,
  type GenericWebhookPayload,
} from './schema';

const DUNNING_CASE_COLUMNS =
  'id, status, last_event_id, external_invoice_id, external_subscription_id, external_customer_id, attempt_count, recovered_amount_minor, mode';
const MAX_BACKOFF_MS = 15 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const PG_UNIQUE_VIOLATION = '23505';

export interface ClaimedOutboxJob {
  job_id: string;
  tenant_id: string;
  webhook_event_id: string;
  event_id: string;
  event_type: GenericWebhookPayload['event_type'];
  occurred_at: string;
  attempts: number;
  payload: unknown;
}

export interface OutboxWorkerOptions {
  workerId: string;
  batchSize?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
  baseRetryDelayMs?: number;
  pollIntervalMs?: number;
  nowMs?: () => number;
}

export interface OutboxBatchSummary {
  claimed: number;
  completed: number;
  ignoredStale: number;
  retried: number;
  deadLettered: number;
}

interface DunningCaseRow {
  id: string;
  status: DunningStatus;
  last_event_id: string | null;
  external_invoice_id: string;
  external_subscription_id: string | null;
  external_customer_id: string | null;
  attempt_count: number;
  recovered_amount_minor: number;
  mode: string;
}

interface PreviousWebhookEventRow {
  event_type: string;
  occurred_at: string | null;
  received_at: string;
  payload: unknown;
}

type WebhookLifecycleStatus = 'processed' | 'ignored_stale' | 'dead_letter';

function resolveSubscriptionKey(payload: GenericWebhookPayload): string {
  return (
    payload.payment.subscription_id ??
    payload.payment.invoice_id ??
    payload.payment.id
  );
}

function resolveInvoiceKey(payload: GenericWebhookPayload): string {
  return payload.payment.invoice_id ?? payload.payment.id;
}

function resolveGatewayMode(payload: GenericWebhookPayload): 'test' | 'live' {
  const candidate = (payload as { mode?: unknown }).mode;
  return candidate === 'live' ? 'live' : 'test';
}

function normalizeCurrency(currency: string | undefined): string {
  const normalized = (currency ?? 'ZAR').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : 'ZAR';
}

function extractSequenceFromPayload(payload: unknown): number | undefined {
  if (typeof payload !== 'object' || payload === null) {
    return undefined;
  }
  const record = payload as {
    sequence?: unknown;
    payment?: { attempt_number?: unknown };
  };
  if (typeof record.sequence === 'number' && Number.isFinite(record.sequence)) {
    return record.sequence;
  }
  if (
    typeof record.payment?.attempt_number === 'number' &&
    Number.isFinite(record.payment.attempt_number)
  ) {
    return record.payment.attempt_number;
  }
  return undefined;
}

function computeBackoffIso(
  attempts: number,
  baseDelayMs: number,
  nowMs: number
): string {
  const exponent = Math.min(Math.max(attempts - 1, 0), 8);
  const delayMs = Math.min(baseDelayMs * 2 ** exponent, MAX_BACKOFF_MS);
  return new Date(nowMs + delayMs).toISOString();
}

function mapDunningCaseStatus(nextStatus: DunningStatus): string {
  switch (nextStatus) {
    case 'healthy':
      return 'recovered';
    case 'past_due':
      return 'open';
    case 'canceled':
      return 'canceled';
    default:
      return 'open';
  }
}

async function loadPreviousEventRecord(
  supabase: SupabaseClient,
  tenantId: string,
  lastEventId: string | null
): Promise<DunningEventRecord | null> {
  if (!lastEventId) {
    return null;
  }

  const { data, error } = await supabase
    .from('webhook_events')
    .select('event_type, occurred_at, received_at, payload')
    .eq('id', lastEventId)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (error || !data) {
    return null;
  }

  const prev = data as PreviousWebhookEventRow;
  const parsed = genericWebhookSchema.safeParse(prev.payload);
  const eventType = (
    parsed.success ? parsed.data.event_type : prev.event_type
  ) as GenericWebhookPayload['event_type'];

  return {
    eventType,
    occurredAt: prev.occurred_at ?? prev.received_at,
    sequence: parsed.success
      ? extractSequenceFromPayload(parsed.data)
      : extractSequenceFromPayload(prev.payload),
  };
}

async function loadOrCreateDunningCase(
  supabase: SupabaseClient,
  tenantId: string,
  payload: GenericWebhookPayload,
  nowIso: string
): Promise<DunningCaseRow> {
  const subscriptionId = resolveSubscriptionKey(payload);
  const invoiceId = resolveInvoiceKey(payload);
  const mode = resolveGatewayMode(payload);

  const { data: existing, error: selectError } = await supabase
    .from('dunning_cases')
    .select(DUNNING_CASE_COLUMNS)
    .eq('tenant_id', tenantId)
    .eq('provider', 'generic')
    .eq('mode', mode)
    .eq('external_subscription_id', subscriptionId)
    .maybeSingle();

  if (selectError) {
    throw new Error(`Failed to load dunning_cases: ${selectError.message}`);
  }
  if (existing) {
    return existing as DunningCaseRow;
  }

  const amountMinor = Math.max(0, Math.round(payload.payment.amount_minor ?? 0));
  const attemptCount = Math.max(1, payload.payment.attempt_number ?? 1);

  const { data: inserted, error: insertError } = await supabase
    .from('dunning_cases')
    .insert({
      tenant_id: tenantId,
      provider: 'generic',
      mode,
      external_invoice_id: invoiceId,
      external_subscription_id: subscriptionId,
      external_customer_id: payload.customer.external_id ?? null,
      customer_email: payload.customer.email ?? 'unknown@example.invalid',
      customer_name: payload.customer.name ?? null,
      amount_minor: amountMinor,
      recovered_amount_minor: 0,
      currency: normalizeCurrency(payload.payment.currency),
      status: 'open',
      attempt_count: attemptCount,
      failure_code: payload.payment.failure?.code ?? null,
      failure_reason: payload.payment.failure?.message ?? null,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select(DUNNING_CASE_COLUMNS)
    .single();

  if (!insertError) {
    return inserted as DunningCaseRow;
  }

  if (insertError.code === PG_UNIQUE_VIOLATION) {
    const { data: raced, error: raceError } = await supabase
      .from('dunning_cases')
      .select(DUNNING_CASE_COLUMNS)
      .eq('tenant_id', tenantId)
      .eq('provider', 'generic')
      .eq('mode', mode)
      .eq('external_subscription_id', subscriptionId)
      .single();

    if (raceError) {
      throw new Error(
        `Failed to reload raced dunning_cases row: ${raceError.message}`
      );
    }
    return raced as DunningCaseRow;
  }

  throw new Error(`Failed to create dunning_cases row: ${insertError.message}`);
}

async function updateWebhookEventStatus(
  supabase: SupabaseClient,
  tenantId: string,
  webhookEventId: string,
  status: WebhookLifecycleStatus,
  nowIso: string,
  errorMessage?: string
): Promise<void> {
  const patch: {
    processing_status: WebhookLifecycleStatus;
    status: WebhookLifecycleStatus;
    processed_at: string;
    error_message?: string;
  } = {
    processing_status: status,
    status,
    processed_at: nowIso,
  };

  if (errorMessage !== undefined) {
    patch.error_message = errorMessage.slice(0, 1000);
  }

  const { error } = await supabase
    .from('webhook_events')
    .update(patch)
    .eq('id', webhookEventId)
    .eq('tenant_id', tenantId);

  if (error) {
    throw new Error(
      `webhook_events update (${status}) failed: ${error.message}`
    );
  }
}

export async function processOutboxBatch(
  supabase: SupabaseClient,
  options: OutboxWorkerOptions
): Promise<OutboxBatchSummary> {
  const batchSize = options.batchSize ?? 25;
  const leaseSeconds = options.leaseSeconds ?? 300;
  const maxAttempts = options.maxAttempts ?? 6;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? 15_000;
  const nowMs = options.nowMs ?? (() => Date.now());

  const summary: OutboxBatchSummary = {
    claimed: 0,
    completed: 0,
    ignoredStale: 0,
    retried: 0,
    deadLettered: 0,
  };

  const { data, error } = await supabase.rpc('claim_webhook_outbox_jobs', {
    p_worker_id: options.workerId,
    p_batch_size: batchSize,
    p_lease_seconds: leaseSeconds,
  });

  if (error) {
    throw new Error(`claim_webhook_outbox_jobs failed: ${error.message}`);
  }

  const jobs = (data ?? []) as ClaimedOutboxJob[];
  summary.claimed = jobs.length;

  for (const job of jobs) {
    const nowIso = new Date(nowMs()).toISOString();

    try {
      const parsed = genericWebhookSchema.safeParse(job.payload);
      if (!parsed.success) {
        throw new Error(
          `Invalid stored webhook payload for event ${job.event_id}`
        );
      }

      const payload = parsed.data;
      const dunningCase = await loadOrCreateDunningCase(
        supabase,
        job.tenant_id,
        payload,
        nowIso
      );

      const lastEvent = await loadPreviousEventRecord(
        supabase,
        job.tenant_id,
        dunningCase.last_event_id
      );

      const incomingEvent: DunningEventRecord = {
        eventType: payload.event_type,
        occurredAt: payload.occurred_at,
        sequence: extractSequenceFromPayload(payload),
      };

      const transition = resolveDunningTransition(
        dunningCase.status,
        lastEvent,
        incomingEvent
      );

      if (transition.accept) {
        const mappedStatus = mapDunningCaseStatus(transition.nextStatus);
        const amountMinor = Math.max(
          0,
          Math.round(payload.payment.amount_minor ?? 0)
        );
        const isRecovered = mappedStatus === 'recovered';

        const { error: caseUpdateError } = await supabase
          .from('dunning_cases')
          .update({
            status: mappedStatus,
            last_event_id: job.webhook_event_id,
            external_invoice_id: resolveInvoiceKey(payload),
            external_customer_id:
              payload.customer.external_id ?? dunningCase.external_customer_id,
            attempt_count: Math.max(
              dunningCase.attempt_count,
              payload.payment.attempt_number ?? 1
            ),
            failure_code: payload.payment.failure?.code ?? null,
            failure_reason: payload.payment.failure?.message ?? null,
            recovered_amount_minor: isRecovered
              ? Math.max(dunningCase.recovered_amount_minor, amountMinor)
              : dunningCase.recovered_amount_minor,
            recovered_at: isRecovered ? nowIso : null,
            updated_at: nowIso,
          })
          .eq('id', dunningCase.id)
          .eq('tenant_id', job.tenant_id);

        if (caseUpdateError) {
          throw new Error(
            `dunning_cases update failed: ${caseUpdateError.message}`
          );
        }

        await updateWebhookEventStatus(
          supabase,
          job.tenant_id,
          job.webhook_event_id,
          'processed',
          nowIso
        );
      } else {
        summary.ignoredStale += 1;
        await updateWebhookEventStatus(
          supabase,
          job.tenant_id,
          job.webhook_event_id,
          'ignored_stale',
          nowIso
        );
      }

      const { error: jobDoneError } = await supabase
        .from('webhook_outbox_jobs')
        .update({
          status: 'completed',
          locked_at: null,
          locked_by: null,
          last_error: null,
          updated_at: nowIso,
        })
        .eq('id', job.job_id)
        .eq('locked_by', options.workerId);

      if (jobDoneError) {
        throw new Error(
          `webhook_outbox_jobs completion failed: ${jobDoneError.message}`
        );
      }

      summary.completed += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isDeadLetter = job.attempts >= maxAttempts;
      const nextStatus = isDeadLetter ? 'dead_letter' : 'failed';

      const { error: jobFailError } = await supabase
        .from('webhook_outbox_jobs')
        .update({
          status: nextStatus,
          run_after: computeBackoffIso(job.attempts, baseRetryDelayMs, nowMs()),
          locked_at: null,
          locked_by: null,
          last_error: message.slice(0, 1000),
          updated_at: nowIso,
        })
        .eq('id', job.job_id)
        .eq('locked_by', options.workerId);

      if (jobFailError) {
        console.error('Failed to update outbox job failure state', {
          jobId: job.job_id,
          error: jobFailError.message,
        });
      }

      if (isDeadLetter) {
        summary.deadLettered += 1;
        try {
          await updateWebhookEventStatus(
            supabase,
            job.tenant_id,
            job.webhook_event_id,
            'dead_letter',
            nowIso,
            message
          );
        } catch (eventErr) {
          console.error('Failed to mark webhook event dead_letter', {
            webhookEventId: job.webhook_event_id,
            error:
              eventErr instanceof Error ? eventErr.message : String(eventErr),
          });
        }
      } else {
        summary.retried += 1;
      }
    }
  }

  return summary;
}

export async function runOutboxWorkerLoop(
  supabase: SupabaseClient,
  options: OutboxWorkerOptions,
  signal?: AbortSignal
): Promise<void> {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  while (!signal?.aborted) {
    const summary = await processOutboxBatch(supabase, options);

    if (summary.claimed === 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollIntervalMs);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });
    }
  }
}