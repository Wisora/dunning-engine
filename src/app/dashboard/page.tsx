'use client';

import React, { useEffect, useState, useMemo, useCallback } from 'react';
import { createClient, Session } from '@supabase/supabase-js';
import { Database } from '@/types/database.types';
import { SiteFooter } from '@/components/SiteFooter';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

// Browser-safe client using public credentials
const supabase = createClient<Database>(
  supabaseUrl || 'https://placeholder.supabase.co',
  supabaseAnonKey || 'placeholder-anon-key'
);

type Tenant = Database['public']['Tables']['tenants']['Row'];
type FailedInvoice = Database['public']['Tables']['failed_invoices']['Row'];
type BillingInterval = 'monthly' | 'annual';
type InvoiceFilter = 'all' | 'pending' | 'retrying' | 'recovered' | 'failed';

interface Tier {
  name: string;
  badge?: string;
  monthlyZar: number;
  annualZar: number;
  monthlyUsd: number;
  annualUsd: number;
  description: string;
  highlights: string[];
}

const TIERS: Tier[] = [
  {
    name: 'Starter',
    monthlyZar: 499,
    annualZar: 4990,
    monthlyUsd: 49,
    annualUsd: 490,
    description:
      'Automated payment recovery for early-stage SaaS apps—ideal for solo founders recovering their first failed invoices.',
    highlights: [
      'Up to 100 failed invoices / mo',
      'Automated dunning email sequence',
      'Hosted payment recovery links',
    ],
  },
  {
    name: 'Growth',
    badge: 'Most Popular',
    monthlyZar: 1299,
    annualZar: 12990,
    monthlyUsd: 129,
    annualUsd: 1290,
    description:
      'Higher-volume recovery with custom business branding and sender details—built for growing subscription businesses.',
    highlights: [
      'Up to 1,000 failed invoices / mo',
      'Custom business branding & sender details',
      'Priority retry & recovery analytics',
    ],
  },
  {
    name: 'Scale',
    monthlyZar: 2999,
    annualZar: 29990,
    monthlyUsd: 299,
    annualUsd: 2990,
    description:
      'High-capacity dunning for scaling companies and multi-product operators needing higher volume and priority support.',
    highlights: [
      'Unlimited failed invoices',
      'Multi-gateway & high-volume routing',
      'Priority onboarding & support',
    ],
  },
];

