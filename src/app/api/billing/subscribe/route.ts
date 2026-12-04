import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

type TierKey = 'starter' | 'growth' | 'scale';
type BillingInterval = 'monthly' | 'annual';
type BillingCurrency = 'ZAR' | 'USD';

interface PlanConfig {
  planCode?: string;
  amountSubunits: number;
}

const PLAN_MATRIX: Record<
  TierKey,
  Record<BillingInterval, Record<BillingCurrency, PlanConfig>>
> = {
  starter: {
    monthly: {
      ZAR: {
        planCode: process.env.PAYSTACK_PLAN_STARTER_MONTHLY,
        amountSubunits: 49900, // R499.00
      },
      USD: {
        planCode: process.env.PAYSTACK_PLAN_STARTER_MONTHLY,
        amountSubunits: 4900, // $49.00
      },
    },
    annual: {
      ZAR: {
        planCode: process.env.PAYSTACK_PLAN_STARTER_ANNUAL,
        amountSubunits: 499000, // R4,990.00
      },
      USD: {
        planCode: process.env.PAYSTACK_PLAN_STARTER_ANNUAL,
        amountSubunits: 49000, // $490.00
      },
    },
  },
  growth: {
    monthly: {
      ZAR: {
        planCode: process.env.PAYSTACK_PLAN_GROWTH_MONTHLY,
        amountSubunits: 129900, // R1,299.00
      },
      USD: {
        planCode: process.env.PAYSTACK_PLAN_GROWTH_MONTHLY,
        amountSubunits: 12900, // $129.00
      },
    },
    annual: {
      ZAR: {
        planCode: process.env.PAYSTACK_PLAN_GROWTH_ANNUAL,
        amountSubunits: 1299000, // R12,990.00
      },
      USD: {
        planCode: process.env.PAYSTACK_PLAN_GROWTH_ANNUAL,
        amountSubunits: 129000, // $1,290.00
      },
    },
  },
  scale: {
    monthly: {
      ZAR: {
        planCode: process.env.PAYSTACK_PLAN_SCALE_MONTHLY,
        amountSubunits: 299900, // R2,999.00
      },
      USD: {
        planCode: process.env.PAYSTACK_PLAN_SCALE_MONTHLY,
        amountSubunits: 29900, // $299.00
      },
    },
    annual: {
      ZAR: {
        planCode: process.env.PAYSTACK_PLAN_SCALE_ANNUAL,
        amountSubunits: 2999000, // R29,990.00
      },
      USD: {
        planCode: process.env.PAYSTACK_PLAN_SCALE_ANNUAL,
        amountSubunits: 299000, // $2,990.00
      },
    },
  },
};

export async function POST(req: NextRequest) {
  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const paystackSecretKey = process.env.PAYSTACK_SECRET_KEY;

    if (!supabaseUrl || !supabaseAnonKey || !paystackSecretKey) {
      return NextResponse.json(
        { error: 'Billing configuration is incomplete on the server.' },
        { status: 500 }
      );
    }

    const authHeader = req.headers.get('authorization');
    const token = authHeader?.replace(/^Bearer\s+/i, '').trim();
    if (!token) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const supabase = createClient(supabaseUrl, supabaseAnonKey);
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(token);

    if (authError || !user?.email) {
      return NextResponse.json({ error: 'Invalid session' }, { status: 401 });
    }

    let body: {
      tier?: string;
      interval?: string;
      currency?: string;
      tenantId?: string | null;
    };

    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
    }

    const tierKey = body.tier?.toLowerCase() as TierKey;
    const interval: BillingInterval =
      body.interval === 'annual' ? 'annual' : 'monthly';
    const currency: BillingCurrency =
      body.currency?.toUpperCase() === 'USD' ? 'USD' : 'ZAR';

    if (!tierKey || !PLAN_MATRIX[tierKey]) {
      return NextResponse.json({ error: 'Invalid subscription tier.' }, { status: 400 });
    }

    const selectedPlan = PLAN_MATRIX[tierKey][interval][currency];
    const planCode = selectedPlan.planCode?.trim();

    if (!planCode) {
      return NextResponse.json(
        {
          error: `Paystack plan code for ${tierKey} (${interval} ${currency}) is not configured.`,
        },
        { status: 500 }
      );
    }

    const appUrl =
      process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, '') ||
      req.nextUrl.origin;

    const initRes = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${paystackSecretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: user.email,
        amount: selectedPlan.amountSubunits,
        currency,
        plan: planCode,
        callback_url: `${appUrl}/dashboard?tab=pricing&checkout=success`,
        metadata: {
          app: 'dunning_engine',
          tier: tierKey,
          interval,
          user_id: user.id,
          tenant_id: body.tenantId ?? null,
        },
      }),
    });

    const initData = (await initRes.json()) as {
      status?: boolean;
      message?: string;
      data?: { authorization_url?: string; reference?: string };
    };

    if (!initRes.ok || !initData.status || !initData.data?.authorization_url) {
      return NextResponse.json(
        { error: initData.message || 'Failed to initialize Paystack checkout.' },
        { status: 502 }
      );
    }

    return NextResponse.json({
      authorization_url: initData.data.authorization_url,
      reference: initData.data.reference,
    });
  } catch (err: unknown) {
    console.error('Billing subscribe error:', err);
    return NextResponse.json(
      { error: 'Unexpected error initializing subscription.' },
      { status: 500 }
    );
  }
}