import { NextResponse } from 'next/server';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/server';
import type { Database } from '@/types/database.types';
import type { GatewayMode, GatewayProvider } from '@/lib/dunning/types';
import type { GatewayConnectionFormState } from './GatewaySettingsPanel';

type TenantInsert = Database['public']['Tables']['tenants']['Insert'];
type TenantUpdate = Database['public']['Tables']['tenants']['Update'];
type TenantMemberInsert = Database['public']['Tables']['tenant_members']['Insert'];
type GatewayConnectionInsert =
  Database['public']['Tables']['tenant_gateway_connections']['Insert'];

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

function isEmailValue(value: string): boolean {
  return value.includes('@');
}

function normalizeCurrency(value: unknown, fallback = 'ZAR'): string {
  if (typeof value !== 'string') return fallback;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : fallback;
}

async function getAuthenticatedSupabase(req: Request) {
  const authHeader = req.headers.get('authorization');
  const bearerMatch = authHeader?.match(/^Bearer\s+(.+)$/i);
  const token = bearerMatch?.[1]?.trim();

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();

  if (token && supabaseUrl && supabaseAnonKey) {
    const tokenClient = createSupabaseClient<Database>(supabaseUrl, supabaseAnonKey, {
      global: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const {
      data: { user },
      error,
    } = await tokenClient.auth.getUser(token);

    if (!error && user) {
      return { supabase: tokenClient, user, authError: null };
    }
  }

  const cookieClient = await createClient();
  const {
    data: { user },
    error: authError,
  } = await cookieClient.auth.getUser();

  return { supabase: cookieClient, user, authError };
}

function getDbClient(
  userClient: Awaited<ReturnType<typeof getAuthenticatedSupabase>>['supabase']
) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (supabaseUrl && serviceRoleKey) {
    return createSupabaseClient<Database>(supabaseUrl, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  }

  return userClient;
}

function rowToFormState(row: GatewayConnectionRow): GatewayConnectionFormState {
  const cfg =
    row.config && typeof row.config === 'object' && !Array.isArray(row.config)
      ? row.config
      : {};
  const rawPublicKey = (row.public_key ?? '').trim();
  const publicKeyIsEmail = isEmailValue(rawPublicKey);
  const safePublicKey = publicKeyIsEmail ? '' : rawPublicKey;

  const configEmail =
    typeof cfg.account_email === 'string' ? cfg.account_email.trim() : '';
  const fallbackEmail =
    !configEmail && publicKeyIsEmail ? rawPublicKey : '';

  return {
    provider: row.provider,
    mode: row.mode,
    publicKey: safePublicKey,
    secretKey: (row.secret_key ?? '').trim(),
    webhookSecret: (row.webhook_secret ?? '').trim(),
    accountEmail: configEmail || fallbackEmail,
    payoneerProgramId:
      typeof cfg.program_id === 'string' ? cfg.program_id.trim() : '',
    payoneerAccountRef:
      typeof cfg.account_ref === 'string' ? cfg.account_ref.trim() : '',
    enabled: row.status !== 'disabled',
    config: cfg,
  };
}

export async function GET(req: Request) {
  const { supabase, user, authError } = await getAuthenticatedSupabase(req);

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = getDbClient(supabase);

  const { data: membership, error: memberError } = await db
    .from('tenant_members')
    .select('tenant_id, role')
    .eq('user_id', user.id)
    .limit(1)
    .maybeSingle();

  if (memberError) {
    return NextResponse.json({ error: memberError.message }, { status: 400 });
  }

  if (!membership) {
    return NextResponse.json({
      tenant: null,
      connections: {},
      paystack: null,
    });
  }

  const [{ data: tenant, error: tenantError }, { data: rows, error: gwError }] =
    await Promise.all([
      db
        .from('tenants')
        .select('id, name, default_currency, payout_email, support_email')
        .eq('id', membership.tenant_id)
        .single(),
      db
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
  for (const rawRow of (rows ?? []) as unknown as GatewayConnectionRow[]) {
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
  const { supabase, user, authError } = await getAuthenticatedSupabase(req);

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const db = getDbClient(supabase);
  const nowIso = new Date().toISOString();

  let { data: membership, error: memberError } = await db
    .from('tenant_members')
    .select('tenant_id')
    .eq('user_id', user.id)
    .limit(1)
    .maybeSingle();

  if (memberError) {
    return NextResponse.json({ error: memberError.message }, { status: 400 });
  }

  const businessName =
    typeof body.businessName === 'string' && body.businessName.trim()
      ? body.businessName.trim()
      : user.email?.split('@')[0] || 'My Workspace';
  const defaultCurrency = normalizeCurrency(body.defaultCurrency, 'ZAR');
  const payoutEmail =
    typeof body.payoneerEmail === 'string'
      ? body.payoneerEmail.trim() || user.email || null
      : user.email || null;
  const supportEmail =
    typeof body.supportEmail === 'string' && body.supportEmail.trim()
      ? body.supportEmail.trim()
      : payoutEmail || user.email || 'support@example.com';

  if (!membership) {
    const newTenantPayload: TenantInsert = {
      user_id: user.id,
      name: businessName,
      business_name: businessName,
      default_currency: defaultCurrency,
      currency: defaultCurrency,
      payout_email: payoutEmail,
      support_email: supportEmail,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const { data: createdTenant, error: createTenantError } = await db
      .from('tenants')
      .insert(newTenantPayload)
      .select('id')
      .single();

    if (createTenantError || !createdTenant) {
      return NextResponse.json(
        { error: createTenantError?.message ?? 'Failed to create workspace' },
        { status: 400 }
      );
    }

    const newMember: TenantMemberInsert = {
      tenant_id: createdTenant.id,
      user_id: user.id,
      role: 'owner',
      created_at: nowIso,
    };

    const { error: createMemberError } = await db
      .from('tenant_members')
      .insert(newMember);

    if (createMemberError) {
      return NextResponse.json(
        { error: createMemberError.message },
        { status: 400 }
      );
    }

    membership = { tenant_id: createdTenant.id };
  }

  const rawConn =
    (body.gatewayConnection as Record<string, unknown> | undefined) ??
    (body.provider ? body : null);

  if (
    rawConn &&
    typeof rawConn.tenantId === 'string' &&
    rawConn.tenantId.trim() &&
    rawConn.tenantId.trim() !== membership.tenant_id
  ) {
    return NextResponse.json(
      { error: 'Workspace mismatch for authenticated user' },
      { status: 403 }
    );
  }

  const tenantUpdate: TenantUpdate = {
    updated_at: nowIso,
  };

  if (typeof body.businessName === 'string' && body.businessName.trim()) {
    const trimmedName = body.businessName.trim();
    tenantUpdate.name = trimmedName;
    tenantUpdate.business_name = trimmedName;
  }
  if (typeof body.defaultCurrency === 'string' && body.defaultCurrency.trim()) {
    const normalizedCur = normalizeCurrency(body.defaultCurrency, 'ZAR');
    tenantUpdate.default_currency = normalizedCur;
    tenantUpdate.currency = normalizedCur;
  }
  if (typeof body.payoneerEmail === 'string') {
    tenantUpdate.payout_email = body.payoneerEmail.trim() || null;
  }
  if (typeof body.supportEmail === 'string' && body.supportEmail.trim()) {
    tenantUpdate.support_email = body.supportEmail.trim();
  }

  if (Object.keys(tenantUpdate).length > 1) {
    const { error: tenantError } = await db
      .from('tenants')
      .update(tenantUpdate)
      .eq('id', membership.tenant_id);

    if (tenantError) {
      return NextResponse.json({ error: tenantError.message }, { status: 400 });
    }
  }

  if (rawConn) {
    const provider = String(rawConn.provider ?? '')
      .trim()
      .toLowerCase() as GatewayProvider;
    const mode = String(rawConn.mode ?? 'test')
      .trim()
      .toLowerCase() as GatewayMode;

    if (!VALID_PROVIDERS.has(provider)) {
      return NextResponse.json({ error: 'Invalid gateway provider' }, { status: 400 });
    }
    if (!VALID_MODES.has(mode)) {
      return NextResponse.json({ error: 'Invalid gateway mode' }, { status: 400 });
    }

    const { data: existingConn } = await db
      .from('tenant_gateway_connections')
      .select('public_key, secret_key, webhook_secret, config')
      .eq('tenant_id', membership.tenant_id)
      .eq('provider', provider)
      .eq('mode', mode)
      .maybeSingle();

    const existingConfig =
      typeof existingConn?.config === 'object' &&
      existingConn.config !== null &&
      !Array.isArray(existingConn.config)
        ? (existingConn.config as Record<string, unknown>)
        : {};

    const rawPublicKey =
      typeof rawConn.publicKey === 'string'
        ? rawConn.publicKey.trim()
        : typeof rawConn.public_key === 'string'
          ? rawConn.public_key.trim()
          : '';
    const publicKeyIsEmail = isEmailValue(rawPublicKey);
    const publicKey = publicKeyIsEmail ? '' : rawPublicKey;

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
      typeof rawConn.config === 'object' &&
      rawConn.config !== null &&
      !Array.isArray(rawConn.config)
        ? (rawConn.config as Record<string, unknown>)
        : {};

    const accountEmail =
      typeof rawConn.accountEmail === 'string'
        ? rawConn.accountEmail.trim() || null
        : typeof rawConn.account_email === 'string'
          ? rawConn.account_email.trim() || null
          : typeof incomingConfig.account_email === 'string'
            ? incomingConfig.account_email.trim() || null
            : publicKeyIsEmail
              ? rawPublicKey
              : null;

    const programId =
      typeof rawConn.payoneerProgramId === 'string'
        ? rawConn.payoneerProgramId.trim() || null
        : typeof rawConn.program_id === 'string'
          ? rawConn.program_id.trim() || null
          : typeof incomingConfig.program_id === 'string'
            ? incomingConfig.program_id.trim() || null
            : null;

    const accountRef =
      typeof rawConn.payoneerAccountRef === 'string'
        ? rawConn.payoneerAccountRef.trim() || null
        : typeof rawConn.account_ref === 'string'
          ? rawConn.account_ref.trim() || null
          : typeof incomingConfig.account_ref === 'string'
            ? incomingConfig.account_ref.trim() || null
            : null;

    const enabled =
      typeof rawConn.enabled === 'boolean'
        ? rawConn.enabled
        : rawConn.status !== 'disabled';

    const existingPublicKeyClean =
      existingConn?.public_key && !isEmailValue(existingConn.public_key)
        ? existingConn.public_key.trim()
        : null;

    const resolvedPublicKey = publicKey || existingPublicKeyClean || null;
    const resolvedSecretKey = secretKey || existingConn?.secret_key?.trim() || null;
    const resolvedWebhookSecret =
      webhookSecret || existingConn?.webhook_secret?.trim() || null;

    const status = !enabled
      ? 'disabled'
      : provider === 'payoneer'
        ? programId || accountRef || resolvedWebhookSecret || accountEmail
          ? 'active'
          : 'pending'
        : resolvedPublicKey && resolvedSecretKey
          ? 'active'
          : 'pending';

    const upsertPayload: GatewayConnectionInsert = {
      tenant_id: membership.tenant_id,
      provider,
      mode,
      public_key: resolvedPublicKey,
      secret_key: resolvedSecretKey,
      webhook_secret: resolvedWebhookSecret,
      status,
      config: {
        ...existingConfig,
        ...incomingConfig,
        account_email: accountEmail,
        program_id: programId,
        account_ref: accountRef,
      } as GatewayConnectionInsert['config'],
      updated_at: nowIso,
    };

    const { data: savedRow, error: gwError } = await db
      .from('tenant_gateway_connections')
      .upsert(upsertPayload, { onConflict: 'tenant_id,provider,mode' })
      .select(
        'id, tenant_id, provider, mode, public_key, secret_key, webhook_secret, status, config'
      )
      .single();

    if (gwError) {
      return NextResponse.json({ error: gwError.message }, { status: 400 });
    }

    return NextResponse.json({
      ok: true,
      tenantId: membership.tenant_id,
      connection: rowToFormState(savedRow as unknown as GatewayConnectionRow),
    });
  }

  return NextResponse.json({ ok: true, tenantId: membership.tenant_id });
}