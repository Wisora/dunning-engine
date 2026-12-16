import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/types/database.types';

export const runtime = 'nodejs';

function getServiceRoleClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) return null;

  return createClient<Database>(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function generateRecoveryToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

function defaultExpiryIso(days = 7): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => null)) as {
      caseId?: unknown;
      tenantId?: unknown;
    } | null;

    const caseId = typeof body?.caseId === 'string' ? body.caseId.trim() : '';
    const tenantId = typeof body?.tenantId === 'string' ? body.tenantId.trim() : '';

    if (!caseId || !tenantId) {
      return NextResponse.json(
        { error: 'caseId and tenantId are required' },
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

    const { data: dunningCase, error: caseError } = await supabaseAdmin
      .from('dunning_cases')
      .select(
        'id, tenant_id, mode, external_invoice_id, customer_email, customer_name, amount_minor, currency, status'
      )
      .eq('id', caseId)
      .eq('tenant_id', tenantId)
      .maybeSingle();

    if (caseError) {
      return NextResponse.json({ error: caseError.message }, { status: 500 });
    }

    if (!dunningCase) {
      return NextResponse.json({ error: 'Dunning case not found' }, { status: 404 });
    }

    // Look for an existing failed_invoices row for this case
    let existingInvoice: {
      id: string;
      recovery_token: string | null;
      token_expires_at: string | null;
    } | null = null;

    if (dunningCase.external_invoice_id) {
      const { data } = await supabaseAdmin
        .from('failed_invoices')
        .select('id, recovery_token, token_expires_at')
        .eq('tenant_id', tenantId)
        .eq('paystack_invoice_code', dunningCase.external_invoice_id)
        .maybeSingle();
      existingInvoice = data;
    }

    if (!existingInvoice && dunningCase.customer_email) {
      const { data } = await supabaseAdmin
        .from('failed_invoices')
        .select('id, recovery_token, token_expires_at')
        .eq('tenant_id', tenantId)
        .ilike('customer_email', dunningCase.customer_email.trim())
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      existingInvoice = data;
    }

    const nowIso = new Date().toISOString();
    const token = existingInvoice?.recovery_token?.trim() || generateRecoveryToken();
    const expiresAt = existingInvoice?.token_expires_at || defaultExpiryIso(7);

    if (existingInvoice) {
      if (!existingInvoice.recovery_token) {
        const { error: updateErr } = await supabaseAdmin
          .from('failed_invoices')
          .update({
            recovery_token: token,
            token_expires_at: expiresAt,
            updated_at: nowIso,
          })
          .eq('id', existingInvoice.id);

        if (updateErr) {
          return NextResponse.json({ error: updateErr.message }, { status: 500 });
        }
      }
    } else {
      const majorAmount = Number(dunningCase.amount_minor || 0) / 100;
      const meta: Json = {
        mode: dunningCase.mode === 'live' ? 'live' : 'test',
        dunningCaseId: dunningCase.id,
      };

      const { error: insertErr } = await supabaseAdmin.from('failed_invoices').insert({
        tenant_id: tenantId,
        customer_email: dunningCase.customer_email || 'unknown@example.com',
        customer_name: dunningCase.customer_name,
        amount: majorAmount,
        currency: dunningCase.currency || 'ZAR',
        status: dunningCase.status === 'recovered' ? 'recovered' : 'pending',
        attempt_count: 1,
        paystack_invoice_code: dunningCase.external_invoice_id,
        recovery_token: token,
        token_expires_at: expiresAt,
        metadata: meta,
      });

      if (insertErr) {
        return NextResponse.json({ error: insertErr.message }, { status: 500 });
      }
    }

    const origin = req.nextUrl.origin;
    return NextResponse.json({
      recoveryToken: token,
      recoveryUrl: `${origin}/recover/${token}`,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to generate recovery link';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}