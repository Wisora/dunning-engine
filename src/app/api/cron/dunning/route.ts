import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database.types';
import { executeGatewayRetry } from '@/lib/dunning/retry-charge';
import { processOutboxBatch } from '@/app/api/webhooks/outbox-worker';

export const runtime = 'nodejs';
export const maxDuration = 60;

const TIME_BUDGET_MS = 45_000;
const MAX_OUTBOX_BATCHES = 6;
const MAX_RETRY_ATTEMPTS = 4;
const BATCH_LIMIT = 50;
const OUTBOX_BATCH_SIZE = 50;
const OUTBOX_LEASE_SECONDS = 300;
const RETRY_LEASE_SECONDS = 300;
const MS_PER_HOUR = 60 * 60 * 1000;
const MAX_BACKOFF_HOURS = 72;
const INITIAL_BACKOFF_HOURS = 24;

type ServiceSupabaseClient = ReturnType<typeof createClient<Database>>;
type DueDunningCase = Database['public']['Tables']['dunning_cases']['Row'];
type DunningCaseUpdate = Database['public']['Tables']['dunning_cases']['Update'];
type ActiveCaseStatus = 'pending' | 'retrying';

interface UpdateDunningCaseFilter {
  id: string;
  tenantId: string;
  lockedBy?: string;
  statuses?: ActiveCaseStatus[];
}

type DunningCasesFilterBuilder = {
  eq: (column: string, value: string) => DunningCasesFilterBuilder;
  in: (column: string, values: string[]) => DunningCasesFilterBuilder;
  select: (columns: 'id') => PromiseLike<{
    data: Array<{ id: string }> | null;
    error: { message: string } | null;
  }>;
};

type DunningCasesTable = {
  update: (values: DunningCaseUpdate) => {
    eq: (column: string, value: string) => DunningCasesFilterBuilder;
  };
};

function getServiceRoleClient(): ServiceSupabaseClient {
  const url =
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ??
    process.env.SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) {
    throw new Error('Missing Supabase URL or service role key');
  }

  return createClient<Database>(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAuthorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    return process.env.NODE_ENV !== 'production';
  }

  const authHeader = req.headers.get('authorization');
  const bearerToken = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const headerSecret = req.headers.get('x-cron-secret')?.trim();

  return (
    (bearerToken ? timingSafeEqualString(bearerToken, secret) : false) ||
    (headerSecret ? timingSafeEqualString(headerSecret, secret) : false)
  );
}

function computeNextRetryIso(nextAttemptNumber: number, nowMs: number): string {
  const backoffHours = Math.min(
    MAX_BACKOFF_HOURS,
    INITIAL_BACKOFF_HOURS * Math.pow(2, Math.max(0, nextAttemptNumber - 1))
  );
  return new Date(nowMs + backoffHours * MS_PER_HOUR).toISOString();
}

function isTimeBudgetExhausted(startedAtMs: number): boolean {
  return Date.now() - startedAtMs >= TIME_BUDGET_MS;
}

async function updateDunningCase(
  supabase: ServiceSupabaseClient,
  filter: UpdateDunningCaseFilter,
  patch: DunningCaseUpdate
): Promise<{ updatedIds: string[]; errorMessage: string | null }> {
  const table = supabase.from('dunning_cases') as unknown as DunningCasesTable;

  let query: DunningCasesFilterBuilder = table
    .update(patch)
    .eq('id', filter.id)
    .eq('tenant_id', filter.tenantId);

  if (filter.lockedBy) {
    query = query.eq('retry_locked_by', filter.lockedBy);
  }
  if (filter.statuses && filter.statuses.length > 0) {
    query = query.in('status', filter.statuses);
  }

  const { data, error } = await query.select('id');
  if (error) {
    return { updatedIds: [], errorMessage: error.message };
  }

  return { updatedIds: (data ?? []).map((row) => row.id), errorMessage: null };
}

