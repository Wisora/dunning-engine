'use client';

import React, { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import type { Session } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/client';
import { SiteFooter } from '@/components/SiteFooter';
import GatewaySettingsPanel, {
  type GatewayConnectionFormState,
} from '@/app/api/settings/GatewaySettingsPanel';

interface WorkspaceTenant {
  id: string;
  name: string;
  default_currency: string;
  payout_email?: string | null;
}

interface DunningCaseRow {
  id: string;
  tenant_id: string;
  provider: string;
  mode: string;
  external_invoice_id: string | null;
  external_customer_id: string | null;
  customer_email: string | null;
  customer_name: string | null;
  amount_minor: number;
  recovered_amount_minor: number | null;
  currency: string;
  status: string;
  failure_code: string | null;
  failure_reason: string | null;
  attempt_count: number;
  next_retry_at: string | null;
  created_at: string;
  updated_at: string;
  recovery_token?: string | null;
}

type BillingInterval = 'monthly' | 'annual';
type InvoiceFilter = 'all' | 'pending' | 'retrying' | 'recovered' | 'failed';
type DashboardTab = 'overview' | 'pricing' | 'settings';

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

const CURRENCIES = ['ZAR', 'USD', 'EUR', 'GBP', 'NGN', 'KES'];
const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW']);

function normalizeCurrencyCode(code: string | null | undefined, fallback = 'ZAR'): string {
  const normalized = (code || fallback).trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : fallback;
}

function minorToMajor(amountMinor: number, currency: string): number {
  const code = normalizeCurrencyCode(currency);
  const divisor = ZERO_DECIMAL_CURRENCIES.has(code) ? 1 : 100;
  return Number(amountMinor || 0) / divisor;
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
  const supabase = useMemo(() => createClient(), []);
  const isSupabaseConfigured = Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  );

  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyingIdsRef = useRef<Set<string>>(new Set());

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
  const [tenant, setTenant] = useState<WorkspaceTenant | null>(null);
  const [gatewayConnections, setGatewayConnections] = useState<
    Record<string, GatewayConnectionFormState>
  >({});
  const [cases, setCases] = useState<DunningCaseRow[]>([]);
  const [dataLoading, setDataLoading] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<DashboardTab>('overview');
  const [billingInterval, setBillingInterval] = useState<BillingInterval>('monthly');
  const [invoiceSearch, setInvoiceSearch] = useState<string>('');
  const [invoiceFilter, setInvoiceFilter] = useState<InvoiceFilter>('all');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyingId, setCopyingId] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [checkoutSuccessBanner, setCheckoutSuccessBanner] = useState<boolean>(false);
  const [subscribingKey, setSubscribingKey] = useState<string | null>(null);

  // --- Workspace Profile Form State ---
  const [workspaceForm, setWorkspaceForm] = useState({
    businessName: '',
    defaultCurrency: 'ZAR',
    payoutEmail: '',
  });
  const [savingWorkspace, setSavingWorkspace] = useState<boolean>(false);
  const [workspaceNotification, setWorkspaceNotification] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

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

  // 1. Session Handshake
  useEffect(() => {
    if (!isSupabaseConfigured) {
      setAuthLoading(false);
      return;
    }

    let active = true;

    supabase.auth.getSession().then(({ data: { session: initialSession } }) => {
      if (!active) return;
      setSession(initialSession);
      setAuthLoading(false);
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (!active) return;
      setSession(nextSession);
      setAuthLoading(false);
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [isSupabaseConfigured, supabase]);

  // 2. Fetch Workspace Settings & Dunning Cases
  const fetchWorkspaceData = useCallback(
    async (userId: string, accessToken?: string | null) => {
      const requestId = ++fetchSeqRef.current;
      setDataLoading(true);

      try {
        let resolvedTenant: WorkspaceTenant | null = null;
        const {
          data: { session: liveSession },
        } = await supabase.auth.getSession();
        const resolvedToken = accessToken ?? liveSession?.access_token ?? null;

        const settingsRes = await fetch('/api/settings', {
          method: 'GET',
          cache: 'no-store',
          credentials: 'include',
          headers: resolvedToken
            ? { Authorization: `Bearer ${resolvedToken}` }
            : undefined,
        });

        if (!mountedRef.current || requestId !== fetchSeqRef.current) return;

        if (settingsRes.ok) {
          const settingsJson = (await settingsRes.json()) as {
            tenant?: WorkspaceTenant;
            connections?: Record<string, GatewayConnectionFormState>;
          };
          if (settingsJson.tenant) {
            resolvedTenant = settingsJson.tenant;
            setTenant(settingsJson.tenant);
            setGatewayConnections(settingsJson.connections ?? {});
            setWorkspaceForm({
              businessName: settingsJson.tenant.name || '',
              defaultCurrency: normalizeCurrencyCode(settingsJson.tenant.default_currency),
              payoutEmail: settingsJson.tenant.payout_email || '',
            });
          }
        }

        if (!resolvedTenant) {
          const { data: membership } = await supabase
            .from('tenant_members')
            .select('tenant_id')
            .eq('user_id', userId)
            .limit(1)
            .maybeSingle();

          if (!mountedRef.current || requestId !== fetchSeqRef.current) return;

          const tenantLookupId = membership?.tenant_id ?? null;

          const { data: tenantRow } = tenantLookupId
            ? await supabase
                .from('tenants')
                .select('*')
                .eq('id', tenantLookupId)
                .maybeSingle()
            : await supabase
                .from('tenants')
                .select('*')
                .eq('user_id', userId)
                .maybeSingle();

          if (!mountedRef.current || requestId !== fetchSeqRef.current) return;

          if (tenantRow) {
            resolvedTenant = {
              id: tenantRow.id,
              name: tenantRow.name || tenantRow.business_name || 'Workspace',
              default_currency: normalizeCurrencyCode(
                tenantRow.default_currency || tenantRow.currency
              ),
              payout_email: tenantRow.payout_email ?? tenantRow.payoneer_email ?? null,
            };
            setTenant(resolvedTenant);
            setWorkspaceForm({
              businessName: resolvedTenant.name,
              defaultCurrency: resolvedTenant.default_currency,
              payoutEmail: resolvedTenant.payout_email || '',
            });
          }
        }

        if (resolvedTenant?.id) {
          const [{ data: caseRows, error: casesErr }, { data: invoiceRows }] =
            await Promise.all([
              supabase
                .from('dunning_cases')
                .select('*')
                .eq('tenant_id', resolvedTenant.id)
                .order('created_at', { ascending: false }),
              supabase
                .from('failed_invoices')
                .select('id, paystack_invoice_code, customer_email, recovery_token, token_expires_at')
                .eq('tenant_id', resolvedTenant.id)
                .order('created_at', { ascending: false }),
            ]);

          if (!mountedRef.current || requestId !== fetchSeqRef.current) return;

          const tokenByInvoiceCode = new Map<string, string>();
          const tokenByEmail = new Map<string, string>();

          for (const inv of invoiceRows ?? []) {
            if (!inv.recovery_token) continue;
            if (inv.paystack_invoice_code && !tokenByInvoiceCode.has(inv.paystack_invoice_code)) {
              tokenByInvoiceCode.set(inv.paystack_invoice_code, inv.recovery_token);
            }
            const normalizedEmail = (inv.customer_email || '').trim().toLowerCase();
            if (normalizedEmail && !tokenByEmail.has(normalizedEmail)) {
              tokenByEmail.set(normalizedEmail, inv.recovery_token);
            }
          }

          if (!casesErr && caseRows) {
            const enrichedCases: DunningCaseRow[] = (caseRows as DunningCaseRow[]).map((c) => {
              const matchedToken =
                c.recovery_token ||
                (c.external_invoice_id ? tokenByInvoiceCode.get(c.external_invoice_id) : null) ||
                (c.customer_email
                  ? tokenByEmail.get(c.customer_email.trim().toLowerCase())
                  : null) ||
                null;
              return {
                ...c,
                recovery_token: matchedToken,
              };
            });
            setCases(enrichedCases);
          } else {
            const { data: legacyInvoices, error: legacyErr } = await supabase
              .from('failed_invoices')
              .select('*')
              .eq('tenant_id', resolvedTenant.id)
              .order('created_at', { ascending: false });

            if (legacyErr) throw legacyErr;
            if (!mountedRef.current || requestId !== fetchSeqRef.current) return;

            const mappedCases: DunningCaseRow[] = (legacyInvoices || []).map((inv) => {
              const majorAmount = Number(inv.amount || 0);
              const code = normalizeCurrencyCode(inv.currency, resolvedTenant!.default_currency);
              const minorUnits = ZERO_DECIMAL_CURRENCIES.has(code)
                ? Math.round(majorAmount)
                : Math.round(majorAmount * 100);

              return {
                id: inv.id,
                tenant_id: inv.tenant_id,
                provider: 'paystack',
                mode: 'test',
                external_invoice_id:
                  inv.paystack_invoice_code ?? inv.paystack_transaction_reference ?? inv.id,
                external_customer_id: inv.paystack_customer_code ?? null,
                customer_email: inv.customer_email,
                customer_name: inv.customer_name,
                amount_minor: minorUnits,
                recovered_amount_minor: inv.status === 'recovered' ? minorUnits : 0,
                currency: code,
                status: inv.status,
                failure_code: 'payment_failed',
                failure_reason: null,
                attempt_count: inv.attempt_count,
                next_retry_at: null,
                created_at: inv.created_at,
                updated_at: inv.updated_at,
                recovery_token: inv.recovery_token,
              };
            });
            setCases(mappedCases);
          }
        }
      } catch (err: unknown) {
        if (mountedRef.current && requestId === fetchSeqRef.current) {
          console.error('Error fetching dashboard data:', err);
        }
      } finally {
        if (mountedRef.current && requestId === fetchSeqRef.current) {
          setDataLoading(false);
        }
      }
    },
    [supabase]
  );

  useEffect(() => {
    if (session?.user?.id) {
      void fetchWorkspaceData(session.user.id, session.access_token);
    } else {
      setTenant(null);
      setGatewayConnections({});
      setCases([]);
    }
  }, [session, fetchWorkspaceData]);

  // 3. Computed KPI Metrics & Filtered Cases
  const metrics = useMemo(() => {
    const recoveredByCurrency: Record<string, number> = {};
    const atRiskByCurrency: Record<string, number> = {};

    for (const c of cases) {
      const code = normalizeCurrencyCode(c.currency, tenant?.default_currency || 'ZAR');
      if (c.status === 'recovered') {
        const minor =
          c.recovered_amount_minor && c.recovered_amount_minor > 0
            ? c.recovered_amount_minor
            : c.amount_minor;
        recoveredByCurrency[code] = (recoveredByCurrency[code] ?? 0) + minorToMajor(minor, code);
      } else if (c.status === 'pending' || c.status === 'retrying') {
        atRiskByCurrency[code] =
          (atRiskByCurrency[code] ?? 0) + minorToMajor(c.amount_minor, code);
      }
    }

    const totalCount = cases.length;
    const recoveredCount = cases.filter((c) => c.status === 'recovered').length;
    const recoveryRate =
      totalCount > 0 ? ((recoveredCount / totalCount) * 100).toFixed(1) : '0';

    return {
      recoveredByCurrency,
      atRiskByCurrency,
      totalCount,
      recoveredCount,
      recoveryRate,
    };
  }, [cases, tenant?.default_currency]);

  const filteredCases = useMemo(() => {
    const query = invoiceSearch.trim().toLowerCase();
    return cases.filter((c) => {
      const matchesStatus = invoiceFilter === 'all' || c.status === invoiceFilter;
      const matchesQuery =
        !query ||
        (c.customer_email || '').toLowerCase().includes(query) ||
        (c.customer_name || '').toLowerCase().includes(query) ||
        (c.external_invoice_id || '').toLowerCase().includes(query) ||
        (c.provider || '').toLowerCase().includes(query);
      return matchesStatus && matchesQuery;
    });
  }, [cases, invoiceFilter, invoiceSearch]);

  const formatCurrency = useCallback(
    (val: number, cur: string = tenant?.default_currency || 'ZAR') => {
      const safeCode = normalizeCurrencyCode(cur, tenant?.default_currency || 'ZAR');
      try {
        return new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency: safeCode,
        }).format(val);
      } catch {
        return `${safeCode} ${val.toFixed(2)}`;
      }
    },
    [tenant?.default_currency]
  );

  const renderCurrencyTotals = useCallback(
    (totalsByCurrency: Record<string, number>) => {
      const entries = Object.entries(totalsByCurrency);
      if (entries.length === 0) {
        return <span>{formatCurrency(0)}</span>;
      }
      if (entries.length === 1) {
        const [code, amount] = entries[0];
        return <span>{formatCurrency(amount, code)}</span>;
      }
      return (
        <div className="space-y-1">
          {entries.map(([code, amount]) => (
            <div key={code} className="text-xl sm:text-2xl font-bold leading-snug">
              {formatCurrency(amount, code)}
            </div>
          ))}
        </div>
      );
    },
    [formatCurrency]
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
      if (mountedRef.current) {
        setAuthSubmitting(false);
      }
    }
  };

  const handleLogout = async () => {
    await supabase.auth.signOut();
    if (!mountedRef.current) return;
    setTenant(null);
    setGatewayConnections({});
    setCases([]);
    setPasswordInput('');
  };

  // 5. Workspace Profile Save Handler (via /api/settings)
  const handleSaveWorkspaceProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session?.user?.id) return;
    setSavingWorkspace(true);
    setWorkspaceNotification(null);

    try {
      const {
        data: { session: latestSession },
      } = await supabase.auth.getSession();
      const token = latestSession?.access_token ?? session.access_token ?? null;

      const res = await fetch('/api/settings', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          businessName: workspaceForm.businessName.trim(),
          defaultCurrency: normalizeCurrencyCode(workspaceForm.defaultCurrency),
          payoneerEmail: workspaceForm.payoutEmail.trim(),
        }),
      });

      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        throw new Error(data?.error || 'Error saving workspace profile.');
      }

      if (!mountedRef.current) return;
      setWorkspaceNotification({
        type: 'success',
        text: 'Workspace profile saved.',
      });
      await fetchWorkspaceData(session.user.id, token);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : 'Error saving workspace profile.';
      setWorkspaceNotification({ type: 'error', text: msg });
    } finally {
      if (mountedRef.current) {
        setSavingWorkspace(false);
      }
    }
  };

  // 6. Paystack Subscription Checkout via Server Route
  const handlePaystackCheckout = async (tier: Tier, currency: 'ZAR' | 'USD') => {
    const {
      data: { session: latestSession },
    } = await supabase.auth.getSession();
    const token = latestSession?.access_token ?? session?.access_token;

    if (!token) {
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
          Authorization: `Bearer ${token}`,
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
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : 'Checkout initialization failed.';
      setActionMessage(msg);
      setSubscribingKey(null);
    }
  };

  const handlePayoneerCheckout = (tier: Tier) => {
    if (!workspaceForm.payoutEmail.trim()) {
      setActionMessage('Configure your Payout / Payoneer Email in Settings first.');
      setActiveTab('settings');
      return;
    }

    const usdPrice = billingInterval === 'annual' ? tier.annualUsd : tier.monthlyUsd;
    const periodLabel = billingInterval === 'annual' ? 'yr' : 'mo';

    setActionMessage(
      `To pay $${usdPrice.toLocaleString()} USD/${periodLabel} for ${tier.name} (${billingInterval}) via Payoneer, send your transfer to ${workspaceForm.payoutEmail.trim()}.`
    );
  };

  const copyRecoveryLink = useCallback(async (dunningCase: DunningCaseRow) => {
    if (copyingIdsRef.current.has(dunningCase.id)) return;
    copyingIdsRef.current.add(dunningCase.id);
    setCopyingId(dunningCase.id);
    setActionMessage(null);

    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      let token = dunningCase.recovery_token?.trim() || '';

      if (!token) {
        const res = await fetch('/api/recovery-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            caseId: dunningCase.id,
            tenantId: dunningCase.tenant_id,
          }),
        });

        const data = (await res.json().catch(() => null)) as {
          recoveryToken?: string;
          recoveryUrl?: string;
          error?: string;
        } | null;

        if (!res.ok || !data?.recoveryToken) {
          throw new Error(data?.error || 'Could not generate a recovery token for this case.');
        }

        token = data.recoveryToken;
        if (mountedRef.current) {
          setCases((prev) =>
            prev.map((row) =>
              row.id === dunningCase.id ? { ...row, recovery_token: token } : row
            )
          );
        }
      }

      const url = `${origin}/recover/${token}`;
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard is unavailable in this browser.');
      }
      await navigator.clipboard.writeText(url);

      if (mountedRef.current) {
        setCopiedId(dunningCase.id);
        if (copyTimerRef.current) {
          clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = setTimeout(() => {
          if (mountedRef.current) {
            setCopiedId((current) => (current === dunningCase.id ? null : current));
          }
        }, 2000);
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        const msg = err instanceof Error ? err.message : 'Could not copy recovery link.';
        setActionMessage(msg);
      }
    } finally {
      copyingIdsRef.current.delete(dunningCase.id);
      if (mountedRef.current) {
        setCopyingId((current) => (current === dunningCase.id ? null : current));
      }
    }
  }, []);

  // ==========================================
  // VIEW: AUTH LOADING
  // ==========================================
  if (authLoading) {
    return (
      <div className="min-h-screen bg-neutral-950 flex items-center justify-center text-neutral-400">
        <div className="flex items-center space-x-2">
          <svg className="animate-spin h-5 w-5 text-neutral-200" fill="none" viewBox="0 0 24 24">
            <circle
              className="opacity-25"
              cx="12"
              cy="12"
              r="10"
              stroke="currentColor"
              strokeWidth="4"
            />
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
      <header className="border-b border-neutral-800/80 bg-neutral-950/70 backdrop-blur sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center space-x-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-indigo-600 flex items-center justify-center font-bold text-white text-sm shadow-md shadow-indigo-600/30 shrink-0">
              DE
            </div>
            <div className="truncate">
              <div className="font-semibold text-sm tracking-tight text-neutral-100 truncate">
                {tenant?.name || 'DunningEngine'}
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
              onClick={() => void handleLogout()}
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
            <span>Payment received! Your DunningEngine subscription is now active.</span>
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
                    Configure Paystack, Stripe, or Payoneer gateway credentials in Settings to start
                    logging failed payments.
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

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="bg-neutral-900/60 border border-neutral-800 rounded-2xl p-5">
                <span className="text-xs font-medium text-neutral-400 uppercase tracking-wider">
                  Total Recovered Revenue
                </span>
                <div className="text-2xl sm:text-3xl font-bold text-emerald-400 mt-2">
                  {renderCurrencyTotals(metrics.recoveredByCurrency)}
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
                  {renderCurrencyTotals(metrics.atRiskByCurrency)}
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
                  {metrics.recoveredCount} of {metrics.totalCount} failed payments recovered
                </p>
              </div>
            </div>

            <div className="bg-neutral-900/40 border border-neutral-800 rounded-2xl overflow-hidden">
              <div className="p-5 border-b border-neutral-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h2 className="text-base font-semibold text-neutral-100">Dunning Cases Ledger</h2>
                  <p className="text-xs text-neutral-500">
                    Multi-gateway payment recovery stream (Paystack, Stripe, Payoneer)
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={invoiceSearch}
                    onChange={(e) => setInvoiceSearch(e.target.value)}
                    placeholder="Search email, invoice, gateway..."
                    className="px-3 py-1.5 bg-neutral-950 border border-neutral-800 rounded-lg text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:border-indigo-500"
                  />

                  <select
                    value={invoiceFilter}
                    onChange={(e) => setInvoiceFilter(e.target.value as InvoiceFilter)}
                    aria-label="Filter cases by status"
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
                      onClick={() =>
                        void fetchWorkspaceData(session.user.id, session.access_token)
                      }
                      disabled={dataLoading}
                      className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs text-neutral-200 transition disabled:opacity-50"
                    >
                      <span>{dataLoading ? 'Syncing...' : 'Refresh'}</span>
                    </button>
                  )}
                </div>
              </div>

              {filteredCases.length === 0 ? (
                <div className="p-12 text-center text-neutral-500 text-sm">
                  {cases.length === 0
                    ? 'No failed payments logged yet. Webhook events received from Paystack, Stripe, or Payoneer will appear here.'
                    : 'No dunning cases match your current search or status filter.'}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-neutral-950/50 text-neutral-400 uppercase tracking-wider text-[11px] border-b border-neutral-800">
                      <tr>
                        <th className="py-3.5 px-4 font-medium">Customer / Invoice</th>
                        <th className="py-3.5 px-4 font-medium">Gateway</th>
                        <th className="py-3.5 px-4 font-medium">Amount</th>
                        <th className="py-3.5 px-4 font-medium">Reason</th>
                        <th className="py-3.5 px-4 font-medium">Status</th>
                        <th className="py-3.5 px-4 font-medium">Logged</th>
                        <th className="py-3.5 px-4 font-medium text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-800/60 text-neutral-300">
                      {filteredCases.map((c) => (
                        <tr key={c.id} className="hover:bg-neutral-900/50 transition">
                          <td className="py-3.5 px-4">
                            <div className="font-medium text-neutral-200">
                              {c.customer_name || c.customer_email || 'Customer'}
                            </div>
                            <div className="text-[11px] text-neutral-500 font-mono">
                              {c.customer_email || c.external_invoice_id || c.id.slice(0, 8)}
                            </div>
                          </td>
                          <td className="py-3.5 px-4">
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-neutral-800 text-neutral-200 text-[11px] font-medium capitalize">
                              {c.provider}
                              <span className="text-[10px] text-neutral-400">({c.mode})</span>
                            </span>
                          </td>
                          <td className="py-3.5 px-4 font-semibold text-neutral-100">
                            {formatCurrency(minorToMajor(c.amount_minor, c.currency), c.currency)}
                          </td>
                          <td className="py-3.5 px-4">
                            <div className="text-neutral-300 font-mono text-[11px]">
                              {c.failure_code || 'payment_failed'}
                            </div>
                            {c.failure_reason && (
                              <div className="text-[11px] text-neutral-500 truncate max-w-[200px]">
                                {c.failure_reason}
                              </div>
                            )}
                          </td>
                          <td className="py-3.5 px-4">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium border ${
                                c.status === 'recovered'
                                  ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                                  : c.status === 'retrying'
                                  ? 'bg-blue-500/10 text-blue-400 border-blue-500/20'
                                  : c.status === 'pending'
                                  ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                                  : 'bg-red-500/10 text-red-400 border-red-500/20'
                              }`}
                            >
                              {c.status} ({c.attempt_count})
                            </span>
                          </td>
                          <td className="py-3.5 px-4 text-neutral-400">
                            {new Date(c.created_at).toLocaleDateString(undefined, {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </td>
                          <td className="py-3.5 px-4 text-right">
                            <button
                              type="button"
                              disabled={copyingId === c.id}
                              onClick={() => void copyRecoveryLink(c)}
                              className="px-2.5 py-1 rounded-md bg-neutral-800 hover:bg-neutral-700 disabled:opacity-50 text-neutral-300 text-[11px] font-medium transition"
                            >
                              {copiedId === c.id
                                ? 'Copied!'
                                : copyingId === c.id
                                ? 'Preparing...'
                                : 'Copy Link'}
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
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold text-neutral-100">Subscription Tiers</h2>
                <p className="text-xs text-neutral-400">
                  Choose a plan in ZAR or USD—save ~17% (2 months free) with annual billing.
                </p>
              </div>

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
                        onClick={() => void handlePaystackCheckout(tier, 'ZAR')}
                        className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 text-white rounded-xl text-xs font-semibold transition shadow"
                      >
                        {subscribingKey === `${tier.name}-ZAR`
                          ? 'Redirecting to Paystack...'
                          : `Subscribe R${zarAmount.toLocaleString()} (ZAR)`}
                      </button>

                      <button
                        type="button"
                        disabled={subscribingKey === `${tier.name}-USD`}
                        onClick={() => void handlePaystackCheckout(tier, 'USD')}
                        className="w-full py-2.5 bg-neutral-800 hover:bg-neutral-700 disabled:opacity-60 text-neutral-100 border border-neutral-700 rounded-xl text-xs font-semibold transition"
                      >
                        {subscribingKey === `${tier.name}-USD`
                          ? 'Redirecting to Paystack...'
                          : `Subscribe $${usdAmount.toLocaleString()} (USD)`}
                      </button>

                      {workspaceForm.payoutEmail.trim() && (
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
          <div className="max-w-4xl space-y-8">
            <div className="bg-neutral-900/60 border border-neutral-800 rounded-2xl p-6 sm:p-8">
              <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-semibold text-neutral-100">Workspace Profile</h2>
                  <p className="text-xs text-neutral-400">
                    Manage your workspace name, default reporting currency, and payout email.
                  </p>
                </div>
                {tenant?.id && (
                  <span className="text-[11px] font-mono text-neutral-400 bg-neutral-950 border border-neutral-800 px-2.5 py-1 rounded-lg">
                    Workspace ID: {tenant.id}
                  </span>
                )}
              </div>

              <form onSubmit={handleSaveWorkspaceProfile} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div>
                    <label
                      htmlFor="ws-business-name"
                      className="block text-xs font-medium text-neutral-400 mb-1"
                    >
                      Business Name
                    </label>
                    <input
                      id="ws-business-name"
                      type="text"
                      required
                      value={workspaceForm.businessName}
                      onChange={(e) =>
                        setWorkspaceForm({ ...workspaceForm, businessName: e.target.value })
                      }
                      placeholder="Northwind Test Co"
                      className="w-full px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-sm text-neutral-100 focus:outline-none focus:border-indigo-500 transition"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="ws-default-currency"
                      className="block text-xs font-medium text-neutral-400 mb-1"
                    >
                      Default Currency
                    </label>
                    <select
                      id="ws-default-currency"
                      value={workspaceForm.defaultCurrency}
                      onChange={(e) =>
                        setWorkspaceForm({ ...workspaceForm, defaultCurrency: e.target.value })
                      }
                      className="w-full px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-sm text-neutral-100 focus:outline-none focus:border-indigo-500 transition"
                    >
                      {CURRENCIES.map((code) => (
                        <option key={code} value={code}>
                          {code}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="ws-payout-email"
                      className="block text-xs font-medium text-neutral-400 mb-1"
                    >
                      Payout / Billing Email
                    </label>
                    <input
                      id="ws-payout-email"
                      type="email"
                      value={workspaceForm.payoutEmail}
                      onChange={(e) =>
                        setWorkspaceForm({ ...workspaceForm, payoutEmail: e.target.value })
                      }
                      placeholder="billing@company.com"
                      className="w-full px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-sm text-neutral-100 focus:outline-none focus:border-indigo-500 transition"
                    />
                  </div>
                </div>

                {workspaceNotification && (
                  <div
                    className={`p-3 rounded-xl text-xs border ${
                      workspaceNotification.type === 'success'
                        ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
                        : 'bg-red-500/10 border-red-500/20 text-red-300'
                    }`}
                  >
                    {workspaceNotification.text}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={savingWorkspace}
                  className="px-5 py-2.5 bg-neutral-100 hover:bg-white text-neutral-950 font-semibold rounded-xl text-xs transition disabled:opacity-50 shadow"
                >
                  {savingWorkspace ? 'Saving...' : 'Save Workspace'}
                </button>
              </form>
            </div>

            <div className="bg-white text-gray-900 rounded-2xl p-6 sm:p-8 shadow-sm">
              <div className="mb-4">
                <h2 className="text-base font-semibold text-gray-900">
                  Payment Gateways (Paystack, Stripe &amp; Payoneer)
                </h2>
                <p className="text-xs text-gray-500">
                  Save Test or Live credentials per provider and copy each tenant-scoped webhook URL.
                </p>
              </div>

              {tenant?.id ? (
                <GatewaySettingsPanel
                  key={tenant.id}
                  tenantId={tenant.id}
                  initialConnections={gatewayConnections}
                  onSaved={async () => {
                    if (session?.user?.id && mountedRef.current) {
                      const {
                        data: { session: latest },
                      } = await supabase.auth.getSession();
                      void fetchWorkspaceData(
                        session.user.id,
                        latest?.access_token ?? session.access_token
                      );
                    }
                  }}
                />
              ) : (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-xs text-amber-800">
                  {dataLoading
                    ? 'Loading workspace gateway settings...'
                    : 'Save your Workspace Profile above first to configure payment gateways.'}
                </div>
              )}
            </div>
          </div>
        )}
      </main>

      <SiteFooter />
    </div>
  );
}
