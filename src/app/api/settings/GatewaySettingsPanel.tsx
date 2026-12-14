'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import type { GatewayMode, GatewayProvider } from '@/lib/dunning/types';

export interface GatewayConnectionFormState {
  provider: GatewayProvider;
  mode: GatewayMode;
  publicKey: string;
  secretKey: string;
  webhookSecret: string;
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

const PROVIDERS: { id: GatewayProvider; label: string; summary: string }[] = [
  { id: 'paystack', label: 'Paystack', summary: 'African card, bank & mobile money collections' },
  { id: 'stripe', label: 'Stripe', summary: 'Global cards, subscriptions & invoices' },
  { id: 'payoneer', label: 'Payoneer', summary: 'Cross-border B2B & international payouts/collections' },
];

const MODES: GatewayMode[] = ['test', 'live'];

function isEmailValue(value: string): boolean {
  return value.includes('@');
}

function normalizeConnection(
  raw: GatewayConnectionFormState | undefined,
  provider: GatewayProvider,
  mode: GatewayMode
): GatewayConnectionFormState {
  const cfg = raw?.config && typeof raw.config === 'object' ? raw.config : {};
  const rawPublicKey = (raw?.publicKey ?? '').trim();
  const publicKeyIsEmail = isEmailValue(rawPublicKey);
  const safePublicKey = publicKeyIsEmail ? '' : rawPublicKey;

  const configEmail = typeof cfg.account_email === 'string' ? cfg.account_email.trim() : '';
  const explicitEmail = (raw?.accountEmail ?? '').trim();
  const emailFromPublicField = publicKeyIsEmail ? rawPublicKey : '';

  return {
    provider,
    mode,
    publicKey: safePublicKey,
    secretKey: (raw?.secretKey ?? '').trim(),
    webhookSecret: (raw?.webhookSecret ?? '').trim(),
    accountEmail: explicitEmail || configEmail || emailFromPublicField,
    payoneerProgramId:
      (raw?.payoneerProgramId ??
        (typeof cfg.program_id === 'string' ? cfg.program_id : '')).trim(),
    payoneerAccountRef:
      (raw?.payoneerAccountRef ??
        (typeof cfg.account_ref === 'string' ? cfg.account_ref : '')).trim(),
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

  const [provider, setProvider] = useState<GatewayProvider>('paystack');
  const [mode, setMode] = useState<GatewayMode>('test');
  const [connections, setConnections] =
    useState<Record<string, GatewayConnectionFormState>>(initialConnections);
  const [saving, setSaving] = useState(false);
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setConnections(initialConnections);
    setMessage(null);
  }, [initialConnections, tenantId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const key = `${provider}:${mode}`;
  const current = normalizeConnection(connections[key], provider, mode);

  const resolvedBaseUrl =
    baseUrl?.trim() ||
    (typeof window !== 'undefined'
      ? window.location.origin
      : 'https://dunningengine.wisorainnovations.com');

  const webhookUrl = `${resolvedBaseUrl}/api/webhooks/${provider}?tenantId=${encodeURIComponent(
    tenantId
  )}`;

  function updateField<K extends keyof GatewayConnectionFormState>(
    field: K,
    value: GatewayConnectionFormState[K]
  ) {
    if (field === 'publicKey' && typeof value === 'string' && isEmailValue(value)) {
      const trimmedEmail = value.trim();
      setConnections((prev) => {
        const base = normalizeConnection(prev[key], provider, mode);
        return {
          ...prev,
          [key]: {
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

    setConnections((prev) => {
      const base = normalizeConnection(prev[key], provider, mode);
      return {
        ...prev,
        [key]: {
          ...base,
          provider,
          mode,
          [field]: value,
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
        setCopiedWebhook(false);
      }, 2000);
    } catch {
      setMessage({ type: 'err', text: 'Could not copy webhook URL to clipboard.' });
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;

    setSaving(true);
    setMessage(null);

    const trimmedPublicKey = current.publicKey.trim();
    const cleanPublicKey = isEmailValue(trimmedPublicKey) ? '' : trimmedPublicKey;
    const cleanSecretKey = current.secretKey.trim();
    const cleanWebhookSecret = current.webhookSecret.trim();
    const cleanAccountEmail =
      (current.accountEmail ?? '').trim() ||
      (isEmailValue(trimmedPublicKey) ? trimmedPublicKey : '');
    const cleanProgramId = current.payoneerProgramId.trim();
    const cleanAccountRef = current.payoneerAccountRef.trim();

    if (isEmailValue(trimmedPublicKey)) {
      setSaving(false);
      setMessage({
        type: 'err',
        text: 'Public Key cannot be an email address. Enter your API public key in Public Key and keep emails in Account Email.',
      });
      return;
    }

    try {
      let {
        data: { session },
      } = await supabase.auth.getSession();

      if (!session?.access_token) {
        const refreshed = await supabase.auth.refreshSession();
        session = refreshed.data.session;
      }

      if (!session?.access_token) {
        setSaving(false);
        setMessage({
          type: 'err',
          text: 'Session expired or missing. Please sign in again and retry saving.',
        });
        return;
      }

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
            publicKey: cleanPublicKey,
            secretKey: cleanSecretKey,
            webhookSecret: cleanWebhookSecret,
            enabled: current.enabled,
            status: current.enabled ? 'active' : 'disabled',
            config: {
              ...(current.config ?? {}),
              account_email: cleanAccountEmail || null,
              program_id: cleanProgramId || null,
              account_ref: cleanAccountRef || null,
            },
          },
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        connection?: GatewayConnectionFormState;
      };

      if (!res.ok) {
        setMessage({
          type: 'err',
          text:
            res.status === 401
              ? 'Session expired or missing. Please sign in again and retry saving.'
              : data.error || 'Error saving gateway connection',
        });
      } else {
        if (data.connection) {
          setConnections((prev) => ({
            ...prev,
            [key]: normalizeConnection(data.connection, provider, mode),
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
      }
    } catch {
      setMessage({ type: 'err', text: 'Network error while saving gateway settings.' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSave} className="space-y-6 rounded-xl border p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex gap-2" role="tablist" aria-label="Payment Providers">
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
        {PROVIDERS.find((p) => p.id === provider)?.summary} — configuring <strong>{mode}</strong> mode.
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
                value={isEmailValue(current.publicKey) ? '' : current.publicKey}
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

        {provider === 'stripe' && (
          <div className="sm:col-span-2">
            <label
              htmlFor={`gateway-webhook-secret-stripe-${mode}`}
              className="block text-sm font-medium mb-1"
            >
              Webhook Signing Secret ({mode})
            </label>
            <input
              id={`gateway-webhook-secret-stripe-${mode}`}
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
      </div>

      <div>
        <label htmlFor={`gateway-webhook-url-${provider}-${mode}`} className="block text-sm font-medium mb-1">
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