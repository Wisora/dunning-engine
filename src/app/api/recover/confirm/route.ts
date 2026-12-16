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
  if (typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)) {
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

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => null)) as {
      token?: unknown;
      reference?: unknown;
    } | null;

    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    const reference = typeof body?.reference === 'string' ? body.reference.trim() : '';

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
      return NextResponse.json({ error: invoiceError.message }, { status: 500 });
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

    if (invoice.token_expires_at && Date.parse(invoice.token_expires_at) <= Date.now()) {
      return NextResponse.json(
        { error: 'Recovery link has expired' },
        { status: 410 }
      );
    }

    // 2. Resolve Paystack secret key from tenant_gateway_connections, then env fallback
    const preferredMode = extractModeFromMetadata(invoice.metadata);
    const { data: gwRows, error: gwError } = await supabaseAdmin
      .from('tenant_gateway_connections')
      .select('secret_key, mode, status')
      .eq('tenant_id', invoice.tenant_id)
      .eq('provider', 'paystack')
      .neq('status', 'disabled');

    if (gwError) {
      return NextResponse.json({ error: gwError.message }, { status: 500 });
    }

    const matchingRow =
      (preferredMode
        ? gwRows?.find((row) => row.mode === preferredMode && row.secret_key?.trim())
        : null) ||
      gwRows?.find((row) => row.secret_key?.trim()) ||
      null;

    const paystackSecretKey =
      matchingRow?.secret_key?.trim() ||
      process.env.PAYSTACK_SECRET_KEY?.trim() ||
      null;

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

    const expectedMinor = majorToMinor(Number(invoice.amount || 0), expectedCurrency);
    const paidMinor =
      typeof txData.amount === 'number' && Number.isFinite(txData.amount)
        ? Math.round(txData.amount)
        : expectedMinor;

    if (expectedMinor > 0 && paidMinor < expectedMinor) {
      return NextResponse.json(
        { error: 'Verified payment amount is less than the invoice balance due' },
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

    // 5. Synchronize matching dunning_cases row(s)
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
        .eq('external_invoice_id', invoice.paystack_invoice_code)
        .neq('status', 'recovered');

      if (caseUpdateError) {
        console.error('Failed to sync dunning_cases recovery:', caseUpdateError.message);
      }
    } else if (invoice.customer_email) {
      const { error: fallbackCaseError } = await supabaseAdmin
        .from('dunning_cases')
        .update({
          status: 'recovered',
          recovered_amount_minor: paidMinor,
          recovered_at: nowIso,
          updated_at: nowIso,
        })
        .eq('tenant_id', invoice.tenant_id)
        .eq('customer_email', invoice.customer_email)
        .in('status', ['pending', 'retrying']);

      if (fallbackCaseError) {
        console.error(
          'Failed to sync fallback dunning_cases recovery:',
          fallbackCaseError.message
        );
      }
    }

    // 6. Write audit entry to recovery_logs
    const logPayload: Json = {
      reference,
      verifiedReference: verifiedRef,
      token,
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
    const message = err instanceof Error ? err.message : 'Server error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}