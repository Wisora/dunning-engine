import { NextResponse } from 'next/server';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/server';
import { invalidateTenantSecretCache } from '@/app/api/webhooks/generic/secrets';
import type {
  Database,
  Json,
  Tables,
  TablesInsert,
  TablesUpdate,
} from '@/types/database.types';
import type { GatewayMode, GatewayProvider } from '@/lib/dunning/types';
import type {
  GatewayConnectionFormState,
  SettingsGatewayProvider,
} from './GatewaySettingsPanel';

type TenantInsert = TablesInsert<'tenants'>;
type TenantUpdate = TablesUpdate<'tenants'>;
type TenantMemberInsert = TablesInsert<'tenant_members'>;
type GatewayConnectionRow = Tables<'tenant_gateway_connections'>;
type GatewayConnectionInsert = TablesInsert<'tenant_gateway_connections'>;

interface GatewayConnectionConfig {
  account_email?: string | null;
  program_id?: string | null;
  account_ref?: string | null;
  previous_webhook_secret?: string | null;
  previous_secret_expires_at?: string | null;
  [key: string]: unknown;
}

const VALID_PROVIDERS = new Set<SettingsGatewayProvider>([
  'paystack',
  'stripe',
  'payoneer',
  'generic',
]);
const VALID_MODES = new Set<GatewayMode>(['test', 'live']);

const GATEWAY_SELECT_COLUMNS =
  'id, tenant_id, provider, mode, public_key, secret_key, webhook_secret, status, is_enabled, config, created_at, updated_at, display_label, metadata, secret_key_ref, webhook_secret_ref' as const;

function isEmailValue(value: string): boolean {
  return value.includes('@');
}

function isValidIsoTimestamp(value: string): boolean {
  if (!value) return true;
  return Number.isFinite(Date.parse(value));
}

function normalizeCurrency(value: unknown, fallback = 'ZAR'): string {
  if (typeof value !== 'string') return fallback;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : fallback;
}

function buildTenantSlug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const prefix = base || 'workspace';
  const suffix = Math.random().toString(36).slice(2, 7);
  return `${prefix}-${suffix}`;
}

function hasOwnKey(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function pickString(
  obj: Record<string, unknown>,
  keys: string[]
): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function resolveClearableString(
  primary: Record<string, unknown>,
  primaryKeys: string[],
  nested: Record<string, unknown>,
  nestedKey: string,
  existingConfig: GatewayConnectionConfig,
  fallbackKey: keyof GatewayConnectionConfig
): string | null {
  for (const key of primaryKeys) {
    if (hasOwnKey(primary, key)) {
      const val = primary[key];
      return typeof val === 'string' && val.trim() ? val.trim() : null;
    }
  }

  if (hasOwnKey(nested, nestedKey)) {
    const val = nested[nestedKey];
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  }

  const existing = existingConfig[fallbackKey];
  return typeof existing === 'string' && existing.trim() ? existing.trim() : null;
}

function asConfigObject(
  value: Json | Record<string, unknown> | null | undefined
): GatewayConnectionConfig {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as GatewayConnectionConfig;
  }
  return {};
}

function parseProvider(value: unknown): SettingsGatewayProvider | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase() as SettingsGatewayProvider;
  return VALID_PROVIDERS.has(normalized) ? normalized : null;
}

function parseMode(
  value: unknown,
  fallback: GatewayMode | null = null
): GatewayMode | null {
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim().toLowerCase() as GatewayMode;
  return VALID_MODES.has(normalized) ? normalized : null;
}

