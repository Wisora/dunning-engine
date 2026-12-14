'use client';

import React, { useEffect, useMemo, useRef, useState, useTransition, useCallback } from 'react';
import { useParams } from 'next/navigation';
import { createClient } from '@supabase/supabase-js';
import type { Database, RecoveryStatus } from '@/types/database.types';
import { SiteFooter } from '@/components/SiteFooter';

const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW']);
const DEFAULT_SUPPORT_EMAIL = 'contact@wisorainnovations.com';

interface InvoiceDetails {
  invoice_id: string;
  business_name: string;
  support_email: string;
  customer_email: string;
  customer_name: string | null;
  amount: number;
  currency: string;
  status: RecoveryStatus;
  is_expired: boolean;
  paystack_public_key: string | null;
}

interface PaystackTransactionResult {
  reference: string;
}

interface PaystackPopupInstance {
  newTransaction: (options: {
    key: string;
    email: string;
    amount: number;
    currency: string;
    onSuccess: (tx: PaystackTransactionResult) => void;
    onCancel: () => void;
  }) => void;
}

function normalizeCurrency(code: string | null | undefined, fallback = 'ZAR'): string {
  const normalized = (code || fallback).trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : fallback;
}

function toSubunitAmount(amountMajor: number, currency: string): number {
  const numeric = Number(amountMajor);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  const factor = ZERO_DECIMAL_CURRENCIES.has(normalizeCurrency(currency)) ? 1 : 100;
  return Math.max(1, Math.round(numeric * factor));
}

