import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database.types';
import { executeGatewayRetry } from '@/lib/dunning/retry-charge';
import { processOutboxBatch } from '@/app/api/webhooks/outbox-worker';

export const runtime = 'nodejs';
export const maxDuration = 60;

const MAX_RETRY_ATTEMPTS = 4;
const BATCH_LIMIT = 50;
const OUTBOX_BATCH_SIZE = 50;
const OUTBOX_LEASE_SECONDS = 300;

function getServiceRoleClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    throw new Error('Missing Supabase URL or service role key');
  }

  return createClient<Database>(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function isAuthorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    // Allow in non-production if CRON_SECRET is not set; require in production
    return process.env.NODE_ENV !== 'production';
  }

  const authHeader = req.headers.get('authorization');
  const bearerToken = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const headerSecret = req.headers.get('x-cron-secret')?.trim();

  return bearerToken === secret || headerSecret === secret;
}

function computeNextRetryIso(nextAttemptNumber: number, nowMs: number): string {
  const backoffHours = Math.min(72, 24 * Math.pow(2, Math.max(0, nextAttemptNumber - 1)));
  return new Date(nowMs + backoffHours * 60 * 60 * 1000).toISOString();
}

export async function GET(req: Request) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const supabase = getServiceRoleClient();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // 0. Drain pending webhook outbox jobs before evaluating retries/expirations
    const workerId =
      process.env.VERCEL_DEPLOYMENT_ID ??
      process.env.VERCEL_REGION ??
      `cron-${process.pid}`;

    const outbox = await processOutboxBatch(supabase, {
      workerId,
      batchSize: OUTBOX_BATCH_SIZE,
      leaseSeconds: OUTBOX_LEASE_SECONDS,
      nowMs: () => nowMs,
    });

    // 1. Expire cases whose grace period has ended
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

    let expiredCount = 0;
    const expiredRows = expiredCases ?? [];

    if (expiredRows.length > 0) {
      const results = await Promise.all(
        expiredRows.map((row) =>
          supabase
            .from('dunning_cases')
            .update({
              status: 'failed',
              next_retry_at: null,
              updated_at: nowIso,
            })
            .eq('id', row.id)
            .eq('tenant_id', row.tenant_id)
            .select('id')
        )
      );

      for (const res of results) {
        if (res.error) {
          return NextResponse.json({ error: res.error.message }, { status: 500 });
        }
        expiredCount += res.data?.length ?? 0;
      }
    }

    // 2. Process due retries for active 'retrying' cases
    const { data: dueCases, error: dueSelectError } = await supabase
      .from('dunning_cases')
      .select(
        'id, tenant_id, provider, mode, external_invoice_id, external_customer_id, customer_email, amount_minor, currency, attempt_count, grace_expires_at, last_event_id'
      )
      .eq('status', 'retrying')
      .not('next_retry_at', 'is', null)
      .lte('next_retry_at', nowIso)
      .order('next_retry_at', { ascending: true })
      .limit(BATCH_LIMIT);

    if (dueSelectError) {
      return NextResponse.json({ error: dueSelectError.message }, { status: 500 });
    }

    let retriedCount = 0;
    let recoveredCount = 0;
    let exhaustedToFailedCount = 0;
    const errors: { caseId: string; error: string }[] = [];

    for (const c of dueCases ?? []) {
      const currentAttempt = Number(c.attempt_count ?? 1) || 1;
      const nextAttempt = currentAttempt + 1;

      const graceExpiresMs = c.grace_expires_at ? Date.parse(c.grace_expires_at) : NaN;
      const graceAlreadyPassed = Number.isFinite(graceExpiresMs) && graceExpiresMs <= nowMs;

      if (graceAlreadyPassed || nextAttempt > MAX_RETRY_ATTEMPTS) {
        const { error: failErr } = await supabase
          .from('dunning_cases')
          .update({
            status: 'failed',
            attempt_count: nextAttempt,
            next_retry_at: null,
            updated_at: nowIso,
          })
          .eq('id', c.id)
          .eq('tenant_id', c.tenant_id);

        if (failErr) {
          errors.push({ caseId: c.id, error: failErr.message });
        } else {
          exhaustedToFailedCount += 1;
        }
        continue;
      }

      let retryOutcome: { attempted: boolean; recoveredNow: boolean; reason?: string } = {
        attempted: false,
        recoveredNow: false,
      };

      try {
        retryOutcome = await executeGatewayRetry(supabase, c, nextAttempt);
      } catch (retryErr: unknown) {
        const msg = retryErr instanceof Error ? retryErr.message : 'Gateway retry failed';
        errors.push({ caseId: c.id, error: msg });
      }

      if (retryOutcome.recoveredNow) {
        const { error: recoverErr } = await supabase
          .from('dunning_cases')
          .update({
            status: 'recovered',
            recovered_amount_minor: c.amount_minor,
            recovered_at: nowIso,
            attempt_count: nextAttempt,
            next_retry_at: null,
            updated_at: nowIso,
          })
          .eq('id', c.id)
          .eq('tenant_id', c.tenant_id);

        if (recoverErr) {
          errors.push({ caseId: c.id, error: recoverErr.message });
        } else {
          recoveredCount += 1;
        }
        continue;
      }

      const candidateNextRetryIso = computeNextRetryIso(nextAttempt, nowMs);
      const clampedNextRetryIso =
        Number.isFinite(graceExpiresMs) && Date.parse(candidateNextRetryIso) > graceExpiresMs
          ? new Date(graceExpiresMs).toISOString()
          : candidateNextRetryIso;

      const { error: retryUpdateErr } = await supabase
        .from('dunning_cases')
        .update({
          attempt_count: nextAttempt,
          next_retry_at: clampedNextRetryIso,
          ...(retryOutcome.reason ? { failure_reason: retryOutcome.reason } : {}),
          updated_at: nowIso,
        })
        .eq('id', c.id)
        .eq('tenant_id', c.tenant_id);

      if (retryUpdateErr) {
        errors.push({ caseId: c.id, error: retryUpdateErr.message });
      } else {
        retriedCount += 1;
      }
    }

    return NextResponse.json({
      ok: true,
      ranAt: nowIso,
      outbox,
      expiredCount,
      retriedCount,
      recoveredCount,
      exhaustedToFailedCount,
      errors,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Cron execution failed';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  return GET(req);
}