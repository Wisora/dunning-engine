import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/types/database.types';

export const runtime = 'nodejs';

const RECOVERY_TTL_DAYS = 7;
const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW']);
const DEFAULT_BUSINESS_NAME = 'Your Account';

interface RecoveryEmailMeta {
  recoveryEmailSentAt?: string;
  recoveryEmailToken?: string;
  recoveryEmailMessageId?: string;
  mode?: 'live' | 'test';
  dunningCaseId?: string;
  [key: string]: Json | undefined;
}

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

function futureExpiryIso(days = RECOVERY_TTL_DAYS): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

function isExpiredIso(isoString: string | null | undefined): boolean {
  if (!isoString) return false;
  const parsed = Date.parse(isoString);
  return Number.isFinite(parsed) && parsed <= Date.now();
}

function normalizeCurrency(code: string | null | undefined, fallback = 'ZAR'): string {
  const normalized = (code || fallback).trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : fallback;
}

function minorToMajorAmount(amountMinor: number | null | undefined, currency: string): number {
  const numeric = Number(amountMinor ?? 0);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  const divisor = ZERO_DECIMAL_CURRENCIES.has(normalizeCurrency(currency)) ? 1 : 100;
  return Number((numeric / divisor).toFixed(2));
}

function asMetadataObject(meta: Json | null | undefined): RecoveryEmailMeta {
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    return { ...(meta as Record<string, Json | undefined>) };
  }
  return {};
}

