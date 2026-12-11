import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server'; // your server Supabase client

export async function GET() {
  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // 1. Resolve tenant via tenant_members (not tenants.user_id)
  const { data: membership, error: memberError } = await supabase
    .from('tenant_members')
    .select('tenant_id, role')
    .eq('user_id', user.id)
    .limit(1)
    .single();

  if (memberError || !membership) {
    return NextResponse.json({ error: 'No workspace found for user' }, { status: 404 });
  }

  // 2. Fetch tenant profile + Paystack test gateway connection
  const [{ data: tenant, error: tenantError }, { data: gateway }] = await Promise.all([
    supabase
      .from('tenants')
      .select('id, name, default_currency, payout_email')
      .eq('id', membership.tenant_id)
      .single(),
    supabase
      .from('tenant_gateway_connections')
      .select('id, provider, mode, public_key, secret_key, status')
      .eq('tenant_id', membership.tenant_id)
      .eq('provider', 'paystack')
      .eq('mode', 'test')
      .maybeSingle(),
  ]);

  if (tenantError || !tenant) {
    return NextResponse.json({ error: tenantError?.message ?? 'Tenant not found' }, { status: 404 });
  }

  return NextResponse.json({
    tenant,
    paystack: gateway ?? null,
  });
}

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await req.json();
  const {
    businessName,
    defaultCurrency,
    payoneerEmail,
    paystackPublicKey,
    paystackSecretKey,
  } = body;

  // 1. Look up tenant_id from tenant_members
  const { data: membership, error: memberError } = await supabase
    .from('tenant_members')
    .select('tenant_id')
    .eq('user_id', user.id)
    .limit(1)
    .single();

  if (memberError || !membership) {
    return NextResponse.json({ error: 'Workspace membership not found' }, { status: 404 });
  }

  // 2. Update tenants by id
  const { error: tenantError } = await supabase
    .from('tenants')
    .update({
      name: businessName,
      default_currency: defaultCurrency || 'ZAR',
      ...(payoneerEmail ? { payout_email: payoneerEmail } : {}),
    })
    .eq('id', membership.tenant_id);

  if (tenantError) {
    return NextResponse.json({ error: tenantError.message }, { status: 400 });
  }

  // 3. Upsert Paystack test connection in tenant_gateway_connections
  if (paystackPublicKey || paystackSecretKey) {
    const { error: gatewayError } = await supabase
      .from('tenant_gateway_connections')
      .upsert(
        {
          tenant_id: membership.tenant_id,
          provider: 'paystack',
          mode: 'test',
          public_key: paystackPublicKey?.trim(),
          secret_key: paystackSecretKey?.trim(),
          status: paystackPublicKey && paystackSecretKey ? 'active' : 'pending',
        },
        { onConflict: 'tenant_id,provider,mode' }
      );

    if (gatewayError) {
      return NextResponse.json({ error: gatewayError.message }, { status: 400 });
    }
  }

  return NextResponse.json({ ok: true, tenantId: membership.tenant_id });
}