async function getAuthenticatedSupabase(req: Request) {
  const authHeader = req.headers.get('authorization');
  const bearerMatch = authHeader?.match(/^Bearer\s+(.+)$/i);
  const token = bearerMatch?.[1]?.trim();

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();

  if (token && supabaseUrl && supabaseAnonKey) {
    const tokenClient = createSupabaseClient<Database>(
      supabaseUrl,
      supabaseAnonKey,
      {
        global: {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    );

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

function rowToFormState(
  row: GatewayConnectionRow
): GatewayConnectionFormState | null {
  const provider = parseProvider(row.provider);
  const mode = parseMode(row.mode);
  if (!provider || !mode) return null;

  const cfg = asConfigObject(row.config);
  const rawPublicKey = (row.public_key ?? '').trim();
  const publicKeyIsEmail = isEmailValue(rawPublicKey);
  const safePublicKey = publicKeyIsEmail ? '' : rawPublicKey;

  const configEmail =
    typeof cfg.account_email === 'string' ? cfg.account_email.trim() : '';
  const fallbackEmail = !configEmail && publicKeyIsEmail ? rawPublicKey : '';

  const previousWebhookSecret =
    typeof cfg.previous_webhook_secret === 'string'
      ? cfg.previous_webhook_secret.trim()
      : '';
  const previousSecretExpiresAt =
    typeof cfg.previous_secret_expires_at === 'string'
      ? cfg.previous_secret_expires_at.trim()
      : '';

  return {
    provider,
    mode,
    publicKey: safePublicKey,
    secretKey: (row.secret_key ?? '').trim(),
    webhookSecret: (row.webhook_secret ?? '').trim(),
    previousWebhookSecret,
    previousSecretExpiresAt,
    accountEmail: configEmail || fallbackEmail,
    payoneerProgramId:
      typeof cfg.program_id === 'string' ? cfg.program_id.trim() : '',
    payoneerAccountRef:
      typeof cfg.account_ref === 'string' ? cfg.account_ref.trim() : '',
    enabled: row.is_enabled,
    config: cfg,
  };
}

function safeInvalidateSecretCache(tenantId: string) {
  try {
    invalidateTenantSecretCache(tenantId);
  } catch {
    // Do not fail settings save if cache invalidation is unavailable in an environment.
  }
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
        .select(GATEWAY_SELECT_COLUMNS)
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
  for (const row of rows ?? []) {
    const state = rowToFormState(row);
    if (state) {
      connections[`${state.provider}:${state.mode}`] = state;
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

  const workspaceName =
    pickString(body, ['businessName', 'business_name', 'name']) ||
    user.email?.split('@')[0] ||
    'My Workspace';
  const defaultCurrency = normalizeCurrency(
    pickString(body, ['defaultCurrency', 'default_currency', 'currency']),
    'ZAR'
  );
  const payoutEmail =
    typeof body.payoneerEmail === 'string'
      ? body.payoneerEmail.trim() || user.email || null
      : typeof body.payoutEmail === 'string'
        ? body.payoutEmail.trim() || user.email || null
        : user.email || null;
  const supportEmail =
    pickString(body, ['supportEmail', 'support_email']) ||
    payoutEmail ||
    user.email ||
    'support@example.com';

  if (!membership) {
    const newTenantPayload: TenantInsert = {
      name: workspaceName,
      slug: buildTenantSlug(workspaceName),
      default_currency: defaultCurrency,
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

  const incomingName = pickString(body, [
    'businessName',
    'business_name',
    'name',
  ]);
  if (incomingName) {
    tenantUpdate.name = incomingName;
  }

  const incomingCurrency = pickString(body, [
    'defaultCurrency',
    'default_currency',
    'currency',
  ]);
  if (incomingCurrency) {
    tenantUpdate.default_currency = normalizeCurrency(incomingCurrency, 'ZAR');
  }

  if (typeof body.payoneerEmail === 'string') {
    tenantUpdate.payout_email = body.payoneerEmail.trim() || null;
  } else if (typeof body.payoutEmail === 'string') {
    tenantUpdate.payout_email = body.payoutEmail.trim() || null;
  }

  const incomingSupportEmail = pickString(body, [
    'supportEmail',
    'support_email',
  ]);
  if (incomingSupportEmail) {
    tenantUpdate.support_email = incomingSupportEmail;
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
    const provider = parseProvider(rawConn.provider);
    const mode = parseMode(rawConn.mode, 'test');

    if (!provider) {
      return NextResponse.json(
        { error: 'Invalid gateway provider' },
        { status: 400 }
      );
    }
    if (!mode) {
      return NextResponse.json(
        { error: 'Invalid gateway mode' },
        { status: 400 }
      );
    }

    const { data: existingConn } = await db
      .from('tenant_gateway_connections')
      .select('public_key, secret_key, webhook_secret, config')
      .eq('tenant_id', membership.tenant_id)
      .eq('provider', provider as GatewayProvider)
      .eq('mode', mode)
      .maybeSingle();

    const existingConfig = asConfigObject(existingConn?.config);
    const incomingConfig = asConfigObject(
      rawConn.config as Json | Record<string, unknown> | null | undefined
    );

    const rawPublicKey = pickString(rawConn, ['publicKey', 'public_key']) ?? '';
    const publicKeyIsEmail = isEmailValue(rawPublicKey);
    const publicKey = publicKeyIsEmail ? '' : rawPublicKey;

    const secretKey = pickString(rawConn, ['secretKey', 'secret_key']) ?? '';
    const webhookSecret =
      pickString(rawConn, ['webhookSecret', 'webhook_secret']) ?? '';

    const previousWebhookSecret = resolveClearableString(
      rawConn,
      ['previousWebhookSecret', 'previous_webhook_secret'],
      incomingConfig,
      'previous_webhook_secret',
      existingConfig,
      'previous_webhook_secret'
    );

    const previousSecretExpiresAt = resolveClearableString(
      rawConn,
      ['previousSecretExpiresAt', 'previous_secret_expires_at'],
      incomingConfig,
      'previous_secret_expires_at',
      existingConfig,
      'previous_secret_expires_at'
    );

    if (
      previousSecretExpiresAt &&
      !isValidIsoTimestamp(previousSecretExpiresAt)
    ) {
      return NextResponse.json(
        { error: 'Invalid previousSecretExpiresAt ISO timestamp' },
        { status: 400 }
      );
    }

    const accountEmail =
      pickString(rawConn, ['accountEmail', 'account_email']) ??
      pickString(incomingConfig, ['account_email']) ??
      (publicKeyIsEmail ? rawPublicKey : null);

    const programId =
      pickString(rawConn, ['payoneerProgramId', 'program_id']) ??
      pickString(incomingConfig, ['program_id']);

    const accountRef =
      pickString(rawConn, ['payoneerAccountRef', 'account_ref']) ??
      pickString(incomingConfig, ['account_ref']);

    const enabled =
      typeof rawConn.enabled === 'boolean'
        ? rawConn.enabled
        : rawConn.status !== 'disabled';

    const existingPublicKeyClean =
      existingConn?.public_key && !isEmailValue(existingConn.public_key)
        ? existingConn.public_key.trim()
        : null;

    const resolvedPublicKey = publicKey || existingPublicKeyClean || null;
    const resolvedSecretKey =
      secretKey || existingConn?.secret_key?.trim() || null;
    const resolvedWebhookSecret =
      webhookSecret || existingConn?.webhook_secret?.trim() || null;

    const status = !enabled
      ? 'disabled'
      : provider === 'generic'
        ? resolvedWebhookSecret
          ? 'active'
          : 'pending'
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
      is_enabled: enabled,
      config: {
        ...existingConfig,
        ...incomingConfig,
        account_email: accountEmail,
        program_id: programId,
        account_ref: accountRef,
        previous_webhook_secret: previousWebhookSecret,
        previous_secret_expires_at: previousSecretExpiresAt,
      } as Json,
      updated_at: nowIso,
    };

    const { data: savedRow, error: gwError } = await db
      .from('tenant_gateway_connections')
      .upsert(upsertPayload, { onConflict: 'tenant_id,provider,mode' })
      .select(GATEWAY_SELECT_COLUMNS)
      .single();

    if (gwError) {
      return NextResponse.json({ error: gwError.message }, { status: 400 });
    }

    safeInvalidateSecretCache(membership.tenant_id);

    return NextResponse.json({
      ok: true,
      tenantId: membership.tenant_id,
      connection: rowToFormState(savedRow),
    });
  }

  return NextResponse.json({ ok: true, tenantId: membership.tenant_id });
}