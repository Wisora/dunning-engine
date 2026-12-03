import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { Database } from '@/types/database.types';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const paystackSecretKey = process.env.PAYSTACK_SECRET_KEY;

const PLAN_CONFIG = {
  starter: {
    name: 'Starter',
    amountSubunits: 49900, // R499.00
    planCode: process.env.PAYSTACK_PLAN_STARTER_ZAR?.trim() || '',
  },
  growth: {
    name: 'Growth',
    amountSubunits: 129900, // R1,299.00
    planCode: process.env.PAYSTACK_PLAN_GROWTH_ZAR?.trim() || '',
  },
  scale: {
    name: 'Scale',
    amountSubunits: 299900, // R2,999.00
    planCode: process.env.PAYSTACK_PLAN_SCALE_ZAR?.trim() || '',
  },
} as const;

type TierKey = keyof typeof PLAN_CONFIG;

interface PaystackInitResponse {
  status: boolean;
  message: string;
  data?: {
    authorization_url: string;
    access_code: string;
    reference: string;
  };
}

export async function POST(req: NextRequest) {
  try {
    if (!supabaseUrl || !supabaseServiceKey) {
      return NextResponse.json(
        { error: 'Supabase credentials are not configured on the server.' },
        { status: 500 }
      );
    }

    const authHeader = req.headers.get('authorization');
    const accessToken = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : '';

    if (!accessToken) {
      return NextResponse.json({ error: 'Unauthorized: missing session token.' }, { status: 401 });
    }

    const adminSupabase = createClient<Database>(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const {
      data: { user },
      error: userError,
    } = await adminSupabase.auth.getUser(accessToken);

    if (userError || !user || !user.email) {
      return NextResponse.json({ error: 'Invalid or expired user session.' }, { status: 401 });
    }

    const body = (await req.json().catch(() => null)) as {
      tier?: string;
      tenantId?: string | null;
    } | null;

    const tierKey = (body?.tier || '').trim().toLowerCase() as TierKey;
    const tierSpec = PLAN_CONFIG[tierKey];

    if (!tierSpec) {
      return NextResponse.json(
        { error: 'Invalid subscription tier. Choose Starter, Growth, or Scale.' },
        { status: 400 }
      );
    }

    let resolvedTenant = null;
    if (body?.tenantId) {
      const { data: tenantRow } = await adminSupabase
        .from('tenants')
        .select('id, user_id, paystack_secret_key')
        .eq('id', body.tenantId)
        .eq('user_id', user.id)
        .maybeSingle();
      resolvedTenant = tenantRow;
    } else {
      const { data: tenantRow } = await adminSupabase
        .from('tenants')
        .select('id, user_id, paystack_secret_key')
        .eq('user_id', user.id)
        .maybeSingle();
      resolvedTenant = tenantRow;
    }

    const secretKey =
      resolvedTenant?.paystack_secret_key?.trim() || paystackSecretKey?.trim() || '';

    if (!secretKey) {
      return NextResponse.json(
        { error: 'Paystack secret key is not configured.' },
        { status: 500 }
      );
    }

    const appBaseUrl =
      process.env.NEXT_PUBLIC_APP_URL?.trim() || 'https://dunningengine.wisorainnovations.com';

    const paystackPayload: Record<string, unknown> = {
      email: user.email,
      amount: tierSpec.amountSubunits,
      currency: 'ZAR',
      callback_url: `${appBaseUrl}/dashboard?tab=pricing&checkout=success`,
      metadata: {
        app: 'dunning_engine',
        tier: tierKey,
        user_id: user.id,
        tenant_id: resolvedTenant?.id ?? null,
      },
    };

    if (tierSpec.planCode) {
      paystackPayload.plan = tierSpec.planCode;
    }

    const paystackRes = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(paystackPayload),
      cache: 'no-store',
    });

    const paystackJson = (await paystackRes.json().catch(() => null)) as PaystackInitResponse | null;

    if (!paystackRes.ok || !paystackJson?.status || !paystackJson.data?.authorization_url) {
      return NextResponse.json(
        { error: paystackJson?.message || 'Unable to initialize Paystack checkout.' },
        { status: 400 }
      );
    }

    return NextResponse.json({
      authorization_url: paystackJson.data.authorization_url,
      reference: paystackJson.data.reference,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to initialize subscription.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}