function isDeliverableCustomerEmail(email: string | null | undefined): string | null {
  const trimmed = (email || '').trim().toLowerCase();
  if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return null;
  if (trimmed === 'unknown@example.com' || trimmed.endsWith('@example.com')) return null;
  return trimmed;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

async function sendRecoveryEmail(params: {
  to: string;
  customerName: string | null;
  businessName: string;
  amountMajor: number;
  currency: string;
  recoveryUrl: string;
}): Promise<{ sent: boolean; messageId?: string; reason?: string }> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim();

  if (!apiKey || !from) {
    return { sent: false, reason: 'Email provider environment variables are not configured' };
  }

  const formattedAmount = `${params.currency} ${params.amountMajor.toFixed(2)}`;
  const greeting = escapeHtml(params.customerName?.trim() || 'there');
  const safeBusiness = escapeHtml(params.businessName);
  const safeUrl = escapeHtml(params.recoveryUrl);

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [params.to],
      subject: `Action required: Complete payment for ${params.businessName} (${formattedAmount})`,
      html: `
        <p>Hi ${greeting},</p>
        <p>Your recent payment of <strong>${escapeHtml(formattedAmount)}</strong> to <strong>${safeBusiness}</strong> needs attention.</p>
        <p><a href="${safeUrl}">Complete your payment securely</a></p>
        <p>If you have questions, reply to this email or contact ${safeBusiness}.</p>
      `,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => 'Resend request failed');
    return { sent: false, reason: errText.slice(0, 300) };
  }

  const payload = (await res.json().catch(() => null)) as { id?: string } | null;
  return { sent: true, messageId: payload?.id };
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => null)) as {
      caseId?: unknown;
      tenantId?: unknown;
      forceResend?: unknown;
    } | null;

    const caseId = typeof body?.caseId === 'string' ? body.caseId.trim() : '';
    const tenantId = typeof body?.tenantId === 'string' ? body.tenantId.trim() : '';
    const forceResend = body?.forceResend === true;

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

    const { data: tenantRow } = await supabaseAdmin
      .from('tenants')
      .select('name')
      .eq('id', tenantId)
      .maybeSingle();

    let existingInvoice: {
      id: string;
      recovery_token: string | null;
      token_expires_at: string | null;
      metadata: Json | null;
    } | null = null;

    if (dunningCase.external_invoice_id) {
      const { data, error } = await supabaseAdmin
        .from('failed_invoices')
        .select('id, recovery_token, token_expires_at, metadata')
        .eq('tenant_id', tenantId)
        .eq('paystack_invoice_code', dunningCase.external_invoice_id)
        .maybeSingle();

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      existingInvoice = data;
    }

    if (!existingInvoice && dunningCase.customer_email) {
      const normalizedEmail = dunningCase.customer_email.trim();
      if (normalizedEmail) {
        const { data, error } = await supabaseAdmin
          .from('failed_invoices')
          .select('id, recovery_token, token_expires_at, metadata')
          .eq('tenant_id', tenantId)
          .ilike('customer_email', normalizedEmail)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (error) {
          return NextResponse.json({ error: error.message }, { status: 500 });
        }
        existingInvoice = data;
      }
    }

    const currency = normalizeCurrency(dunningCase.currency);
    const amountMajor = minorToMajorAmount(dunningCase.amount_minor, currency);
    const hasValidExistingToken =
      Boolean(existingInvoice?.recovery_token?.trim()) &&
      !isExpiredIso(existingInvoice?.token_expires_at);

    const token = hasValidExistingToken
      ? existingInvoice!.recovery_token!.trim()
      : generateRecoveryToken();

    const expiresAt = hasValidExistingToken
      ? existingInvoice!.token_expires_at!
      : futureExpiryIso(RECOVERY_TTL_DAYS);

    let invoiceId = existingInvoice?.id ?? null;
    const currentMeta = asMetadataObject(existingInvoice?.metadata);

    if (existingInvoice) {
      if (!hasValidExistingToken) {
        const { error: updateErr } = await supabaseAdmin
          .from('failed_invoices')
          .update({
            recovery_token: token,
            token_expires_at: expiresAt,
            updated_at: new Date().toISOString(),
          })
          .eq('id', existingInvoice.id);

        if (updateErr) {
          return NextResponse.json({ error: updateErr.message }, { status: 500 });
        }
      }
    } else {
      const initialMeta: RecoveryEmailMeta = {
        ...currentMeta,
        mode: dunningCase.mode === 'live' ? 'live' : 'test',
        dunningCaseId: dunningCase.id,
      };

      const { data: inserted, error: insertErr } = await supabaseAdmin
        .from('failed_invoices')
        .insert({
          tenant_id: tenantId,
          customer_email: dunningCase.customer_email?.trim() || 'unknown@example.com',
          customer_name: dunningCase.customer_name,
          amount: amountMajor,
          currency,
          status: dunningCase.status === 'recovered' ? 'recovered' : 'pending',
          attempt_count: 1,
          paystack_invoice_code: dunningCase.external_invoice_id,
          recovery_token: token,
          token_expires_at: expiresAt,
          metadata: initialMeta as Json,
        })
        .select('id')
        .single();

      if (insertErr) {
        return NextResponse.json({ error: insertErr.message }, { status: 500 });
      }
      invoiceId = inserted.id;
    }

    const origin = req.nextUrl.origin.replace(/\/+$/, '');
    const recoveryUrl = `${origin}/recover/${token}`;

    const alreadySentForToken =
      !forceResend &&
      Boolean(currentMeta.recoveryEmailSentAt) &&
      currentMeta.recoveryEmailToken === token;

    const deliverableEmail = isDeliverableCustomerEmail(dunningCase.customer_email);
    let emailSent = false;
    let emailSkippedReason: string | null = null;

    if (alreadySentForToken) {
      emailSkippedReason = 'Recovery email already sent for this link';
    } else if (!deliverableEmail) {
      emailSkippedReason = 'Customer email is missing or a placeholder address';
    } else {
      const businessName = tenantRow?.name?.trim() || DEFAULT_BUSINESS_NAME;
      const sendResult = await sendRecoveryEmail({
        to: deliverableEmail,
        customerName: dunningCase.customer_name,
        businessName,
        amountMajor,
        currency,
        recoveryUrl,
      });

      emailSent = sendResult.sent;
      if (sendResult.sent && invoiceId) {
        const updatedMeta: RecoveryEmailMeta = {
          ...currentMeta,
          mode: dunningCase.mode === 'live' ? 'live' : 'test',
          dunningCaseId: dunningCase.id,
          recoveryEmailToken: token,
          recoveryEmailSentAt: new Date().toISOString(),
          ...(sendResult.messageId ? { recoveryEmailMessageId: sendResult.messageId } : {}),
        };

        await supabaseAdmin
          .from('failed_invoices')
          .update({
            metadata: updatedMeta as Json,
            updated_at: new Date().toISOString(),
          })
          .eq('id', invoiceId);
      } else if (!sendResult.sent) {
        emailSkippedReason = sendResult.reason || 'Email delivery failed';
      }
    }

    return NextResponse.json({
      recoveryToken: token,
      recoveryUrl,
      emailSent,
      emailSkippedReason,
    });
  } catch (err: unknown) {
    console.error('Recovery link generation error:', err);
    return NextResponse.json({ error: 'Failed to generate recovery link' }, { status: 500 });
  }
}