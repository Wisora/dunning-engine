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
  'id, status, last_event_id, last_event_type, last_event_occurred_at, last_event_sequence';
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
  last_event_type: GenericWebhookPayload['event_type'] | null;
  last_event_occurred_at: string | null;
  last_event_sequence: number | null;
}

function resolveSubscriptionKey(payload: GenericWebhookPayload): string {
  return (
    payload.payment.subscription_id ??
    payload.payment.invoice_id ??
    payload.payment.id
  );
}

function extractSequence(payload: GenericWebhookPayload): number | undefined {
  const maybeSeq = (payload as { sequence?: unknown }).sequence;
  if (typeof maybeSeq === 'number' && Number.isFinite(maybeSeq)) {
    return maybeSeq;
  }
  return payload.payment.attempt_number;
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

async function loadOrCreateDunningCase(
  supabase: SupabaseClient,
  tenantId: string,
  payload: GenericWebhookPayload
): Promise<DunningCaseRow> {
  const subscriptionId = resolveSubscriptionKey(payload);

  const { data: existing, error: selectError } = await supabase
    .from('dunning_cases')
    .select(DUNNING_CASE_COLUMNS)
    .eq('tenant_id', tenantId)
    .eq('subscription_id', subscriptionId)
    .maybeSingle();

  if (selectError) {
    throw new Error(`Failed to load dunning_cases: ${selectError.message}`);
  }
  if (existing) {
    return existing as DunningCaseRow;
  }

  const { data: inserted, error: insertError } = await supabase
    .from('dunning_cases')
    .insert({
      tenant_id: tenantId,
      provider: 'generic',
      subscription_id: subscriptionId,
      customer_external_id: payload.customer.external_id,
      status: 'healthy' satisfies DunningStatus,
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
      .eq('subscription_id', subscriptionId)
      .single();

    if (raceError) {
      throw new Error(`Failed to reload raced dunning_cases row: ${raceError.message}`);
    }
    return raced as DunningCaseRow;
  }

  throw new Error(`Failed to create dunning_cases row: ${insertError.message}`);
}

async function updateWebhookEventStatus(
  supabase: SupabaseClient,
  tenantId: string,
  webhookEventId: string,
  status: 'processed' | 'ignored_stale' | 'dead_letter'
): Promise<void> {
  const { error } = await supabase
    .from('webhook_events')
    .update({ status })
    .eq('id', webhookEventId)
    .eq('tenant_id', tenantId);

  if (error) {
    throw new Error(`webhook_events update (${status}) failed: ${error.message}`);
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
        throw new Error(`Invalid stored webhook payload for event ${job.event_id}`);
      }

      const payload = parsed.data;
      const dunningCase = await loadOrCreateDunningCase(supabase, job.tenant_id, payload);

      const lastEvent: DunningEventRecord | null =
        dunningCase.last_event_type && dunningCase.last_event_occurred_at
          ? {
              eventType: dunningCase.last_event_type,
              occurredAt: dunningCase.last_event_occurred_at,
              sequence: dunningCase.last_event_sequence ?? undefined,
            }
          : null;

      const incomingEvent: DunningEventRecord = {
        eventType: payload.event_type,
        occurredAt: payload.occurred_at,
        sequence: extractSequence(payload),
      };

      const transition = resolveDunningTransition(
        dunningCase.status,
        lastEvent,
        incomingEvent
      );

      if (transition.accept) {
        const { error: caseUpdateError } = await supabase
          .from('dunning_cases')
          .update({
            provider: 'generic',
            status: transition.nextStatus,
            last_event_id: job.webhook_event_id,
            last_event_type: payload.event_type,
            last_event_occurred_at: payload.occurred_at,
            last_event_sequence: incomingEvent.sequence ?? null,
            updated_at: nowIso,
          })
          .eq('id', dunningCase.id)
          .eq('tenant_id', job.tenant_id);

        if (caseUpdateError) {
          throw new Error(`dunning_cases update failed: ${caseUpdateError.message}`);
        }

        await updateWebhookEventStatus(
          supabase,
          job.tenant_id,
          job.webhook_event_id,
          'processed'
        );
      } else {
        summary.ignoredStale += 1;
        await updateWebhookEventStatus(
          supabase,
          job.tenant_id,
          job.webhook_event_id,
          'ignored_stale'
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
        .eq('id', job.job_id);

      if (jobDoneError) {
        throw new Error(`webhook_outbox_jobs completion failed: ${jobDoneError.message}`);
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
        .eq('id', job.job_id);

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
            'dead_letter'
          );
        } catch (eventErr) {
          console.error('Failed to mark webhook event dead_letter', {
            webhookEventId: job.webhook_event_id,
            error: eventErr instanceof Error ? eventErr.message : String(eventErr),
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