'use client';

import React, { useState } from 'react';
import type { GatewayMode, GatewayProvider } from '@/lib/dunning/types';

export interface GatewayConnectionFormState {
  provider: GatewayProvider;
  mode: GatewayMode;
  publicKey: string;
  secretKey: string;
  webhookSecret: string;
  payoneerProgramId: string;
  payoneerAccountRef: string;
  enabled: boolean;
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

export default function GatewaySettingsPanel({
  tenantId,
  baseUrl = 'https://dunningengine.wisorainnovations.com',
  initialConnections,
  onSaved,
}: Props) {
  const [provider, setProvider] = useState<GatewayProvider>('paystack');
  const [mode, setMode] = useState<GatewayMode>('test');
  const [connections, setConnections] =
    useState<Record<string, GatewayConnectionFormState>>(initialConnections);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const key = `${provider}:${mode}`;
  const current: GatewayConnectionFormState = connections[key] ?? {
    provider,
    mode,
    publicKey: '',
    secretKey: '',
    webhookSecret: '',
    payoneerProgramId: '',
    payoneerAccountRef: '',
    enabled: true,
  };

  const webhookUrl = `${baseUrl}/api/webhooks/${provider}?tenantId=${tenantId}`;

  function updateField<K extends keyof GatewayConnectionFormState>(
    field: K,
    value: GatewayConnectionFormState[K]
  ) {
    setConnections((prev) => ({
      ...prev,
      [key]: { ...current, provider, mode, [field]: value },
    }));
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMessage(null);

    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gatewayConnection: {
            provider,
            mode,
            publicKey: current.publicKey.trim(),
            secretKey: current.secretKey.trim(),
            webhookSecret: current.webhookSecret.trim(),
            status: current.enabled ? 'active' : 'disabled',
            config: {
              program_id: current.payoneerProgramId.trim() || null,
              account_ref: current.payoneerAccountRef.trim() || null,
            },
          },
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        setMessage({ type: 'err', text: data.error || 'Error saving gateway connection' });
      } else {
        setMessage({
          type: 'ok',
          text: `Saved ${provider.toUpperCase()} (${mode}) connection settings.`,
        });
        onSaved?.();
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
          {(['test', 'live'] as GatewayMode[]).map((m) => (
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

      {(provider === 'paystack' || provider === 'stripe') && (
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="block text-sm font-medium mb-1">
              {provider === 'stripe' ? 'Publishable Key' : 'Public Key'} ({mode})
            </label>
            <input
              type="text"
              value={current.publicKey}
              onChange={(e) => updateField('publicKey', e.target.value)}
              placeholder={mode === 'test' ? 'pk_test_...' : 'pk_live_...'}
              className="w-full rounded-lg border px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">
              Secret Key ({mode})
            </label>
            <input
              type="password"
              value={current.secretKey}
              onChange={(e) => updateField('secretKey', e.target.value)}
              placeholder={mode === 'test' ? 'sk_test_...' : 'sk_live_...'}
              className="w-full rounded-lg border px-3 py-2 text-sm"
            />
          </div>
        </div>
      )}

      {provider === 'stripe' && (
        <div>
          <label className="block text-sm font-medium mb-1">
            Webhook Signing Secret ({mode})
          </label>
          <input
            type="password"
            value={current.webhookSecret}
            onChange={(e) => updateField('webhookSecret', e.target.value)}
            placeholder="whsec_..."
            className="w-full rounded-lg border px-3 py-2 text-sm"
          />
        </div>
      )}

      {provider === 'payoneer' && (
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="block text-sm font-medium mb-1">Program / Partner ID</label>
            <input
              type="text"
              value={current.payoneerProgramId}
              onChange={(e) => updateField('payoneerProgramId', e.target.value)}
              placeholder="e.g. 1000..."
              className="w-full rounded-lg border px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Payee / Account Reference</label>
            <input
              type="text"
              value={current.payoneerAccountRef}
              onChange={(e) => updateField('payoneerAccountRef', e.target.value)}
              placeholder="e.g. billing@yourglobaldomain.com"
              className="w-full rounded-lg border px-3 py-2 text-sm"
            />
          </div>
          <div className="sm:col-span-2">
            <label className="block text-sm font-medium mb-1">Webhook / API Secret</label>
            <input
              type="password"
              value={current.webhookSecret}
              onChange={(e) => updateField('webhookSecret', e.target.value)}
              placeholder="Enter Payoneer webhook secret"
              className="w-full rounded-lg border px-3 py-2 text-sm"
            />
          </div>
        </div>
      )}

      <div>
        <label className="block text-sm font-medium mb-1">Webhook Endpoint URL</label>
        <div className="flex gap-2">
          <input
            type="text"
            readOnly
            value={webhookUrl}
            className="w-full rounded-lg border bg-gray-50 px-3 py-2 text-xs text-gray-700"
          />
          <button
            type="button"
            onClick={() => navigator.clipboard?.writeText(webhookUrl)}
            className="rounded-lg border px-3 py-2 text-xs font-medium hover:bg-gray-50"
          >
            Copy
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
        <p
          className={`text-sm ${
            message.type === 'ok' ? 'text-green-700' : 'text-red-600'
          }`}
        >
          {message.text}
        </p>
      )}
    </form>
  );
}