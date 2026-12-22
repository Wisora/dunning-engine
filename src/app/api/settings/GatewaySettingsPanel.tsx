'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import type { GatewayMode, GatewayProvider } from '@/lib/dunning/types';

export type SettingsGatewayProvider = GatewayProvider | 'generic';

export interface GatewayConnectionFormState {
  provider: SettingsGatewayProvider;
  mode: GatewayMode;
  publicKey: string;
  secretKey: string;
  webhookSecret: string;
  previousWebhookSecret?: string;
  previousSecretExpiresAt?: string;
  accountEmail?: string;
  payoneerProgramId: string;
  payoneerAccountRef: string;
  enabled: boolean;
  config?: Record<string, unknown>;
}

interface Props {
  tenantId: string;
  baseUrl?: string;
  initialConnections: Record<string, GatewayConnectionFormState>;
  onSaved?: () => void;
}

const PROVIDERS: readonly { id: SettingsGatewayProvider; label: string; summary: string }[] = [
  { id: 'paystack', label: 'Paystack', summary: 'African card, bank & mobile money collections' },
  { id: 'stripe', label: 'Stripe', summary: 'Global cards, subscriptions & invoices' },
  { id: 'payoneer', label: 'Payoneer', summary: 'Cross-border B2B & international payouts/collections' },
  {
    id: 'generic',
    label: 'Generic HMAC',
    summary: 'Global custom/regional PSPs via HMAC-SHA256 & signed headers',
  },
];

const MODES: readonly GatewayMode[] = ['test', 'live'];