export default function FounderDashboard() {
  const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

  // --- Auth State ---
  const [session, setSession] = useState<Session | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(true);
  const [authSubmitting, setAuthSubmitting] = useState<boolean>(false);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [emailInput, setEmailInput] = useState<string>('');
  const [passwordInput, setPasswordInput] = useState<string>('');
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [rememberMe, setRememberMe] = useState<boolean>(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  // --- Dashboard State ---
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [invoices, setInvoices] = useState<FailedInvoice[]>([]);
  const [dataLoading, setDataLoading] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<'overview' | 'settings' | 'pricing'>('overview');
  const [billingInterval, setBillingInterval] = useState<BillingInterval>('monthly');
  const [invoiceSearch, setInvoiceSearch] = useState<string>('');
  const [invoiceFilter, setInvoiceFilter] = useState<InvoiceFilter>('all');
  const [copiedToken, setCopiedToken] = useState<string | null>(null);
  const [copiedWebhook, setCopiedWebhook] = useState<boolean>(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [checkoutSuccessBanner, setCheckoutSuccessBanner] = useState<boolean>(false);
  const [subscribingKey, setSubscribingKey] = useState<string | null>(null);

  // --- Settings Form State ---
  const [settingsForm, setSettingsForm] = useState({
    business_name: '',
    support_email: '',
    currency: 'ZAR',
    paystack_public_key: '',
    paystack_secret_key: '',
    resend_api_key: '',
    payoneer_email: '',
  });
  const [savingSettings, setSavingSettings] = useState<boolean>(false);
  const [settingsNotification, setSettingsNotification] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // 0. Handle URL Query Params (?tab=pricing&checkout=success)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const tabParam = params.get('tab');
    const checkoutParam = params.get('checkout');

    if (tabParam === 'pricing' || tabParam === 'settings' || tabParam === 'overview') {
      setActiveTab(tabParam);
    }

    if (checkoutParam === 'success') {
      setCheckoutSuccessBanner(true);
      const cleanUrl = `${window.location.pathname}${
        tabParam ? `?tab=${encodeURIComponent(tabParam)}` : ''
      }`;
      window.history.replaceState({}, '', cleanUrl);
    }
  }, []);

  // 1. Initial Session Handshake
  useEffect(() => {
    if (!isSupabaseConfigured) {
      setAuthLoading(false);
      return;
    }

    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      setAuthLoading(false);
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      setAuthLoading(false);
    });

    return () => subscription.unsubscribe();
  }, [isSupabaseConfigured]);

  // 2. Fetch Tenant Profile & Invoices
  const fetchTenantData = useCallback(async (userId: string) => {
    setDataLoading(true);
    try {
      const { data: tenantData, error: tenantErr } = await supabase
        .from('tenants')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle();

      if (tenantErr) throw tenantErr;

      if (tenantData) {
        setTenant(tenantData);
        setSettingsForm({
          business_name: tenantData.business_name || '',
          support_email: tenantData.support_email || '',
          currency: tenantData.currency || 'ZAR',
          paystack_public_key: tenantData.paystack_public_key || '',
          paystack_secret_key: tenantData.paystack_secret_key || '',
          resend_api_key: tenantData.resend_api_key || '',
          payoneer_email: tenantData.payoneer_email || '',
        });

        const { data: invoiceData, error: invoiceErr } = await supabase
          .from('failed_invoices')
          .select('*')
          .eq('tenant_id', tenantData.id)
          .order('created_at', { ascending: false });

        if (invoiceErr) throw invoiceErr;
        setInvoices(invoiceData || []);
      }
    } catch (err: unknown) {
      console.error('Error fetching dashboard data:', err);
    } finally {
      setDataLoading(false);
    }
  }, []);

  useEffect(() => {
    if (session?.user?.id) {
      fetchTenantData(session.user.id);
    }
  }, [session, fetchTenantData]);

  // 3. Computed KPI Metrics & Filtered Invoices
  const metrics = useMemo(() => {
    const recovered = invoices
      .filter((inv) => inv.status === 'recovered')
      .reduce((sum, inv) => sum + Number(inv.amount || 0), 0);

    const pendingAtRisk = invoices
      .filter((inv) => inv.status === 'pending' || inv.status === 'retrying')
      .reduce((sum, inv) => sum + Number(inv.amount || 0), 0);

    const totalCount = invoices.length;
    const recoveredCount = invoices.filter((inv) => inv.status === 'recovered').length;
    const recoveryRate = totalCount > 0 ? ((recoveredCount / totalCount) * 100).toFixed(1) : '0';

    return { recovered, pendingAtRisk, totalCount, recoveredCount, recoveryRate };
  }, [invoices]);

  const filteredInvoices = useMemo(() => {
    const query = invoiceSearch.trim().toLowerCase();
    return invoices.filter((inv) => {
      const matchesStatus = invoiceFilter === 'all' || inv.status === invoiceFilter;
      const matchesQuery =
        !query ||
        inv.customer_email.toLowerCase().includes(query) ||
        (inv.customer_name || '').toLowerCase().includes(query);
      return matchesStatus && matchesQuery;
    });
  }, [invoices, invoiceFilter, invoiceSearch]);

  const webhookEndpointUrl = useMemo(() => {
    const base =
      typeof window !== 'undefined'
        ? window.location.origin
        : 'https://dunningengine.wisorainnovations.com';
    return tenant?.id
      ? `${base}/api/webhooks/paystack?tenantId=${tenant.id}`
      : `${base}/api/webhooks/paystack`;
  }, [tenant?.id]);

  const formatCurrency = useCallback(
    (val: number, cur: string = tenant?.currency || 'ZAR') => {
      const normalized = (cur || 'ZAR').trim().toUpperCase();
      const safeCode = /^[A-Z]{3}$/.test(normalized) ? normalized : 'ZAR';
      try {
        return new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency: safeCode,
        }).format(val);
      } catch {
        return `${safeCode} ${val.toFixed(2)}`;
      }
    },
    [tenant?.currency]
  );

  // 4. Auth Handlers
  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthNotice(null);

    if (!isSupabaseConfigured) {
      setAuthError('Supabase environment variables are not configured yet.');
      return;
    }

    const cleanEmail = emailInput.trim();
    if (!cleanEmail || !passwordInput) {
      setAuthError('Please enter both your email and password.');
      return;
    }

    if (authMode === 'signup' && passwordInput.length < 6) {
      setAuthError('Password must be at least 6 characters long.');
      return;
    }

    setAuthSubmitting(true);
    try {
      if (authMode === 'login') {
        const { error } = await supabase.auth.signInWithPassword({
          email: cleanEmail,
          password: passwordInput,
        });
        if (error) {
          setAuthError(error.message);
        } else if (!rememberMe && typeof window !== 'undefined') {
          sessionStorage.setItem('de_session_only', '1');
        }
      } else {
        const { data, error } = await supabase.auth.signUp({
          email: cleanEmail,
          password: passwordInput,
        });
        if (error) {
          setAuthError(error.message);
        } else if (data.session) {
          setAuthNotice('Account created and signed in!');
        } else {
          setAuthNotice('Account registered! Check your inbox to confirm your email, then sign in.');
          setAuthMode('login');
        }
      }
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleLogout = async () => {
    await supabase.auth.signOut();
    setTenant(null);
    setInvoices([]);
    setPasswordInput('');
  };

  // 5. Settings Save Handler
  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session?.user?.id) return;
    setSavingSettings(true);
    setSettingsNotification(null);

    const payload = {
      business_name: settingsForm.business_name.trim(),
      support_email: settingsForm.support_email.trim(),
      currency: (settingsForm.currency || 'ZAR').trim().toUpperCase(),
      paystack_public_key: settingsForm.paystack_public_key.trim() || null,
      paystack_secret_key: settingsForm.paystack_secret_key.trim() || null,
      resend_api_key: settingsForm.resend_api_key.trim() || null,
      payoneer_email: settingsForm.payoneer_email.trim() || null,
    };

    try {
      if (tenant) {
        const { error } = await supabase
          .from('tenants')
          .update(payload)
          .eq('id', tenant.id);

        if (error) throw error;
        setSettingsNotification({ type: 'success', text: 'Settings successfully saved.' });
      } else {
        const { data, error } = await supabase
          .from('tenants')
          .insert({
            user_id: session.user.id,
            ...payload,
          })
          .select()
          .single();

        if (error) throw error;
        setTenant(data);
        setSettingsNotification({ type: 'success', text: 'Workspace created successfully.' });
      }
      await fetchTenantData(session.user.id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error saving settings';
      setSettingsNotification({ type: 'error', text: msg });
    } finally {
      setSavingSettings(false);
    }
  };

  // 6. Paystack Subscription Checkout via Server Route (ZAR & USD, Monthly & Annual)
  const handlePaystackCheckout = async (tier: Tier, currency: 'ZAR' | 'USD') => {
    if (!session?.access_token) {
      setAuthError('Please sign in again before starting a subscription.');
      return;
    }

    const loadingId = `${tier.name}-${currency}`;
    setActionMessage(null);
    setSubscribingKey(loadingId);

    try {
      const res = await fetch('/api/billing/subscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          tier: tier.name.toLowerCase(),
          interval: billingInterval,
          currency,
          tenantId: tenant?.id ?? null,
        }),
      });

      const data = (await res.json().catch(() => null)) as {
        authorization_url?: string;
        error?: string;
      } | null;

      if (!res.ok || !data?.authorization_url) {
        throw new Error(data?.error || 'Could not start Paystack subscription checkout.');
      }

      window.location.href = data.authorization_url;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Checkout initialization failed.';
      setActionMessage(msg);
      setSubscribingKey(null);
    }
  };

  const handlePayoneerCheckout = (tier: Tier) => {
    if (!settingsForm.payoneer_email.trim()) {
      setActionMessage('Configure your Payoneer Account Email in Settings first.');
      setActiveTab('settings');
      return;
    }

    const usdPrice = billingInterval === 'annual' ? tier.annualUsd : tier.monthlyUsd;
    const periodLabel = billingInterval === 'annual' ? 'yr' : 'mo';

    setActionMessage(
      `To pay $${usdPrice.toLocaleString()} USD/${periodLabel} for ${tier.name} (${billingInterval}) via Payoneer, send your transfer to ${settingsForm.payoneer_email.trim()}.`
    );
  };

  const copyRecoveryLink = async (token: string) => {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const url = `${origin}/recover/${token}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedToken(token);
      setTimeout(() => setCopiedToken(null), 2000);
    } catch {
      setActionMessage(`Recovery URL: ${url}`);
    }
  };

  const copyWebhookUrl = async () => {
    try {
      await navigator.clipboard.writeText(webhookEndpointUrl);
      setCopiedWebhook(true);
      setTimeout(() => setCopiedWebhook(false), 2000);
    } catch {
      setActionMessage(`Webhook URL: ${webhookEndpointUrl}`);
    }
  };

  // ==========================================
  // VIEW: AUTH LOADING
  // ==========================================
  if (authLoading) {
    return (
      <div className="min-h-screen bg-neutral-950 flex items-center justify-center text-neutral-400">
        <div className="flex items-center space-x-2">
          <svg className="animate-spin h-5 w-5 text-neutral-200" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path
              className="opacity-75"
              fill="currentColor"
              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
            />
          </svg>
          <span className="text-sm font-medium">Verifying founder session...</span>
        </div>
      </div>
    );
  }

  // ==========================================
  // VIEW: AUTH SCREEN
  // ==========================================
  if (!session) {
    return (
      <div className="flex min-h-screen w-full flex-col bg-neutral-950">
        <div className="flex flex-1 items-center justify-center p-4">
          <div className="w-full max-w-sm bg-neutral-900 border border-neutral-800 rounded-2xl p-6 sm:p-8 shadow-2xl">
            <div className="flex items-center space-x-3 mb-6">
              <div className="w-10 h-10 rounded-xl bg-indigo-600 flex items-center justify-center text-white font-bold text-sm shadow-md">
                DE
              </div>
              <div>
                <h1 className="text-base font-semibold text-neutral-100">DunningEngine</h1>
                <p className="text-xs text-neutral-500">
                  {authMode === 'login' ? 'Founder Authentication' : 'Create Founder Account'}
                </p>
              </div>
            </div>

            <form onSubmit={handleAuthSubmit} className="space-y-4">
              <div>
                <label htmlFor="auth-email" className="block text-xs font-medium text-neutral-400 mb-1">
                  Email
                </label>
                <input
                  id="auth-email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  required
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder="founder@saas.com"
                  className="w-full px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-sm text-neutral-100 focus:outline-none focus:border-indigo-500 transition"
                />
              </div>

              <div>
                <div className="flex justify-between items-center mb-1">
                  <label htmlFor="auth-password" className="block text-xs font-medium text-neutral-400">
                    Password
                  </label>
                  {authMode === 'signup' && (
                    <span className="text-[10px] text-neutral-500 font-mono">Min 6 characters</span>
                  )}
                </div>
                <div className="relative">
                  <input
                    id="auth-password"
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete={authMode === 'signup' ? 'new-password' : 'current-password'}
                    minLength={authMode === 'signup' ? 6 : undefined}
                    required
                    value={passwordInput}
                    onChange={(e) => setPasswordInput(e.target.value)}
                    placeholder="••••••••"
                    className="w-full px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-sm text-neutral-100 focus:outline-none focus:border-indigo-500 transition pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-neutral-200 transition p-1 focus:outline-none flex items-center justify-center"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    title={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? (
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={1.5}
                          d="M13.875 18.825A10.05 10.05 0 0112 19c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24M1 1l22 22"
                        />
                      </svg>
                    ) : (
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={1.5}
                          d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                        />
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={1.5}
                          d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
                        />
                      </svg>
                    )}
                  </button>
                </div>
              </div>

              {/* Remember Me Checkbox */}
              <div className="flex items-center justify-between pt-1">
                <label className="flex items-center space-x-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="w-4 h-4 rounded bg-neutral-950 border-neutral-800 text-indigo-600 focus:ring-indigo-500/20 focus:ring-offset-0 cursor-pointer accent-indigo-600"
                  />
                  <span className="text-xs text-neutral-400 hover:text-neutral-300 transition">
                    Remember me
                  </span>
                </label>
              </div>

              {authError && (
                <p className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 p-2.5 rounded-lg">
                  {authError}
                </p>
              )}

              {authNotice && (
                <p className="text-xs text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 p-2.5 rounded-lg">
                  {authNotice}
                </p>
              )}

              {/* Action Buttons Stack */}
              <div className="flex flex-col gap-3 pt-2">
                <button
                  type="submit"
                  disabled={authSubmitting}
                  className="w-full bg-neutral-100 hover:bg-white disabled:opacity-50 text-neutral-950 font-semibold py-2.5 rounded-xl text-sm transition shadow"
                >
                  {authSubmitting
                    ? 'Please wait...'
                    : authMode === 'login'
                    ? 'Sign In'
                    : 'Create Founder Account'}
                </button>

                <div className="text-center pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setAuthMode(authMode === 'login' ? 'signup' : 'login');
                      setAuthError(null);
                      setAuthNotice(null);
                    }}
                    className="text-xs text-neutral-400 hover:text-neutral-200 transition"
                  >
                    {authMode === 'login'
                      ? "Don't have a workspace? Register here"
                      : 'Already registered? Sign in'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
        <SiteFooter compact />
      </div>
    );
  }

  // ==========================================
  // VIEW: MAIN FOUNDER DASHBOARD
  // ==========================================
  return (
    <div className="flex min-h-screen flex-col bg-neutral-950 text-neutral-100 antialiased">
      {/* Top Navigation */}
      <header className="border-b border-neutral-800/80 bg-neutral-950/70 backdrop-blur sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center space-x-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-indigo-600 flex items-center justify-center font-bold text-white text-sm shadow-md shadow-indigo-600/30 shrink-0">
              DE
            </div>
            <div className="truncate">
              <div className="font-semibold text-sm tracking-tight text-neutral-100 truncate">
                {tenant?.business_name || 'DunningEngine'}
              </div>
              <span className="text-[11px] text-neutral-500 font-mono">
                {tenant?.id ? `ID: ${tenant.id.slice(0, 8)}...` : 'Setup Pending'}
              </span>
            </div>
          </div>

          <div className="flex items-center space-x-3 sm:space-x-4 shrink-0">
            <div className="flex bg-neutral-900 border border-neutral-800 rounded-lg p-0.5">
              <button
                type="button"
                onClick={() => setActiveTab('overview')}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition ${
                  activeTab === 'overview'
                    ? 'bg-neutral-800 text-neutral-100 shadow'
                    : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                Overview
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('pricing')}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition ${
                  activeTab === 'pricing'
                    ? 'bg-neutral-800 text-neutral-100 shadow'
                    : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                Pricing Tiers
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('settings')}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition ${
                  activeTab === 'settings'
                    ? 'bg-neutral-800 text-neutral-100 shadow'
                    : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                Settings
              </button>
            </div>

            <button
              type="button"
              onClick={handleLogout}
              className="text-xs text-neutral-400 hover:text-red-400 transition px-2 py-1"
            >
              Log out
            </button>
          </div>
        </div>
      </header>

      <main className="w-full flex-1 max-w-7xl mx-auto px-4 sm:px-6 py-8 space-y-6">
        {checkoutSuccessBanner && (
          <div className="flex items-center justify-between gap-4 p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-200">
            <span>
              Payment received! Your DunningEngine subscription is now active.
            </span>
            <button
              type="button"
              onClick={() => setCheckoutSuccessBanner(false)}
              className="text-emerald-300 hover:text-white font-medium"
            >
              Dismiss
            </button>
          </div>
        )}

        {actionMessage && (
          <div className="flex items-center justify-between gap-4 p-3.5 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-xs text-indigo-200">
            <span>{actionMessage}</span>
            <button
              type="button"
              onClick={() => setActionMessage(null)}
              className="text-indigo-300 hover:text-white font-medium"
            >
              Dismiss
            </button>
          </div>
        )}

        {activeTab === 'overview' ? (
          <div className="space-y-8">
            {!dataLoading && !tenant && (
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 p-4 rounded-2xl bg-amber-500/10 border border-amber-500/25">
                <div>
                  <h2 className="text-xs font-semibold text-amber-200">
                    Complete Your Workspace Setup
                  </h2>
                  <p className="text-xs text-amber-300/80 mt-0.5">
                    Add your business name, support email, and Paystack/Resend API keys to start logging failed invoices.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('settings')}
                  className="px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-neutral-950 font-semibold text-xs transition shrink-0"
                >
                  Open Settings
                </button>
              </div>
            )}

            {/* KPI Metric Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="bg-neutral-900/60 border border-neutral-800 rounded-2xl p-5">
                <span className="text-xs font-medium text-neutral-400 uppercase tracking-wider">
                  Total Recovered Revenue
                </span>
                <div className="text-2xl sm:text-3xl font-bold text-emerald-400 mt-2">
                  {formatCurrency(metrics.recovered)}
                </div>
                <p className="text-xs text-neutral-500 mt-1">
                  Settled through automated dunning sequences
                </p>
              </div>

              <div className="bg-neutral-900/60 border border-neutral-800 rounded-2xl p-5">
                <span className="text-xs font-medium text-neutral-400 uppercase tracking-wider">
                  Active Dunning Balance
                </span>
                <div className="text-2xl sm:text-3xl font-bold text-amber-400 mt-2">
                  {formatCurrency(metrics.pendingAtRisk)}
                </div>
                <p className="text-xs text-neutral-500 mt-1">
                  Currently retrying or awaiting customer update
                </p>
              </div>

              <div className="bg-neutral-900/60 border border-neutral-800 rounded-2xl p-5">
                <span className="text-xs font-medium text-neutral-400 uppercase tracking-wider">
                  Recovery Success Rate
                </span>
                <div className="text-2xl sm:text-3xl font-bold text-neutral-100 mt-2">
                  {metrics.recoveryRate}%
                </div>
                <p className="text-xs text-neutral-500 mt-1">
                  {metrics.recoveredCount} of {metrics.totalCount} failed invoices recovered
                </p>
              </div>
            </div>

            {/* Invoices Ledger */}
            <div className="bg-neutral-900/40 border border-neutral-800 rounded-2xl overflow-hidden">
              <div className="p-5 border-b border-neutral-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h2 className="text-base font-semibold text-neutral-100">Failed Invoices Ledger</h2>
                  <p className="text-xs text-neutral-500">Live payment recovery stream</p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={invoiceSearch}
                    onChange={(e) => setInvoiceSearch(e.target.value)}
                    placeholder="Search email or name..."
                    className="px-3 py-1.5 bg-neutral-950 border border-neutral-800 rounded-lg text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:border-indigo-500"
                  />

                  <select
                    value={invoiceFilter}
                    onChange={(e) => setInvoiceFilter(e.target.value as InvoiceFilter)}
                    aria-label="Filter invoices by status"
                    className="px-2.5 py-1.5 bg-neutral-950 border border-neutral-800 rounded-lg text-xs text-neutral-300 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="all">All Statuses</option>
                    <option value="pending">Pending</option>
                    <option value="retrying">Retrying</option>
                    <option value="recovered">Recovered</option>
                    <option value="failed">Failed</option>
                  </select>

                  {session?.user && (
                    <button
                      type="button"
                      onClick={() => fetchTenantData(session.user.id)}
                      disabled={dataLoading}
                      className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs text-neutral-200 transition disabled:opacity-50"
                    >
                      <span>{dataLoading ? 'Syncing...' : 'Refresh'}</span>
                    </button>
                  )}
                </div>
              </div>

              {filteredInvoices.length === 0 ? (
                <div className="p-12 text-center text-neutral-500 text-sm">
                  {invoices.length === 0
                    ? 'No failed payments logged yet. Webhook events received from Paystack will appear here.'
                    : 'No invoices match your current search or status filter.'}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-neutral-950/50 text-neutral-400 uppercase tracking-wider text-[11px] border-b border-neutral-800">
                      <tr>
                        <th className="py-3.5 px-4 font-medium">Customer</th>
                        <th className="py-3.5 px-4 font-medium">Amount</th>
                        <th className="py-3.5 px-4 font-medium">Attempts</th>
                        <th className="py-3.5 px-4 font-medium">Status</th>
                        <th className="py-3.5 px-4 font-medium">Last Attempt</th>
                        <th className="py-3.5 px-4 font-medium text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-800/60 text-neutral-300">
                      {filteredInvoices.map((inv) => (
                        <tr key={inv.id} className="hover:bg-neutral-900/50 transition">
                          <td className="py-3.5 px-4">
                            <div className="font-medium text-neutral-200">
                              {inv.customer_name || 'Customer'}
                            </div>
                            <div className="text-[11px] text-neutral-500 font-mono">
                              {inv.customer_email}
                            </div>
                          </td>
                          <td className="py-3.5 px-4 font-semibold text-neutral-100">
                            {formatCurrency(Number(inv.amount), inv.currency)}
                          </td>
                          <td className="py-3.5 px-4">
                            <span className="font-mono text-neutral-400">
                              {inv.attempt_count} / 4
                            </span>
                          </td>
                          <td className="py-3.5 px-4">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium border ${
                                inv.status === 'recovered'
                                  ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                                  : inv.status === 'retrying'
                                  ? 'bg-blue-500/10 text-blue-400 border-blue-500/20'
                                  : inv.status === 'pending'
                                  ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                                  : 'bg-red-500/10 text-red-400 border-red-500/20'
                              }`}
                            >
                              {inv.status}
                            </span>
                          </td>
                          <td className="py-3.5 px-4 text-neutral-400">
                            {new Date(inv.last_attempt_at).toLocaleDateString(undefined, {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </td>
                          <td className="py-3.5 px-4 text-right">
                            <button
                              type="button"
                              onClick={() => copyRecoveryLink(inv.recovery_token)}
                              className="px-2.5 py-1 rounded-md bg-neutral-800 hover:bg-neutral-700 text-neutral-300 text-[11px] font-medium transition"
                            >
                              {copiedToken === inv.recovery_token ? 'Copied!' : 'Copy Link'}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        ) : activeTab === 'pricing' ? (
          /* ==========================================
             PRICING TIERS TAB
             ========================================== */
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold text-neutral-100">Subscription Tiers</h2>
                <p className="text-xs text-neutral-400">
                  Choose a plan in ZAR or USD—save ~17% (2 months free) with annual billing.
                </p>
              </div>

              {/* Monthly / Annual Billing Toggle */}
              <div className="inline-flex items-center bg-neutral-900 border border-neutral-800 rounded-xl p-1 self-start">
                <button
                  type="button"
                  onClick={() => setBillingInterval('monthly')}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition ${
                    billingInterval === 'monthly'
                      ? 'bg-neutral-800 text-neutral-100 shadow'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  Monthly
                </button>
                <button
                  type="button"
                  onClick={() => setBillingInterval('annual')}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition flex items-center gap-1.5 ${
                    billingInterval === 'annual'
                      ? 'bg-indigo-600 text-white shadow'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  <span>Annual</span>
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded-md font-semibold ${
                      billingInterval === 'annual'
                        ? 'bg-indigo-500/50 text-white'
                        : 'bg-emerald-500/15 text-emerald-400'
                    }`}
                  >
                    Save 17%
                  </span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              {TIERS.map((tier) => {
                const zarAmount =
                  billingInterval === 'annual' ? tier.annualZar : tier.monthlyZar;
                const usdAmount =
                  billingInterval === 'annual' ? tier.annualUsd : tier.monthlyUsd;
                const intervalLabel = billingInterval === 'annual' ? 'year' : 'month';

                return (
                  <div
                    key={tier.name}
                    className={`bg-neutral-900/60 border rounded-2xl p-6 flex flex-col justify-between ${
                      tier.badge
                        ? 'border-indigo-500/50 shadow-lg shadow-indigo-950/20'
                        : 'border-neutral-800'
                    }`}
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-base font-semibold text-neutral-100">{tier.name}</h3>
                        {tier.badge && (
                          <span className="text-[10px] font-semibold uppercase tracking-wider px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                            {tier.badge}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-neutral-400 mt-1.5 leading-relaxed">
                        {tier.description}
                      </p>

                      <div className="mt-4 pt-4 border-t border-neutral-800/80">
                        <div className="text-2xl font-bold text-neutral-100">
                          R{zarAmount.toLocaleString()}{' '}
                          <span className="text-xs text-neutral-500 font-normal">
                            / {intervalLabel}
                          </span>
                        </div>
                        <div className="text-xs text-indigo-400 font-medium mt-1">
                          or ${usdAmount.toLocaleString()} USD / {intervalLabel}
                        </div>
                      </div>

                      <ul className="mt-4 space-y-2">
                        {tier.highlights.map((item) => (
                          <li
                            key={item}
                            className="flex items-center gap-2 text-xs text-neutral-300"
                          >
                            <span className="text-emerald-400 font-bold">✓</span>
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <div className="mt-6 space-y-2">
                      <button
                        type="button"
                        disabled={subscribingKey === `${tier.name}-ZAR`}
                        onClick={() => handlePaystackCheckout(tier, 'ZAR')}
                        className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 text-white rounded-xl text-xs font-semibold transition shadow"
                      >
                        {subscribingKey === `${tier.name}-ZAR`
                          ? 'Redirecting to Paystack...'
                          : `Subscribe R${zarAmount.toLocaleString()} (ZAR)`}
                      </button>

                      <button
                        type="button"
                        disabled={subscribingKey === `${tier.name}-USD`}
                        onClick={() => handlePaystackCheckout(tier, 'USD')}
                        className="w-full py-2.5 bg-neutral-800 hover:bg-neutral-700 disabled:opacity-60 text-neutral-100 border border-neutral-700 rounded-xl text-xs font-semibold transition"
                      >
                        {subscribingKey === `${tier.name}-USD`
                          ? 'Redirecting to Paystack...'
                          : `Subscribe $${usdAmount.toLocaleString()} (USD)`}
                      </button>

                      {settingsForm.payoneer_email.trim() && (
                        <button
                          type="button"
                          onClick={() => handlePayoneerCheckout(tier)}
                          className="w-full py-2 text-neutral-400 hover:text-neutral-200 text-[11px] font-medium transition"
                        >
                          Pay ${usdAmount.toLocaleString()} via Payoneer
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          /* ==========================================
             SETTINGS TAB: TENANT & API KEYS
             ========================================== */
          <div className="max-w-2xl bg-neutral-900/60 border border-neutral-800 rounded-2xl p-6 sm:p-8">
            <div className="mb-6">
              <h2 className="text-base font-semibold text-neutral-100">
                Workspace &amp; Gateway Settings
              </h2>
              <p className="text-xs text-neutral-400">
                Configure your local Paystack gateway, Resend emails, and Payoneer global account details.
              </p>
            </div>

            <form onSubmit={handleSaveSettings} className="space-y-5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-neutral-400 mb-1">
                    Business Name
                  </label>
                  <input
                    type="text"
                    required
                    value={settingsForm.business_name}
                    onChange={(e) =>
                      setSettingsForm({ ...settingsForm, business_name: e.target.value })
                    }
                    placeholder="Acme SaaS"
                    className="w-full px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-sm text-neutral-100 focus:outline-none focus:border-indigo-500 transition"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-neutral-400 mb-1">
                    Support Email
                  </label>
                  <input
                    type="email"
                    required
                    value={settingsForm.support_email}
                    onChange={(e) =>
                      setSettingsForm({ ...settingsForm, support_email: e.target.value })
                    }
                    placeholder="support@acme.com"
                    className="w-full px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-sm text-neutral-100 focus:outline-none focus:border-indigo-500 transition"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-400 mb-1">
                  Default Currency (ISO 4217)
                </label>
                <input
                  type="text"
                  maxLength={3}
                  required
                  value={settingsForm.currency}
                  onChange={(e) =>
                    setSettingsForm({ ...settingsForm, currency: e.target.value.toUpperCase() })
                  }
                  placeholder="ZAR"
                  className="w-32 px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-sm text-neutral-100 font-mono uppercase focus:outline-none focus:border-indigo-500 transition"
                />
              </div>

              <div className="pt-4 border-t border-neutral-800 space-y-4">
                <h3 className="text-xs font-semibold text-neutral-300 uppercase tracking-wider">
                  Local Gateway (Paystack)
                </h3>

                <div>
                  <label className="block text-xs font-medium text-neutral-400 mb-1">
                    Paystack Webhook URL (Paste into Paystack Dashboard)
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      readOnly
                      value={webhookEndpointUrl}
                      className="w-full px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-xs text-neutral-300 font-mono focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={copyWebhookUrl}
                      className="px-3.5 py-2.5 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-xs font-medium text-neutral-200 transition shrink-0"
                    >
                      {copiedWebhook ? 'Copied!' : 'Copy'}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-neutral-400 mb-1">
                    Paystack Public Key
                  </label>
                  <input
                    type="text"
                    value={settingsForm.paystack_public_key}
                    onChange={(e) =>
                      setSettingsForm({ ...settingsForm, paystack_public_key: e.target.value })
                    }
                    placeholder="pk_live_... or pk_test_..."
                    className="w-full px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-sm text-neutral-100 font-mono focus:outline-none focus:border-indigo-500 transition"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-neutral-400 mb-1">
                    Paystack Secret Key
                  </label>
                  <input
                    type="password"
                    autoComplete="off"
                    value={settingsForm.paystack_secret_key}
                    onChange={(e) =>
                      setSettingsForm({ ...settingsForm, paystack_secret_key: e.target.value })
                    }
                    placeholder="sk_live_... or sk_test_..."
                    className="w-full px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-sm text-neutral-100 font-mono focus:outline-none focus:border-indigo-500 transition"
                  />
                </div>
              </div>

              <div className="pt-4 border-t border-neutral-800 space-y-4">
                <h3 className="text-xs font-semibold text-neutral-300 uppercase tracking-wider">
                  Global Payouts (Payoneer)
                </h3>
                <div>
                  <label className="block text-xs font-medium text-neutral-400 mb-1">
                    Payoneer Account Email / ID (For International Clients)
                  </label>
                  <input
                    type="email"
                    value={settingsForm.payoneer_email}
                    onChange={(e) =>
                      setSettingsForm({ ...settingsForm, payoneer_email: e.target.value })
                    }
                    placeholder="billing@yourglobaldomain.com"
                    className="w-full px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-sm text-neutral-100 font-mono focus:outline-none focus:border-indigo-500 transition"
                  />
                </div>
              </div>

              <div className="pt-4 border-t border-neutral-800 space-y-4">
                <h3 className="text-xs font-semibold text-neutral-300 uppercase tracking-wider">
                  Email Sequences (Resend)
                </h3>
                <div>
                  <label className="block text-xs font-medium text-neutral-400 mb-1">
                    Resend API Key
                  </label>
                  <input
                    type="password"
                    autoComplete="off"
                    value={settingsForm.resend_api_key}
                    onChange={(e) =>
                      setSettingsForm({ ...settingsForm, resend_api_key: e.target.value })
                    }
                    placeholder="re_..."
                    className="w-full px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-sm text-neutral-100 font-mono focus:outline-none focus:border-indigo-500 transition"
                  />
                </div>
              </div>

              {settingsNotification && (
                <div
                  className={`p-3 rounded-xl text-xs border ${
                    settingsNotification.type === 'success'
                      ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
                      : 'bg-red-500/10 border-red-500/20 text-red-300'
                  }`}
                >
                  {settingsNotification.text}
                </div>
              )}

              <button
                type="submit"
                disabled={savingSettings}
                className="px-5 py-2.5 bg-neutral-100 hover:bg-white text-neutral-950 font-semibold rounded-xl text-xs transition disabled:opacity-50 shadow"
              >
                {savingSettings ? 'Saving...' : 'Save Configuration'}
              </button>
            </form>
          </div>
        )}
      </main>

      <SiteFooter />
    </div>
  );
}