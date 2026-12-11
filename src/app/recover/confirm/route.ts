import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database.types';
import type { GatewayMode } from '@/lib/dunning/types';

export const runtime = 'nodejs';

function getServiceRoleClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    throw new Error('Missing Supabase URL or service role key');
  }

  return createClient<Database>(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function resolvePaystackSecret(
  supabase: ReturnType<typeof getServiceRoleClient>,
  tenantId: string,
  mode: GatewayMode
): Promise<string | null> {
  const { data: conn } = await supabase
    .from('tenant_gateway_connections')
    .select('secret_key, status')
    .eq('tenant_id', tenantId)
    .eq('provider', 'paystack')
    .eq('mode', mode)
    .maybeSingle();

  if (conn?.status === 'disabled') {
    return null;
  }

  const dbSecret =
    typeof conn?.secret_key === 'string' && conn.secret_key.trim()
      ? conn.secret_key.trim()
      : null;

  if (dbSecret) return dbSecret;

  const envSecret =
    mode === 'live'
      ? process.env.PAYSTACK_LIVE_SECRET_KEY || process.env.PAYSTACK_SECRET_KEY || null
      : process.env.PAYSTACK_TEST_SECRET_KEY || process.env.PAYSTACK_SECRET_KEY || null;

  return envSecret?.trim() || null;
}

export async function POST(req: Request) {
  try {
    let body: { token?: unknown; reference?: unknown };
    try {
      body = (await req.json()) as { token?: unknown; reference?: unknown };
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const reference = typeof body.reference === 'string' ? body.reference.trim() : '';

    if (!token || !reference) {
      return NextResponse.json(
        { error: 'Both token and reference are required' },
        { status: 400 }
      );
    }

    const supabase = getServiceRoleClient();
    const nowIso = new Date().toISOString();

    // 1. Find dunning case by id first
    const { data: dunningCase, error: caseError } = await supabase
      .from('dunning_cases')
      .select('id, tenant_id, mode, amount_minor, currency, status, grace_expires_at')
      .eq('id', token)
      .maybeSingle();

    if (caseError) {
      return NextResponse.json({ error: caseError.message }, { status: 500 });
    }

    if (dunningCase) {
      if (dunningCase.status === 'recovered') {
        return NextResponse.json({
          ok: true,
          alreadyRecovered: true,
          caseId: dunningCase.id,
        });
      }

      if (
        dunningCase.grace_expires_at &&
        Number.isFinite(Date.parse(dunningCase.grace_expires_at)) &&
        Date.parse(dunningCase.grace_expires_at) < Date.now()
      ) {
        return NextResponse.json({ error: 'Recovery link has expired' }, { status: 410 });
      }

      const mode: GatewayMode = dunningCase.mode === 'live' ? 'live' : 'test';
      const secretKey = await resolvePaystackSecret(supabase, dunningCase.tenant_id, mode);

      if (!secretKey) {
        return NextResponse.json(
          { error: 'Paystack secret key is not configured for this workspace' },
          { status: 400 }
        );
      }

      // 2. Verify transaction with Paystack API
      const verifyRes = await fetch(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${secretKey}`,
          },
          cache: 'no-store',
        }
      );

      const verifyJson = (await verifyRes.json().catch(() => null)) as {
        status?: boolean;
        message?: string;
        data?: {
          status?: string;
          amount?: number;
          currency?: string;
          reference?: string;
        };
      } | null;

      const txData = verifyJson?.data;
      if (!verifyRes.ok || !verifyJson?.status || txData?.status !== 'success') {
        return NextResponse.json(
          {
            error:
              verifyJson?.message ||
              'Paystack transaction could not be verified as successful',
          },
          { status: 400 }
        );
      }

      const paidMinor = Math.max(0, Math.round(Number(txData.amount ?? 0) || 0));
      const expectedMinor = Math.max(0, Number(dunningCase.amount_minor ?? 0) || 0);
      const paidCurrency = String(txData.currency ?? '').trim().toUpperCase();
      const expectedCurrency = String(dunningCase.currency ?? '').trim().toUpperCase();

      if (expectedCurrency && paidCurrency && paidCurrency !== expectedCurrency) {
        return NextResponse.json(
          { error: `Payment currency mismatch (${paidCurrency} vs ${expectedCurrency})` },
          { status: 400 }
        );
      }

      if (expectedMinor > 0 && paidMinor < expectedMinor) {
        return NextResponse.json(
          { error: 'Paid amount is less than the outstanding invoice amount' },
          { status: 400 }
        );
      }

      // 3. Mark dunning case as recovered
      const recoveredAmountMinor = paidMinor > 0 ? paidMinor : expectedMinor;

      const { error: updateError } = await supabase
        .from('dunning_cases')
        .update({
          status: 'recovered',
          recovered_amount_minor: recoveredAmountMinor,
          recovered_at: nowIso,
          next_retry_at: null,
          updated_at: nowIso,
        })
        .eq('id', dunningCase.id);

      if (updateError) {
        return NextResponse.json({ error: updateError.message }, { status: 500 });
      }

      return NextResponse.json({
        ok: true,
        caseId: dunningCase.id,
        reference: txData.reference ?? reference,
        recoveredAmountMinor,
      });
    }

    // Fallback: look up failed_invoices by recovery_token or id
    const { data: invoiceByToken, error: invoiceError } = await supabase
      .from('failed_invoices')
      .select('id, tenant_id, amount, currency, status, token_expires_at')
      .eq('recovery_token', token)
      .maybeSingle();

    if (invoiceError) {
      return NextResponse.json({ error: invoiceError.message }, { status: 500 });
    }

    const failedInvoice =
      invoiceByToken ??
      (
        await supabase
          .from('failed_invoices')
          .select('id, tenant_id, amount, currency, status, token_expires_at')
          .eq('id', token)
          .maybeSingle()
      ).data;

    if (!failedInvoice) {
      return NextResponse.json({ error: 'Recovery record not found' }, { status: 404 });
    }

    if (failedInvoice.status === 'recovered') {
      return NextResponse.json({
        ok: true,
        alreadyRecovered: true,
        invoiceId: failedInvoice.id,
      });
    }

    if (
      failedInvoice.token_expires_at &&
      Number.isFinite(Date.parse(failedInvoice.token_expires_at)) &&
      Date.parse(failedInvoice.token_expires_at) < Date.now()
    ) {
      return NextResponse.json({ error: 'Recovery link has expired' }, { status: 410 });
    }

    const secretKey =
      (await resolvePaystackSecret(supabase, failedInvoice.tenant_id, 'live')) ??
      (await resolvePaystackSecret(supabase, failedInvoice.tenant_id, 'test'));

    if (!secretKey) {
      return NextResponse.json(
        { error: 'Paystack secret key is not configured for this workspace' },
        { status: 400 }
      );
    }

    const verifyRes = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${secretKey}`,
        },
        cache: 'no-store',
      }
    );

    const verifyJson = (await verifyRes.json().catch(() => null)) as {
      status?: boolean;
      message?: string;
      data?: {
        status?: string;
        amount?: number;
        currency?: string;
        reference?: string;
      };
    } | null;

    const txData = verifyJson?.data;
    if (!verifyRes.ok || !verifyJson?.status || txData?.status !== 'success') {
      return NextResponse.json(
        {
          error:
            verifyJson?.message ||
            'Paystack transaction could not be verified as successful',
        },
        { status: 400 }
      );
    }

    const paidMinor = Math.max(0, Math.round(Number(txData.amount ?? 0) || 0));
    const expectedMinor = Math.max(0, Math.round(Number(failedInvoice.amount ?? 0) * 100));
    const paidCurrency = String(txData.currency ?? '').trim().toUpperCase();
    const expectedCurrency = String(failedInvoice.currency ?? '').trim().toUpperCase();

    if (expectedCurrency && paidCurrency && paidCurrency !== expectedCurrency) {
      return NextResponse.json(
        { error: `Payment currency mismatch (${paidCurrency} vs ${expectedCurrency})` },
        { status: 400 }
      );
    }

    if (expectedMinor > 0 && paidMinor < expectedMinor) {
      return NextResponse.json(
        { error: 'Paid amount is less than the outstanding invoice amount' },
        { status: 400 }
      );
    }

    const { error: invoiceUpdateError } = await supabase
      .from('failed_invoices')
      .update({
        status: 'recovered',
        paystack_transaction_reference: txData.reference ?? reference,
        recovered_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', failedInvoice.id);

    if (invoiceUpdateError) {
      return NextResponse.json({ error: invoiceUpdateError.message }, { status: 500 });
    }

    return NextResponse.json({
      ok: true,
      invoiceId: failedInvoice.id,
      reference: txData.reference ?? reference,
      recoveredAmountMinor: paidMinor > 0 ? paidMinor : expectedMinor,
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : 'Failed to confirm recovery payment';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}