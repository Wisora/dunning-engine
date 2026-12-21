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

export interface SecretCacheOptions {
  ttlMs?: number;
  nowMs?: () => number;
  allowEnvFallback?: boolean;
  loadFromSupabase?: (tenantId: string) => Promise<TenantSecretRow | null>;
}

const secretCache = new Map<string, CacheEntry>();
const inFlightLookups = new Map<string, Promise<TenantWebhookSecrets | null>>();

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
    return { currentSecret, previousSecret: null, previousSecretExpiresAt: null };
  }

  const expiresAt =
    expiresAtRaw instanceof Date ? expiresAtRaw : new Date(expiresAtRaw);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= nowMs) {
    return { currentSecret, previousSecret: null, previousSecretExpiresAt: null };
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

export function invalidateTenantSecretCache(tenantId?: string): void {
  if (tenantId) {
    secretCache.delete(tenantId);
    inFlightLookups.delete(tenantId);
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
      const { data, error } = await supabaseFactory()
        .from('tenant_webhook_secrets')
        .select('current_secret, previous_secret, previous_secret_expires_at')
        .eq('tenant_id', tenantId)
        .maybeSingle();

      if (error) {
        throw new Error(`Tenant secret lookup failed: ${error.message}`);
      }
      return (data as TenantSecretRow | null) ?? null;
    });

  return async function getTenantSecrets(
    tenantId: string
  ): Promise<TenantWebhookSecrets | null> {
    const currentTime = nowMs();
    const cached = secretCache.get(tenantId);

    if (cached && cached.expiresAtMs > currentTime) {
      if (!cached.value) return null;
      return normalizeSecrets(
        cached.value.currentSecret,
        cached.value.previousSecret,
        cached.value.previousSecretExpiresAt,
        currentTime
      );
    }

    const existingFlight = inFlightLookups.get(tenantId);
    if (existingFlight) return existingFlight;

    const lookupPromise = (async (): Promise<TenantWebhookSecrets | null> => {
      try {
        const row = await loadRow(tenantId);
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

        writeCache(tenantId, {
          value: normalized,
          expiresAtMs: resolvedTime + ttlMs,
        });
        return normalized;
      } finally {
        inFlightLookups.delete(tenantId);
      }
    })();

    inFlightLookups.set(tenantId, lookupPromise);
    return lookupPromise;
  };
}