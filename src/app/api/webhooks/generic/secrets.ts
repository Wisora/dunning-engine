import type { SupabaseClient } from '@supabase/supabase-js';
import type { TenantWebhookSecrets } from '../schema';

export const DEFAULT_SECRET_CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 1_000;

interface CacheEntry {
  value: TenantWebhookSecrets | null;
  expiresAtMs: number;
}

export interface TenantSecretRow {
  current_secret: string | null;
  previous_secret: string | null;
  previous_secret_expires_at: string | null;
}

interface GatewayConnectionSecretRow {
  mode: string | null;
  webhook_secret: string | null;
  config: Record<string, unknown> | null;
}

export interface SecretCacheOptions {
  ttlMs?: number;
  nowMs?: () => number;
  allowEnvFallback?: boolean;
  loadFromSupabase?: (tenantId: string) => Promise<TenantSecretRow | null>;
}

const secretCache = new Map<string, CacheEntry>();
const inFlightLookups = new Map<string, Promise<TenantWebhookSecrets | null>>();

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string
): string | null {
  const raw = obj[key];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function normalizeSecrets(
  currentRaw: string | null | undefined,
  previousRaw: string | null | undefined,
  expiresAtRaw: string | Date | null | undefined,
  nowMs: number
): TenantWebhookSecrets | null {
  const currentSecret = currentRaw?.trim();
  if (!currentSecret) return null;

  const previousSecret = previousRaw?.trim() || null;
  if (!previousSecret || !expiresAtRaw) {
    return {
      currentSecret,
      previousSecret: null,
      previousSecretExpiresAt: null,
    };
  }

  const expiresAt =
    expiresAtRaw instanceof Date ? expiresAtRaw : new Date(expiresAtRaw);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= nowMs) {
    return {
      currentSecret,
      previousSecret: null,
      previousSecretExpiresAt: null,
    };
  }

  return {
    currentSecret,
    previousSecret,
    previousSecretExpiresAt: expiresAt,
  };
}

function writeCache(tenantId: string, entry: CacheEntry): void {
  secretCache.delete(tenantId);
  if (secretCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = secretCache.keys().next().value;
    if (oldestKey) secretCache.delete(oldestKey);
  }
  secretCache.set(tenantId, entry);
}

function isMissingRelationError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('does not exist') ||
    lower.includes('schema cache') ||
    lower.includes('42p01')
  );
}

async function loadFromGatewayConnections(
  supabase: SupabaseClient,
  tenantId: string
): Promise<TenantSecretRow | null> {
  const { data, error } = await supabase
    .from('tenant_gateway_connections')
    .select('mode, webhook_secret, config')
    .eq('tenant_id', tenantId)
    .eq('provider', 'generic')
    .eq('is_enabled', true);

  if (error) {
    throw new Error(`Gateway secret lookup failed: ${error.message}`);
  }

  const rows = (data ?? []) as GatewayConnectionSecretRow[];
  if (rows.length === 0) return null;

  // Prefer 'live' over 'test' when both are enabled.
  const sorted = [...rows].sort((a, b) => {
    const aScore = a.mode === 'live' ? 2 : a.mode === 'test' ? 1 : 0;
    const bScore = b.mode === 'live' ? 2 : b.mode === 'test' ? 1 : 0;
    return bScore - aScore;
  });

  const chosen = sorted.find((r) => Boolean(r.webhook_secret?.trim())) ?? sorted[0];
  const cfg = asRecord(chosen.config);

  return {
    current_secret: chosen.webhook_secret ?? null,
    previous_secret: readOptionalString(cfg, 'previous_webhook_secret'),
    previous_secret_expires_at: readOptionalString(cfg, 'previous_secret_expires_at'),
  };
}

export function invalidateTenantSecretCache(tenantId?: string): void {
  if (tenantId) {
    const cleanId = tenantId.trim();
    secretCache.delete(cleanId);
    inFlightLookups.delete(cleanId);
    return;
  }
  secretCache.clear();
  inFlightLookups.clear();
}

export function createTenantSecretResolver(
  supabaseFactory: () => SupabaseClient,
  options: SecretCacheOptions = {}
) {
  const ttlMs = options.ttlMs ?? DEFAULT_SECRET_CACHE_TTL_MS;
  const nowMs = options.nowMs ?? (() => Date.now());
  const allowEnvFallback = options.allowEnvFallback ?? false;

  const loadRow =
    options.loadFromSupabase ??
    (async (tenantId: string): Promise<TenantSecretRow | null> => {
      const client = supabaseFactory();

      const { data, error } = await client
        .from('tenant_webhook_secrets')
        .select('current_secret, previous_secret, previous_secret_expires_at')
        .eq('tenant_id', tenantId)
        .maybeSingle();

      if (error) {
        if (isMissingRelationError(error.message)) {
          return loadFromGatewayConnections(client, tenantId);
        }
        throw new Error(`Tenant secret lookup failed: ${error.message}`);
      }

      return (data as TenantSecretRow | null) ?? null;
    });

  return async function getTenantSecrets(
    tenantId: string
  ): Promise<TenantWebhookSecrets | null> {
    const cleanId = tenantId.trim();
    if (!cleanId) return null;

    const currentTime = nowMs();
    const cached = secretCache.get(cleanId);

    if (cached && cached.expiresAtMs > currentTime) {
      if (!cached.value) return null;
      return normalizeSecrets(
        cached.value.currentSecret,
        cached.value.previousSecret,
        cached.value.previousSecretExpiresAt,
        currentTime
      );
    }

    const existingFlight = inFlightLookups.get(cleanId);
    if (existingFlight) return existingFlight;

    const lookupPromise = (async (): Promise<TenantWebhookSecrets | null> => {
      try {
        const row = await loadRow(cleanId);
        const resolvedTime = nowMs();

        const normalized = row
          ? normalizeSecrets(
              row.current_secret,
              row.previous_secret,
              row.previous_secret_expires_at,
              resolvedTime
            )
          : allowEnvFallback
            ? normalizeSecrets(
                process.env.GENERIC_WEBHOOK_SECRET,
                process.env.GENERIC_WEBHOOK_PREVIOUS_SECRET,
                process.env.GENERIC_WEBHOOK_PREVIOUS_EXPIRES_AT,
                resolvedTime
              )
            : null;

        writeCache(cleanId, {
          value: normalized,
          expiresAtMs: resolvedTime + ttlMs,
        });
        return normalized;
      } finally {
        inFlightLookups.delete(cleanId);
      }
    })();

    inFlightLookups.set(cleanId, lookupPromise);
    return lookupPromise;
  };
}