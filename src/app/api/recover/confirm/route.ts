import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/types/database.types';
import type { GatewayMode } from '@/lib/dunning/types';

export const runtime = 'nodejs';

const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW']);

function getServiceRoleClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) {
    return null;
  }

  return createClient<Database>(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function majorToMinor(amountMajor: number, currency: string): number {
  const code = (currency || 'ZAR').trim().toUpperCase();
  const factor = ZERO_DECIMAL_CURRENCIES.has(code) ? 1 : 100;
  return Math.max(0, Math.round(Number(amountMajor || 0) * factor));
}

function extractModeFromMetadata(metadata: Json): GatewayMode | null {
  if (
    typeof metadata === 'object' &&
    metadata !== null &&
    !Array.isArray(metadata)
  ) {
    const rawMode = (metadata as Record<string, unknown>).mode;
    if (typeof rawMode === 'string') {
      const normalized = rawMode.trim().toLowerCase();
      if (normalized === 'live' || normalized === 'test') {
        return normalized;
      }
    }
  }
  return null;
}

function summarizeTokenForLog(token: string): {
  tokenPrefix: string;
  tokenSha256: string;
} {
  return {
    tokenPrefix: token.slice(0, 6),
    tokenSha256: crypto.createHash('sha256').update(token).digest('hex').slice(0, 16),
  };
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => null)) as {
      token?: unknown;
      reference?: unknown;
    } | null;

    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    const reference =
      typeof body?.reference === 'string' ? body.reference.trim() : '';

    if (!token || !reference) {
      return NextResponse.json(
        { error: 'Missing token or payment reference' },
        { status: 400 }
      );
    }

    const supabaseAdmin = getServiceRoleClient();
    if (!supabaseAdmin) {
      return NextResponse.json(
        { error: 'Server database configuration is missing' },
        { status: 500 }
      );
    }

    // 1. Fetch the failed invoice matching the recovery token
    const { data: invoice, error: invoiceError } = await supabaseAdmin
      .from('failed_invoices')
      .select(
        'id, tenant_id, customer_email, amount, currency, status, token_expires_at, paystack_invoice_code, paystack_transaction_reference, metadata'
      )
      .eq('recovery_token', token)
      .maybeSingle();

    if (invoiceError) {
      console.error('Failed to query failed_invoices:', invoiceError.message);
      return NextResponse.json(
        { error: 'Unable to validate recovery token' },
        { status: 500 }
      );
    }

    if (!invoice) {
      return NextResponse.json(
        { error: 'Invalid or non-existent recovery token' },
        { status: 404 }
      );
    }

    if (invoice.status === 'recovered') {
      return NextResponse.json(
        {
          success: true,
          alreadyRecovered: true,
          message: 'Invoice already recovered',
          reference: invoice.paystack_transaction_reference ?? reference,
        },
        { status: 200 }
      );
    }

    if (
      invoice.token_expires_at &&
      Date.parse(invoice.token_expires_at) <= Date.now()
    ) {
      return NextResponse.json(
        { error: 'Recovery link has expired' },
        { status: 410 }
      );
    }

    // 2. Resolve Paystack secret key strictly matching the invoice's mode when known
    const targetMode: GatewayMode =
      extractModeFromMetadata(invoice.metadata) ??
      (process.env.NODE_ENV === 'production' ? 'live' : 'test');

    const { data: conn, error: gwError } = await supabaseAdmin
      .from('tenant_gateway_connections')
      .select('secret_key, mode, status')
      .eq('tenant_id', invoice.tenant_id)
      .eq('provider', 'paystack')
      .eq('mode', targetMode)
      .maybeSingle();

    if (gwError) {
      console.error('Failed to load gateway connection:', gwError.message);
      return NextResponse.json(
        { error: 'Unable to verify gateway configuration' },
        { status: 500 }
      );
    }

    if (conn?.status === 'disabled') {
      return NextResponse.json(
        { error: `Paystack ${targetMode} connection is disabled for this workspace` },
        { status: 403 }
      );
    }

    const paystackSecretKey =
      conn?.secret_key?.trim() ||
      (targetMode === 'live'
        ? process.env.PAYSTACK_LIVE_SECRET_KEY?.trim() ||
          process.env.PAYSTACK_SECRET_KEY?.trim() ||
          null
        : process.env.PAYSTACK_TEST_SECRET_KEY?.trim() ||
          process.env.PAYSTACK_SECRET_KEY?.trim() ||
          null);

    if (!paystackSecretKey) {
      return NextResponse.json(
        { error: 'Paystack secret key is not configured for this workspace' },
        { status: 400 }
      );
    }

    // 3. Verify transaction directly with Paystack API
    const verifyRes = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${paystackSecretKey}`,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
      }
    );

    const verifyJson = (await verifyRes.json().catch(() => null)) as {
      status?: boolean;
      data?: {
        status?: string;
        amount?: number;
        currency?: string;
        reference?: string;
        customer?: { email?: string | null };
      };
    } | null;

    const txData = verifyJson?.data;
    if (!verifyRes.ok || !verifyJson?.status || txData?.status !== 'success') {
      return NextResponse.json(
        { error: 'Payment verification failed at Paystack gateway' },
        { status: 402 }
      );
    }

    const expectedCurrency = (invoice.currency || 'ZAR').trim().toUpperCase();
    const paidCurrency = (txData.currency || '').trim().toUpperCase();
    if (!paidCurrency || paidCurrency !== expectedCurrency) {
      return NextResponse.json(
        {
          error: `Payment currency mismatch (expected ${expectedCurrency}, got ${paidCurrency || 'unknown'})`,
        },
        { status: 409 }
      );
    }

    if (
      typeof txData.amount !== 'number' ||
      !Number.isFinite(txData.amount) ||
      txData.amount <= 0
    ) {
      return NextResponse.json(
        { error: 'Verified payment amount is missing or invalid' },
        { status: 409 }
      );
    }

    const expectedMinor = majorToMinor(
      Number(invoice.amount || 0),
      expectedCurrency
    );
    const paidMinor = Math.round(txData.amount);

    if (expectedMinor > 0 && paidMinor < expectedMinor) {
      return NextResponse.json(
        { error: 'Verified payment amount is less than the invoice balance due' },
        { status: 409 }
      );
    }

    const paidEmail = txData.customer?.email?.trim().toLowerCase() || null;
    const expectedEmail = invoice.customer_email?.trim().toLowerCase() || null;
    if (expectedEmail && paidEmail && paidEmail !== expectedEmail) {
      return NextResponse.json(
        { error: 'Payment customer email does not match the invoice customer' },
        { status: 409 }
      );
    }

    // 4. Atomically transition failed_invoices to 'recovered'
    const nowIso = new Date().toISOString();
    const verifiedRef = txData.reference?.trim() || reference;

    const { data: updatedInvoice, error: updateError } = await supabaseAdmin
      .from('failed_invoices')
      .update({
        status: 'recovered',
        recovered_at: nowIso,
        updated_at: nowIso,
        paystack_transaction_reference: verifiedRef,
      })
      .eq('id', invoice.id)
      .neq('status', 'recovered')
      .select('id')
      .maybeSingle();

    if (updateError) {
      throw new Error(`Failed to update invoice: ${updateError.message}`);
    }

    if (!updatedInvoice) {
      return NextResponse.json(
        {
          success: true,
          alreadyRecovered: true,
          message: 'Invoice already recovered',
          reference: verifiedRef,
        },
        { status: 200 }
      );
    }

    // 5. Synchronize matching dunning_cases row without over-matching other open cases
    if (invoice.paystack_invoice_code) {
      const { error: caseUpdateError } = await supabaseAdmin
        .from('dunning_cases')
        .update({
          status: 'recovered',
          recovered_amount_minor: paidMinor,
          recovered_at: nowIso,
          updated_at: nowIso,
        })
        .eq('tenant_id', invoice.tenant_id)
        .eq('mode', targetMode)
        .eq('external_invoice_id', invoice.paystack_invoice_code)
        .neq('status', 'recovered');

      if (caseUpdateError) {
        console.error(
          'Failed to sync dunning_cases recovery:',
          caseUpdateError.message
        );
      }
    } else if (invoice.customer_email) {
      const { data: candidateCase, error: lookupCaseError } = await supabaseAdmin
        .from('dunning_cases')
        .select('id')
        .eq('tenant_id', invoice.tenant_id)
        .eq('mode', targetMode)
        .eq('customer_email', invoice.customer_email)
        .in('status', ['pending', 'retrying'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (lookupCaseError) {
        console.error(
          'Failed to look up fallback dunning case:',
          lookupCaseError.message
        );
      } else if (candidateCase) {
        const { error: fallbackCaseError } = await supabaseAdmin
          .from('dunning_cases')
          .update({
            status: 'recovered',
            recovered_amount_minor: paidMinor,
            recovered_at: nowIso,
            updated_at: nowIso,
          })
          .eq('id', candidateCase.id)
          .neq('status', 'recovered');

        if (fallbackCaseError) {
          console.error(
            'Failed to sync fallback dunning_cases recovery:',
            fallbackCaseError.message
          );
        }
      }
    }

    // 6. Write audit entry to recovery_logs without storing the raw recovery token
    const logPayload: Json = {
      reference,
      verifiedReference: verifiedRef,
      mode: targetMode,
      tokenMeta: summarizeTokenForLog(token),
      amountMinor: paidMinor,
      currency: expectedCurrency,
      timestamp: nowIso,
    };

    const { error: logError } = await supabaseAdmin.from('recovery_logs').insert({
      tenant_id: invoice.tenant_id,
      failed_invoice_id: invoice.id,
      event_type: 'payment_recovered',
      status: 'success',
      message: `Invoice recovered via customer recovery page (Ref: ${verifiedRef})`,
      payload: logPayload,
    });

    if (logError) {
      console.error('Failed to write recovery_logs entry:', logError.message);
    }

    return NextResponse.json({
      success: true,
      recovered_at: nowIso,
      reference: verifiedRef,
    });
  } catch (err: unknown) {
    console.error('Recovery confirmation error:', err);
    return NextResponse.json(
      { error: 'Unable to confirm payment recovery' },
      { status: 500 }
    );
  }
}