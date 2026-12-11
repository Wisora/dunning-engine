import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import type { GatewayMode, GatewayProvider } from '@/lib/dunning/types';
import type { GatewayConnectionFormState } from './GatewaySettingsPanel';

const VALID_PROVIDERS = new Set<GatewayProvider>(['paystack', 'stripe', 'payoneer']);
const VALID_MODES = new Set<GatewayMode>(['test', 'live']);

interface GatewayConnectionRow {
  id: string;
  tenant_id: string;
  provider: GatewayProvider;
  mode: GatewayMode;
  public_key: string | null;
  secret_key: string | null;
  webhook_secret: string | null;
  status: string | null;
  config: Record<string, unknown> | null;
}

function rowToFormState(row: GatewayConnectionRow): GatewayConnectionFormState {
  const cfg = row.config ?? {};
  return {
    provider: row.provider,
    mode: row.mode,
    publicKey: row.public_key ?? '',
    secretKey: row.secret_key ?? '',
    webhookSecret: row.webhook_secret ?? '',
    payoneerProgramId: typeof cfg.program_id === 'string' ? cfg.program_id : '',
    payoneerAccountRef: typeof cfg.account_ref === 'string' ? cfg.account_ref : '',
    enabled: row.status !== 'disabled',
  };
}

export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { data: membership, error: memberError } = await supabase
    .from('tenant_members')
    .select('tenant_id, role')
    .eq('user_id', user.id)
    .limit(1)
    .single();

  if (memberError || !membership) {
    return NextResponse.json({ error: 'No workspace found for user' }, { status: 404 });
  }

  const [{ data: tenant, error: tenantError }, { data: rows, error: gwError }] =
    await Promise.all([
      supabase
        .from('tenants')
        .select('id, name, default_currency, payout_email')
        .eq('id', membership.tenant_id)
        .single(),
      supabase
        .from('tenant_gateway_connections')
        .select(
          'id, tenant_id, provider, mode, public_key, secret_key, webhook_secret, status, config'
        )
        .eq('tenant_id', membership.tenant_id),
    ]);

  if (tenantError || !tenant) {
    return NextResponse.json(
      { error: tenantError?.message ?? 'Tenant not found' },
      { status: 404 }
    );
  }

  if (gwError) {
    return NextResponse.json({ error: gwError.message }, { status: 400 });
  }

  const connections: Record<string, GatewayConnectionFormState> = {};
  for (const rawRow of (rows ?? []) as GatewayConnectionRow[]) {
    if (VALID_PROVIDERS.has(rawRow.provider) && VALID_MODES.has(rawRow.mode)) {
      connections[`${rawRow.provider}:${rawRow.mode}`] = rowToFormState(rawRow);
    }
  }

  return NextResponse.json({
    tenant,
    connections,
    paystack: connections['paystack:test'] ?? null,
  });
}

export async function POST(req: Request) {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const { data: membership, error: memberError } = await supabase
    .from('tenant_members')
    .select('tenant_id')
    .eq('user_id', user.id)
    .limit(1)
    .single();

  if (memberError || !membership) {
    return NextResponse.json({ error: 'Workspace membership not found' }, { status: 404 });
  }

  const tenantUpdate: Record<string, unknown> = {};
  if (typeof body.businessName === 'string' && body.businessName.trim()) {
    tenantUpdate.name = body.businessName.trim();
  }
  if (typeof body.defaultCurrency === 'string' && body.defaultCurrency.trim()) {
    tenantUpdate.default_currency = body.defaultCurrency.trim().toUpperCase();
  }
  if (typeof body.payoneerEmail === 'string' && body.payoneerEmail.trim()) {
    tenantUpdate.payout_email = body.payoneerEmail.trim();
  }

  if (Object.keys(tenantUpdate).length > 0) {
    const { error: tenantError } = await supabase
      .from('tenants')
      .update(tenantUpdate)
      .eq('id', membership.tenant_id);

    if (tenantError) {
      return NextResponse.json({ error: tenantError.message }, { status: 400 });
    }
  }

  const rawConn =
    (body.gatewayConnection as Record<string, unknown> | undefined) ??
    (body.provider ? body : null);

  if (rawConn) {
    const provider = String(rawConn.provider ?? '') as GatewayProvider;
    const mode = String(rawConn.mode ?? 'test') as GatewayMode;

    if (!VALID_PROVIDERS.has(provider)) {
      return NextResponse.json({ error: 'Invalid gateway provider' }, { status: 400 });
    }
    if (!VALID_MODES.has(mode)) {
      return NextResponse.json({ error: 'Invalid gateway mode' }, { status: 400 });
    }

    const publicKey =
      typeof rawConn.publicKey === 'string'
        ? rawConn.publicKey.trim()
        : typeof rawConn.public_key === 'string'
          ? rawConn.public_key.trim()
          : '';
    const secretKey =
      typeof rawConn.secretKey === 'string'
        ? rawConn.secretKey.trim()
        : typeof rawConn.secret_key === 'string'
          ? rawConn.secret_key.trim()
          : '';
    const webhookSecret =
      typeof rawConn.webhookSecret === 'string'
        ? rawConn.webhookSecret.trim()
        : typeof rawConn.webhook_secret === 'string'
          ? rawConn.webhook_secret.trim()
          : '';

    const incomingConfig =
      typeof rawConn.config === 'object' && rawConn.config !== null
        ? (rawConn.config as Record<string, unknown>)
        : {};

    const programId =
      typeof rawConn.payoneerProgramId === 'string'
        ? rawConn.payoneerProgramId.trim() || null
        : typeof incomingConfig.program_id === 'string'
          ? incomingConfig.program_id.trim() || null
          : null;

    const accountRef =
      typeof rawConn.payoneerAccountRef === 'string'
        ? rawConn.payoneerAccountRef.trim() || null
        : typeof incomingConfig.account_ref === 'string'
          ? incomingConfig.account_ref.trim() || null
          : null;

    const enabled =
      typeof rawConn.enabled === 'boolean'
        ? rawConn.enabled
        : rawConn.status !== 'disabled';

    const status = !enabled
      ? 'disabled'
      : provider === 'payoneer'
        ? programId || accountRef || webhookSecret
          ? 'active'
          : 'pending'
        : publicKey && secretKey
          ? 'active'
          : 'pending';

    const { data: savedRow, error: gwError } = await supabase
      .from('tenant_gateway_connections')
      .upsert(
        {
          tenant_id: membership.tenant_id,
          provider,
          mode,
          public_key: publicKey || null,
          secret_key: secretKey || null,
          webhook_secret: webhookSecret || null,
          status,
          config: {
            ...incomingConfig,
            program_id: programId,
            account_ref: accountRef,
          },
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'tenant_id,provider,mode' }
      )
      .select()
      .single();

    if (gwError) {
      return NextResponse.json({ error: gwError.message }, { status: 400 });
    }

    return NextResponse.json({
      ok: true,
      tenantId: membership.tenant_id,
      connection: rowToFormState(savedRow as GatewayConnectionRow),
    });
  }

  return NextResponse.json({ ok: true, tenantId: membership.tenant_id });
}