export default function PaymentRecoveryPage() {
  const params = useParams();
  const token = typeof params?.token === 'string' ? params.token.trim() : '';

  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);

  const supabase = useMemo(() => {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
    if (!supabaseUrl || !supabaseAnonKey) return null;
    return createClient<Database>(supabaseUrl, supabaseAnonKey);
  }, []);

  const [invoice, setInvoice] = useState<InvoiceDetails | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isProcessingPayment, setIsProcessingPayment] = useState<boolean>(false);
  const [isSuccess, setIsSuccess] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const requestId = ++fetchSeqRef.current;

    setErrorMessage(null);
    setIsSuccess(false);

    if (!token || !supabase) {
      setInvoice(null);
      setIsLoading(false);
      return;
    }

    setIsLoading(true);

    async function fetchInvoice() {
      try {
        const { data, error } = await supabase!.rpc('get_recovery_invoice', {
          token_input: token,
        });

        if (!mountedRef.current || requestId !== fetchSeqRef.current) return;

        if (error || !data || data.length === 0) {
          setInvoice(null);
        } else {
          const item = data[0] as InvoiceDetails;
          setInvoice(item);
          if (item.status === 'recovered') {
            setIsSuccess(true);
          }
        }
      } catch (err) {
        console.error('Failed to load invoice details:', err);
        if (mountedRef.current && requestId === fetchSeqRef.current) {
          setInvoice(null);
        }
      } finally {
        if (mountedRef.current && requestId === fetchSeqRef.current) {
          setIsLoading(false);
        }
      }
    }

    void fetchInvoice();
  }, [token, supabase]);

  const formatAmount = useCallback((amount: number, currency: string) => {
    const numericAmount = Number(amount) || 0;
    const safeCurrency = normalizeCurrency(currency);

    try {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: safeCurrency,
      }).format(numericAmount);
    } catch {
      return `${safeCurrency} ${numericAmount.toFixed(2)}`;
    }
  }, []);

  const handlePaystackPayment = useCallback(async () => {
    if (isProcessingPayment) return;

    const publicKey = invoice?.paystack_public_key?.trim();
    const customerEmail = invoice?.customer_email?.trim();

    if (!invoice || !publicKey || !customerEmail || !token) {
      setErrorMessage(
        !customerEmail
          ? 'Customer email is missing on this recovery invoice. Please contact support.'
          : !publicKey
          ? 'Payment gateway is currently unconfigured. Please contact support.'
          : 'Invalid recovery link. Please check your email for a valid link.'
      );
      return;
    }

    const subunitAmount = toSubunitAmount(invoice.amount, invoice.currency);
    if (subunitAmount <= 0) {
      setErrorMessage('Invoice amount is invalid. Please contact support.');
      return;
    }

    setErrorMessage(null);
    setIsProcessingPayment(true);

    try {
      const PaystackModule = await import('@paystack/inline-js');
      const PaystackPop = PaystackModule.default as unknown as new () => PaystackPopupInstance;
      const popup = new PaystackPop();
      const safeCurrency = normalizeCurrency(invoice.currency);

      popup.newTransaction({
        key: publicKey,
        email: customerEmail,
        amount: subunitAmount,
        currency: safeCurrency,
        onSuccess: async (tx: PaystackTransactionResult) => {
          try {
            const res = await fetch('/api/recover/confirm', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token, reference: tx.reference }),
            });

            if (!res.ok) {
              const rawText = await res.text();
              let serverError = 'Failed to update invoice record';
              try {
                const parsed = JSON.parse(rawText) as { error?: string };
                if (parsed?.error) serverError = parsed.error;
              } catch {
                if (rawText.trim()) serverError = rawText.trim();
              }
              throw new Error(serverError);
            }

            if (!mountedRef.current) return;
            setIsProcessingPayment(false);
            startTransition(() => {
              if (!mountedRef.current) return;
              setIsSuccess(true);
              setInvoice((prev) => (prev ? { ...prev, status: 'recovered' } : prev));
            });
          } catch (confirmErr: unknown) {
            if (!mountedRef.current) return;
            const msg = confirmErr instanceof Error ? confirmErr.message : 'Confirmation error';
            setErrorMessage(
              `Payment succeeded (Ref: ${tx.reference}) but failed to sync: ${msg}. Please contact support.`
            );
            setIsProcessingPayment(false);
          }
        },
        onCancel: () => {
          if (mountedRef.current) {
            setIsProcessingPayment(false);
          }
        },
      });
    } catch (popupErr: unknown) {
      console.error('Paystack initialization error:', popupErr);
      if (mountedRef.current) {
        setErrorMessage(
          'Could not open payment window. Please try again or disable your popup blocker.'
        );
        setIsProcessingPayment(false);
      }
    }
  }, [invoice, isProcessingPayment, token]);

  if (isLoading) {
    return (
      <div className="flex min-h-screen w-full flex-col bg-neutral-950 text-neutral-100">
        <main className="flex flex-1 items-center justify-center p-4">
          <div className="w-full max-w-md bg-neutral-900 border border-neutral-800 rounded-2xl p-6 sm:p-8 shadow-2xl animate-pulse">
            <div className="flex items-center space-x-3 mb-6">
              <div className="w-10 h-10 bg-neutral-800 rounded-xl" />
              <div className="flex-1 space-y-2">
                <div className="h-4 bg-neutral-800 rounded w-1/3" />
                <div className="h-3 bg-neutral-800 rounded w-1/2" />
              </div>
            </div>
            <div className="h-28 bg-neutral-800/60 rounded-xl mb-6" />
            <div className="space-y-3 mb-8">
              <div className="h-4 bg-neutral-800 rounded w-full" />
              <div className="h-4 bg-neutral-800 rounded w-4/5" />
            </div>
            <div className="h-12 bg-neutral-800 rounded-xl w-full" />
          </div>
        </main>
        <SiteFooter compact />
      </div>
    );
  }

  const resolvedSupportEmail = invoice?.support_email?.trim() || DEFAULT_SUPPORT_EMAIL;
  const supportHref = `mailto:${resolvedSupportEmail}`;

  if (invoice && (isSuccess || invoice.status === 'recovered')) {
    return (
      <div className="flex min-h-screen w-full flex-col bg-neutral-950 text-neutral-100">
        <main className="flex flex-1 items-center justify-center p-4">
          <div className="w-full max-w-md bg-neutral-900 border border-neutral-800 rounded-2xl p-6 sm:p-8 shadow-2xl text-center">
            <div className="w-14 h-14 bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 rounded-2xl mx-auto flex items-center justify-center mb-5">
              <svg className="w-7 h-7" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2.5"
                  d="M5 13l4 4L19 7"
                />
              </svg>
            </div>
            <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 mb-3">
              Payment Settled
            </span>
            <h1 className="text-2xl font-bold tracking-tight text-neutral-100 mb-2">
              Payment Recovered!
            </h1>
            <p className="text-sm text-neutral-400 leading-relaxed mb-6">
              Thank you,{' '}
              <span className="text-neutral-200 font-medium">
                {invoice.customer_name || invoice.customer_email}
              </span>
              . Your invoice of{' '}
              <strong className="text-neutral-100">
                {formatAmount(invoice.amount, invoice.currency)}
              </strong>{' '}
              with <strong className="text-neutral-100">{invoice.business_name}</strong> is completely
              settled. Your subscription access remains uninterrupted.
            </p>
            <div className="p-4 bg-neutral-950/60 rounded-xl border border-neutral-800/80 text-left mb-6 space-y-2">
              <div className="flex justify-between text-xs gap-3">
                <span className="text-neutral-500">Billed to</span>
                <span className="text-neutral-300 font-mono truncate">{invoice.customer_email}</span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="text-neutral-500">Status</span>
                <span className="text-emerald-400 font-medium">Active / Good Standing</span>
              </div>
            </div>
            <a
              href={supportHref}
              className="text-xs text-neutral-500 hover:text-neutral-400 underline transition"
            >
              Need an invoice receipt? Contact billing
            </a>
          </div>
        </main>
        <SiteFooter compact />
      </div>
    );
  }

  if (!invoice || invoice.is_expired) {
    return (
      <div className="flex min-h-screen w-full flex-col bg-neutral-950 text-neutral-100">
        <main className="flex flex-1 items-center justify-center p-4">
          <div className="w-full max-w-md bg-neutral-900 border border-neutral-800 rounded-2xl p-6 sm:p-8 shadow-2xl text-center">
            <div className="w-14 h-14 bg-red-500/10 border border-red-500/20 text-red-400 rounded-2xl mx-auto flex items-center justify-center mb-5">
              <svg className="w-7 h-7" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                  d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                />
              </svg>
            </div>
            <h1 className="text-xl font-bold tracking-tight text-neutral-100 mb-2">
              {invoice?.is_expired ? 'Recovery Link Expired' : 'Invalid Payment Link'}
            </h1>
            <p className="text-sm text-neutral-400 leading-relaxed mb-6">
              {invoice?.is_expired
                ? 'This recovery link has expired for your security. Please request a new link or contact the billing team.'
                : 'This payment authorization link is invalid or no longer active. Check your email for the latest notification.'}
            </p>
            {invoice?.support_email ? (
              <a
                href={supportHref}
                className="inline-flex items-center justify-center w-full px-5 py-3 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-200 text-sm font-medium transition"
              >
                Contact {invoice.business_name || 'Support'}
              </a>
            ) : (
              <div className="text-xs text-neutral-500">
                Please contact the service provider directly.
              </div>
            )}
          </div>
        </main>
        <SiteFooter compact />
      </div>
    );
  }

  const initials = (invoice.business_name || 'DE').slice(0, 2).toUpperCase();

  return (
    <div className="flex min-h-screen w-full flex-col bg-neutral-950 text-neutral-100">
      <main className="flex flex-1 items-center justify-center p-4">
        <div className="w-full max-w-md bg-neutral-900 border border-neutral-800 rounded-2xl p-6 sm:p-8 shadow-2xl">
          <div className="flex items-center justify-between pb-6 border-b border-neutral-800 mb-6 gap-3">
            <div className="flex items-center space-x-3 min-w-0">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-indigo-500 to-violet-500 flex items-center justify-center text-white font-bold text-sm shadow-md shrink-0">
                {initials}
              </div>
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-neutral-100 leading-tight truncate">
                  {invoice.business_name}
                </h2>
                <span className="text-xs text-neutral-500">Payment Recovery Portal</span>
              </div>
            </div>
            <span className="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-amber-500/10 text-amber-400 border border-amber-500/20 shrink-0">
              Payment Overdue
            </span>
          </div>

          <div className="bg-neutral-950 border border-neutral-800/80 rounded-xl p-5 mb-6 text-center">
            <span className="text-xs uppercase tracking-wider text-neutral-500 font-medium">
              Outstanding Balance
            </span>
            <div className="text-3xl sm:text-4xl font-extrabold tracking-tight text-white mt-1">
              {formatAmount(invoice.amount, invoice.currency)}
            </div>
            <p className="text-xs text-neutral-400 mt-2 break-all">
              Subscription charge for <span className="text-neutral-200">{invoice.customer_email}</span>
            </p>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="mb-6 p-3.5 rounded-xl bg-red-500/10 border border-red-500/20 text-red-300 text-xs flex items-start space-x-2"
            >
              <svg
                className="w-4 h-4 shrink-0 mt-0.5 text-red-400"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                  d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                />
              </svg>
              <p className="leading-relaxed">{errorMessage}</p>
            </div>
          )}

          <button
            type="button"
            onClick={() => void handlePaystackPayment()}
            disabled={isProcessingPayment}
            className="w-full relative group overflow-hidden bg-white hover:bg-neutral-200 active:scale-[0.99] disabled:opacity-60 disabled:hover:bg-white text-neutral-950 font-semibold py-3.5 px-6 rounded-xl transition duration-150 shadow-lg flex items-center justify-center space-x-2 text-sm"
          >
            {isProcessingPayment ? (
              <>
                <svg
                  className="animate-spin h-4 w-4 text-neutral-950"
                  fill="none"
                  viewBox="0 0 24 24"
                >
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
                <span>Connecting to Paystack...</span>
              </>
            ) : (
              <>
                <svg
                  className="w-4 h-4 text-neutral-950"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z"
                  />
                </svg>
                <span>Pay {formatAmount(invoice.amount, invoice.currency)} Now</span>
              </>
            )}
          </button>

          <div className="mt-6 pt-5 border-t border-neutral-800 text-center space-y-2">
            <div className="flex items-center justify-center space-x-1.5 text-[11px] text-neutral-400">
              <svg
                className="w-3.5 h-3.5 text-emerald-400"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                  d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"
                />
              </svg>
              <span>256-bit SSL encrypted • Powered by Paystack</span>
            </div>
            <p className="text-[11px] text-neutral-500">
              Questions? Contact{' '}
              <a
                href={supportHref}
                className="text-neutral-400 hover:text-white underline transition"
              >
                {resolvedSupportEmail}
              </a>
            </p>
          </div>
        </div>
      </main>
      <SiteFooter compact />
    </div>
  );
}