async function releaseLease(
  supabase: ServiceSupabaseClient,
  caseItem: DueDunningCase,
  workerId: string,
  nowIso: string
): Promise<void> {
  const { errorMessage } = await updateDunningCase(
    supabase,
    { id: caseItem.id, tenantId: caseItem.tenant_id, lockedBy: workerId },
    {
      retry_locked_by: null,
      retry_locked_until: null,
      updated_at: nowIso,
    }
  );
  if (errorMessage) {
    console.error('Failed to release dunning case lease', {
      caseId: caseItem.id,
      workerId,
      error: errorMessage,
    });
  }
}

export async function GET(req: Request) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const workerId = `cron-${crypto.randomUUID()}`;
  const startedAtMs = Date.now();
  const nowIso = new Date(startedAtMs).toISOString();

  try {
    const supabase = getServiceRoleClient();

    // 0. Drain pending webhook outbox jobs before evaluating retries/expirations
    const outboxTotals = {
      claimed: 0,
      completed: 0,
      ignoredStale: 0,
      retried: 0,
      deadLettered: 0,
      batches: 0,
      stoppedReason: 'empty_queue' as 'empty_queue' | 'time_budget' | 'max_batches',
    };

    for (let i = 0; i < MAX_OUTBOX_BATCHES; i += 1) {
      if (isTimeBudgetExhausted(startedAtMs)) {
        outboxTotals.stoppedReason = 'time_budget';
        break;
      }

      const batch = await processOutboxBatch(supabase, {
        workerId,
        batchSize: OUTBOX_BATCH_SIZE,
        leaseSeconds: OUTBOX_LEASE_SECONDS,
        nowMs: () => Date.now(),
      });

      outboxTotals.batches += 1;
      outboxTotals.claimed += batch.claimed;
      outboxTotals.completed += batch.completed;
      outboxTotals.ignoredStale += batch.ignoredStale;
      outboxTotals.retried += batch.retried;
      outboxTotals.deadLettered += batch.deadLettered;

      if (batch.claimed === 0) {
        outboxTotals.stoppedReason = 'empty_queue';
        break;
      }

      if (i === MAX_OUTBOX_BATCHES - 1) {
        outboxTotals.stoppedReason = 'max_batches';
      }
    }

    // 1. Expire cases whose grace period has ended (idempotent status fence)
    let expiredCount = 0;
    if (!isTimeBudgetExhausted(startedAtMs)) {
      const { data: expiredCases, error: expiredSelectError } = await supabase
        .from('dunning_cases')
        .select('id, tenant_id')
        .in('status', ['pending', 'retrying'])
        .not('grace_expires_at', 'is', null)
        .lte('grace_expires_at', nowIso)
        .limit(BATCH_LIMIT);

      if (expiredSelectError) {
        return NextResponse.json({ error: expiredSelectError.message }, { status: 500 });
      }

      const expiredRows = expiredCases ?? [];
      if (expiredRows.length > 0) {
        const results = await Promise.all(
          expiredRows.map((row) =>
            updateDunningCase(
              supabase,
              {
                id: row.id,
                tenantId: row.tenant_id,
                statuses: ['pending', 'retrying'],
              },
              {
                status: 'failed',
                next_retry_at: null,
                retry_locked_by: null,
                retry_locked_until: null,
                updated_at: nowIso,
              }
            )
          )
        );

        for (const res of results) {
          if (res.errorMessage) {
            return NextResponse.json({ error: res.errorMessage }, { status: 500 });
          }
          expiredCount += res.updatedIds.length;
        }
      }
    }

    // 2. Atomically claim and process due retries for active 'retrying' cases
    let claimedRetriesCount = 0;
    let retriedCount = 0;
    let recoveredCount = 0;
    let exhaustedToFailedCount = 0;
    let skippedDueToTimeBudget = false;
    const errors: { caseId: string; error: string }[] = [];

    if (!isTimeBudgetExhausted(startedAtMs)) {
      const { data: claimedCases, error: claimError } = await supabase.rpc(
        'claim_due_dunning_cases',
        {
          p_worker_id: workerId,
          p_lease_seconds: RETRY_LEASE_SECONDS,
          p_limit: BATCH_LIMIT,
          p_now: nowIso,
        }
      );

      if (claimError) {
        return NextResponse.json({ error: claimError.message }, { status: 500 });
      }

      const dueCases = claimedCases ?? [];
      claimedRetriesCount = dueCases.length;

      for (const c of dueCases) {
        const iterationNowMs = Date.now();
        const iterationNowIso = new Date(iterationNowMs).toISOString();

        if (isTimeBudgetExhausted(startedAtMs)) {
          skippedDueToTimeBudget = true;
          await releaseLease(supabase, c, workerId, iterationNowIso);
          continue;
        }

        const currentAttempt = Number(c.attempt_count ?? 1) || 1;
        const nextAttempt = currentAttempt + 1;

        const graceExpiresMs = c.grace_expires_at ? Date.parse(c.grace_expires_at) : NaN;
        const graceAlreadyPassed =
          Number.isFinite(graceExpiresMs) && graceExpiresMs <= iterationNowMs;

        if (graceAlreadyPassed || nextAttempt > MAX_RETRY_ATTEMPTS) {
          const { updatedIds, errorMessage } = await updateDunningCase(
            supabase,
            { id: c.id, tenantId: c.tenant_id, lockedBy: workerId },
            {
              status: 'failed',
              attempt_count: nextAttempt,
              next_retry_at: null,
              retry_locked_by: null,
              retry_locked_until: null,
              updated_at: iterationNowIso,
            }
          );

          if (errorMessage) {
            errors.push({ caseId: c.id, error: errorMessage });
          } else if (updatedIds.length > 0) {
            exhaustedToFailedCount += 1;
          }
          continue;
        }

        let retryOutcome: { attempted: boolean; recoveredNow: boolean; reason?: string };
        try {
          retryOutcome = await executeGatewayRetry(supabase, c, nextAttempt);
        } catch (retryErr: unknown) {
          const msg = retryErr instanceof Error ? retryErr.message : 'Gateway retry failed';
          errors.push({ caseId: c.id, error: msg });

          await releaseLease(supabase, c, workerId, iterationNowIso);
          continue;
        }

        if (retryOutcome.recoveredNow) {
          const { updatedIds, errorMessage } = await updateDunningCase(
            supabase,
            { id: c.id, tenantId: c.tenant_id, lockedBy: workerId },
            {
              status: 'recovered',
              recovered_amount_minor: c.amount_minor,
              recovered_at: iterationNowIso,
              attempt_count: nextAttempt,
              next_retry_at: null,
              retry_locked_by: null,
              retry_locked_until: null,
              updated_at: iterationNowIso,
            }
          );

          if (errorMessage) {
            errors.push({ caseId: c.id, error: errorMessage });
          } else if (updatedIds.length > 0) {
            recoveredCount += 1;
          }
          continue;
        }

        const candidateNextRetryIso = computeNextRetryIso(nextAttempt, iterationNowMs);
        const clampedNextRetryIso =
          Number.isFinite(graceExpiresMs) && Date.parse(candidateNextRetryIso) > graceExpiresMs
            ? new Date(graceExpiresMs).toISOString()
            : candidateNextRetryIso;

        const { updatedIds, errorMessage } = await updateDunningCase(
          supabase,
          { id: c.id, tenantId: c.tenant_id, lockedBy: workerId },
          {
            attempt_count: nextAttempt,
            next_retry_at: clampedNextRetryIso,
            retry_locked_by: null,
            retry_locked_until: null,
            ...(retryOutcome.reason ? { failure_reason: retryOutcome.reason } : {}),
            updated_at: iterationNowIso,
          }
        );

        if (errorMessage) {
          errors.push({ caseId: c.id, error: errorMessage });
        } else if (updatedIds.length > 0) {
          retriedCount += 1;
        }
      }
    }

    return NextResponse.json({
      ok: true,
      workerId,
      ranAt: nowIso,
      durationMs: Date.now() - startedAtMs,
      skippedDueToTimeBudget,
      outbox: outboxTotals,
      expiredCount,
      claimedRetriesCount,
      retriedCount,
      recoveredCount,
      exhaustedToFailedCount,
      errors,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Cron execution failed';
    console.error('Cron route failed', {
      workerId,
      durationMs: Date.now() - startedAtMs,
      error: message,
    });
    return NextResponse.json({ error: message, workerId }, { status: 500 });
  }
}

export async function POST(req: Request) {
  return GET(req);
}