function isEmailValue(value: string): boolean {
  return value.includes('@');
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeBaseUrl(raw?: string): string {
  const fallback =
    typeof window !== 'undefined'
      ? window.location.origin
      : 'https://dunningengine.wisorainnovations.com';
  const candidate = (raw ?? '').trim() || fallback;
  return candidate.replace(/\/+$/, '');
}

function isValidIsoTimestamp(value: string): boolean {
  if (!value) return true;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

function formatRotationWindowStatus(rawExpiry: string): {
  label: string;
  tone: 'muted' | 'active' | 'expired';
} {
  const trimmed = rawExpiry.trim();
  if (!trimmed) {
    return { label: 'No active window', tone: 'muted' };
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    return { label: 'Invalid ISO date', tone: 'expired' };
  }
  const formatted = new Date(parsedMs).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  if (parsedMs <= Date.now()) {
    return { label: `Expired (${formatted})`, tone: 'expired' };
  }
  return { label: `Active until ${formatted}`, tone: 'active' };
}

function normalizeConnection(
  raw: GatewayConnectionFormState | undefined,
  provider: SettingsGatewayProvider,
  mode: GatewayMode
): GatewayConnectionFormState {
  const cfg = raw?.config && typeof raw.config === 'object' ? raw.config : {};
  const rawPublicKey = asTrimmedString(raw?.publicKey);
  const publicKeyIsEmail = isEmailValue(rawPublicKey);
  const safePublicKey = publicKeyIsEmail ? '' : rawPublicKey;

  const configEmail = asTrimmedString(cfg.account_email);
  const explicitEmail = asTrimmedString(raw?.accountEmail);
  const emailFromPublicField = publicKeyIsEmail ? rawPublicKey : '';

  const previousSecret =
    asTrimmedString(raw?.previousWebhookSecret) || asTrimmedString(cfg.previous_webhook_secret);
  const expiresAt =
    asTrimmedString(raw?.previousSecretExpiresAt) ||
    asTrimmedString(cfg.previous_secret_expires_at);

  return {
    provider,
    mode,
    publicKey: safePublicKey,
    secretKey: asTrimmedString(raw?.secretKey),
    webhookSecret: asTrimmedString(raw?.webhookSecret),
    previousWebhookSecret: previousSecret,
    previousSecretExpiresAt: expiresAt,
    accountEmail: explicitEmail || configEmail || emailFromPublicField,
    payoneerProgramId:
      asTrimmedString(raw?.payoneerProgramId) || asTrimmedString(cfg.program_id),
    payoneerAccountRef:
      asTrimmedString(raw?.payoneerAccountRef) || asTrimmedString(cfg.account_ref),
    enabled: raw?.enabled ?? true,
    config: cfg,
  };
}

export default function GatewaySettingsPanel({
  tenantId,
  baseUrl,
  initialConnections,
  onSaved,
}: Props) {
  const supabase = useMemo(() => createClient(), []);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const dirtyKeysRef = useRef<Set<string>>(new Set());

  const [provider, setProvider] = useState<SettingsGatewayProvider>('paystack');
  const [mode, setMode] = useState<GatewayMode>('test');
  const [connections, setConnections] =
    useState<Record<string, GatewayConnectionFormState>>(initialConnections);
  const [saving, setSaving] = useState(false);
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Merge server props without clobbering tabs the user has edited locally.
  useEffect(() => {
    dirtyKeysRef.current.clear();
    setConnections(initialConnections);
    setMessage(null);
  }, [tenantId]);

  useEffect(() => {
    setConnections((prev) => {
      const next: Record<string, GatewayConnectionFormState> = { ...prev };
      for (const [k, incoming] of Object.entries(initialConnections)) {
        if (!dirtyKeysRef.current.has(k)) {
          next[k] = incoming;
        }
      }
      return next;
    });
  }, [initialConnections]);

  const activeKey = `${provider}:${mode}`;
  const current = useMemo(
    () => normalizeConnection(connections[activeKey], provider, mode),
    [connections, activeKey, provider, mode]
  );

  const activeProviderMeta = useMemo(
    () => PROVIDERS.find((p) => p.id === provider),
    [provider]
  );

  const rotationStatus = useMemo(
    () => formatRotationWindowStatus(current.previousSecretExpiresAt ?? ''),
    [current.previousSecretExpiresAt]
  );

  const hasRotationValues = Boolean(
    (current.previousWebhookSecret ?? '').trim() ||
      (current.previousSecretExpiresAt ?? '').trim()
  );

  const webhookUrl = `${normalizeBaseUrl(baseUrl)}/api/webhooks/generic/${encodeURIComponent(
    tenantId
  )}`;

  function updateField<K extends keyof GatewayConnectionFormState>(
    field: K,
    value: GatewayConnectionFormState[K]
  ) {
    if (field === 'publicKey' && typeof value === 'string' && isEmailValue(value)) {
      const trimmedEmail = value.trim();
      dirtyKeysRef.current.add(activeKey);
      setConnections((prev) => {
        const base = normalizeConnection(prev[activeKey], provider, mode);
        return {
          ...prev,
          [activeKey]: {
            ...base,
            provider,
            mode,
            publicKey: '',
            accountEmail: trimmedEmail,
          },
        };
      });
      setMessage({
        type: 'err',
        text: 'Email addresses cannot be placed in Public Key—moved to Account / Contact Email.',
      });
      return;
    }

    setMessage((prev) => (prev?.type === 'err' ? null : prev));
    dirtyKeysRef.current.add(activeKey);

    setConnections((prev) => {
      const base = normalizeConnection(prev[activeKey], provider, mode);
      return {
        ...prev,
        [activeKey]: {
          ...base,
          provider,
          mode,
          [field]: value,
        },
      };
    });
  }

  function clearRotationFields() {
    setMessage((prev) => (prev?.type === 'err' ? null : prev));
    dirtyKeysRef.current.add(activeKey);
    setConnections((prev) => {
      const base = normalizeConnection(prev[activeKey], provider, mode);
      return {
        ...prev,
        [activeKey]: {
          ...base,
          provider,
          mode,
          previousWebhookSecret: '',
          previousSecretExpiresAt: '',
        },
      };
    });
  }

  async function handleCopyWebhook() {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(webhookUrl);
      setCopiedWebhook(true);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedWebhook(false);
      }, 2000);
    } catch {
      setMessage({ type: 'err', text: 'Could not copy webhook URL to clipboard.' });
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;

    const trimmedPublicKey = current.publicKey.trim();
    const cleanSecretKey = current.secretKey.trim();
    const cleanWebhookSecret = current.webhookSecret.trim();
    const cleanPreviousWebhookSecret = (current.previousWebhookSecret ?? '').trim();
    const cleanPreviousSecretExpiresAt = (current.previousSecretExpiresAt ?? '').trim();
    const cleanAccountEmail = (current.accountEmail ?? '').trim();
    const cleanProgramId = current.payoneerProgramId.trim();
    const cleanAccountRef = current.payoneerAccountRef.trim();

    if (isEmailValue(trimmedPublicKey)) {
      setMessage({
        type: 'err',
        text: 'Public Key cannot be an email address. Enter your API public key in Public Key and keep emails in Account Email.',
      });
      return;
    }

    if (!isValidIsoTimestamp(cleanPreviousSecretExpiresAt)) {
      setMessage({
        type: 'err',
        text: 'Previous Secret Expires At must be a valid ISO timestamp (e.g. YYYY-MM-DDTHH:mm:ssZ).',
      });
      return;
    }

    setSaving(true);
    setMessage(null);

    try {
      let {
        data: { session },
      } = await supabase.auth.getSession();

      if (!session?.access_token) {
        const refreshed = await supabase.auth.refreshSession();
        session = refreshed.data.session;
      }

      if (!session?.access_token) {
        if (mountedRef.current) {
          setMessage({
            type: 'err',
            text: 'Session expired or missing. Please sign in again and retry saving.',
          });
        }
        return;
      }

      const baseConfig =
        current.config && typeof current.config === 'object' ? current.config : {};

      const res = await fetch('/api/settings', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          gatewayConnection: {
            tenantId,
            provider,
            mode,
            accountEmail: cleanAccountEmail || null,
            publicKey: trimmedPublicKey,
            secretKey: cleanSecretKey,
            webhookSecret: cleanWebhookSecret,
            previousWebhookSecret: cleanPreviousWebhookSecret || null,
            previousSecretExpiresAt: cleanPreviousSecretExpiresAt || null,
            enabled: current.enabled,
            status: current.enabled ? 'active' : 'disabled',
            config: {
              ...baseConfig,
              account_email: cleanAccountEmail || null,
              program_id: cleanProgramId || null,
              account_ref: cleanAccountRef || null,
              previous_webhook_secret: cleanPreviousWebhookSecret || null,
              previous_secret_expires_at: cleanPreviousSecretExpiresAt || null,
            },
          },
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        connection?: GatewayConnectionFormState;
      };

      if (!mountedRef.current) return;

      if (!res.ok) {
        setMessage({
          type: 'err',
          text:
            res.status === 401
              ? 'Session expired or missing. Please sign in again and retry saving.'
              : data.error || 'Error saving gateway connection',
        });
        return;
      }

      dirtyKeysRef.current.delete(activeKey);

      if (data.connection) {
        const merged = normalizeConnection(data.connection, provider, mode);
        setConnections((prev) => ({
          ...prev,
          [activeKey]: {
            ...merged,
            // Preserve local secrets if API returns masked/empty values.
            secretKey: merged.secretKey || cleanSecretKey,
            webhookSecret: merged.webhookSecret || cleanWebhookSecret,
            previousWebhookSecret:
              merged.previousWebhookSecret || cleanPreviousWebhookSecret,
          },
        }));
      }

      setMessage({
        type: 'ok',
        text: `Saved ${provider.toUpperCase()} (${mode}) connection settings — configuration saved.`,
      });

      try {
        onSaved?.();
      } catch {
        // Keep save confirmation visible even if parent refresh fails
      }
    } catch {
      if (mountedRef.current) {
        setMessage({ type: 'err', text: 'Network error while saving gateway settings.' });
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }

  return (
    <form onSubmit={handleSave} className="space-y-6 rounded-xl border p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Payment Providers">
          {PROVIDERS.map((p) => {
            const active = p.id === provider;
            return (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setProvider(p.id);
                  setMessage(null);
                }}
                className={`rounded-lg px-4 py-2 text-sm font-medium border ${
                  active ? 'bg-black text-white border-black' : 'bg-white text-gray-800'
                }`}
              >
                {p.label}
              </button>
            );
          })}
        </div>

        <div className="inline-flex rounded-lg border p-1">
          {MODES.map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => {
                setMode(m);
                setMessage(null);
              }}
              className={`rounded-md px-3 py-1 text-xs font-semibold uppercase ${
                mode === m ? 'bg-gray-900 text-white' : 'text-gray-600'
              }`}
            >
              {m}
            </button>
          ))}
        </div>
      </div>

      <p className="text-sm text-gray-600">
        {activeProviderMeta?.summary} — configuring <strong>{mode}</strong> mode.
      </p>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label
            htmlFor={`gateway-account-email-${provider}-${mode}`}
            className="block text-sm font-medium mb-1"
          >
            Account / Contact Email ({mode})
          </label>
          <input
            id={`gateway-account-email-${provider}-${mode}`}
            type="email"
            value={current.accountEmail ?? ''}
            onChange={(e) => updateField('accountEmail', e.target.value)}
            placeholder={`account@${provider}.example.com`}
            className="w-full rounded-lg border px-3 py-2 text-sm"
          />
          <p className="mt-1 text-xs text-gray-500">
            Dedicated email field for this gateway account—kept separate from API public and secret keys.
          </p>
        </div>

        {(provider === 'paystack' || provider === 'stripe') && (
          <>
            <div>
              <label
                htmlFor={`gateway-public-key-${provider}-${mode}`}
                className="block text-sm font-medium mb-1"
              >
                {provider === 'stripe' ? 'Publishable Key' : 'Public Key'} ({mode})
              </label>
              <input
                id={`gateway-public-key-${provider}-${mode}`}
                type="text"
                inputMode="text"
                autoComplete="off"
                value={current.publicKey}
                onChange={(e) => updateField('publicKey', e.target.value)}
                placeholder={mode === 'test' ? 'pk_test_...' : 'pk_live_...'}
                className="w-full rounded-lg border px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label
                htmlFor={`gateway-secret-key-${provider}-${mode}`}
                className="block text-sm font-medium mb-1"
              >
                Secret Key ({mode})
              </label>
              <input
                id={`gateway-secret-key-${provider}-${mode}`}
                type="password"
                autoComplete="off"
                value={current.secretKey}
                onChange={(e) => updateField('secretKey', e.target.value)}
                placeholder={mode === 'test' ? 'sk_test_...' : 'sk_live_...'}
                className="w-full rounded-lg border px-3 py-2 text-sm"
              />
            </div>
          </>
        )}

        {(provider === 'stripe' || provider === 'generic') && (
          <div className="sm:col-span-2">
            <label
              htmlFor={`gateway-webhook-secret-${provider}-${mode}`}
              className="block text-sm font-medium mb-1"
            >
              Webhook Signing Secret ({mode})
            </label>
            <input
              id={`gateway-webhook-secret-${provider}-${mode}`}
              type="password"
              autoComplete="off"
              value={current.webhookSecret}
              onChange={(e) => updateField('webhookSecret', e.target.value)}
              placeholder="whsec_..."
              className="w-full rounded-lg border px-3 py-2 text-sm"
            />
          </div>
        )}

        {provider === 'payoneer' && (
          <>
            <div>
              <label
                htmlFor={`gateway-payoneer-program-${mode}`}
                className="block text-sm font-medium mb-1"
              >
                Program / Partner ID
              </label>
              <input
                id={`gateway-payoneer-program-${mode}`}
                type="text"
                value={current.payoneerProgramId}
                onChange={(e) => updateField('payoneerProgramId', e.target.value)}
                placeholder="e.g. 1000..."
                className="w-full rounded-lg border px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label
                htmlFor={`gateway-payoneer-ref-${mode}`}
                className="block text-sm font-medium mb-1"
              >
                Payee / Account Reference
              </label>
              <input
                id={`gateway-payoneer-ref-${mode}`}
                type="text"
                value={current.payoneerAccountRef}
                onChange={(e) => updateField('payoneerAccountRef', e.target.value)}
                placeholder="e.g. PAYONEER-REF-001"
                className="w-full rounded-lg border px-3 py-2 text-sm"
              />
            </div>

            <div className="sm:col-span-2">
              <label
                htmlFor={`gateway-webhook-secret-payoneer-${mode}`}
                className="block text-sm font-medium mb-1"
              >
                Webhook / API Secret
              </label>
              <input
                id={`gateway-webhook-secret-payoneer-${mode}`}
                type="password"
                autoComplete="off"
                value={current.webhookSecret}
                onChange={(e) => updateField('webhookSecret', e.target.value)}
                placeholder="Enter Payoneer webhook secret"
                className="w-full rounded-lg border px-3 py-2 text-sm"
              />
            </div>
          </>
        )}

        <div className="sm:col-span-2 rounded-lg border bg-gray-50/70 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold uppercase tracking-wide text-gray-700">
                Zero-Downtime Secret Rotation (Optional)
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  rotationStatus.tone === 'active'
                    ? 'bg-emerald-100 text-emerald-800'
                    : rotationStatus.tone === 'expired'
                      ? 'bg-amber-100 text-amber-800'
                      : 'bg-gray-200 text-gray-600'
                }`}
              >
                {rotationStatus.label}
              </span>
            </div>

            {hasRotationValues && (
              <button
                type="button"
                onClick={clearRotationFields}
                className="text-xs font-medium text-gray-600 underline hover:text-gray-900"
              >
                Clear rotation fields
              </button>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor={`gateway-prev-secret-${provider}-${mode}`}
                className="block text-xs font-medium mb-1"
              >
                Previous Signing Secret
              </label>
              <input
                id={`gateway-prev-secret-${provider}-${mode}`}
                type="password"
                autoComplete="off"
                value={current.previousWebhookSecret ?? ''}
                onChange={(e) => updateField('previousWebhookSecret', e.target.value)}
                placeholder="whsec_previous_..."
                className="w-full rounded-lg border bg-white px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label
                htmlFor={`gateway-prev-expires-${provider}-${mode}`}
                className="block text-xs font-medium mb-1"
              >
                Previous Secret Expires At (ISO)
              </label>
              <input
                id={`gateway-prev-expires-${provider}-${mode}`}
                type="text"
                value={current.previousSecretExpiresAt ?? ''}
                onChange={(e) => updateField('previousSecretExpiresAt', e.target.value)}
                placeholder="YYYY-MM-DDTHH:mm:ssZ"
                className="w-full rounded-lg border bg-white px-3 py-2 text-sm"
              />
            </div>
          </div>
        </div>
      </div>

      <div>
        <label
          htmlFor={`gateway-webhook-url-${provider}-${mode}`}
          className="block text-sm font-medium mb-1"
        >
          Webhook Endpoint URL
        </label>
        <div className="flex gap-2">
          <input
            id={`gateway-webhook-url-${provider}-${mode}`}
            type="text"
            readOnly
            value={webhookUrl}
            className="w-full rounded-lg border bg-gray-50 px-3 py-2 text-xs text-gray-700"
          />
          <button
            type="button"
            onClick={() => void handleCopyWebhook()}
            className="rounded-lg border px-3 py-2 text-xs font-medium hover:bg-gray-50"
          >
            {copiedWebhook ? 'Copied!' : 'Copy'}
          </button>
        </div>
        <p className="mt-1 text-xs text-gray-500">
          Send signed POSTs with <code>x-webhook-signature</code>, <code>x-webhook-timestamp</code>, and{' '}
          <code>x-webhook-event-id</code>.
        </p>
      </div>

      <div className="flex items-center justify-between pt-2">
        <label className="inline-flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={current.enabled}
            onChange={(e) => updateField('enabled', e.target.checked)}
          />
          Connection active for {mode} webhooks
        </label>

        <button
          type="submit"
          disabled={saving}
          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          {saving ? 'Saving...' : 'Save Configuration'}
        </button>
      </div>

      {message && (
        <div
          role={message.type === 'ok' ? 'status' : 'alert'}
          aria-live="polite"
          className={`rounded-lg border px-3.5 py-2.5 text-sm font-medium ${
            message.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-red-200 bg-red-50 text-red-700'
          }`}
        >
          {message.type === 'ok' ? `✓ ${message.text}` : message.text}
        </div>
      )}
    </form>
  );
}