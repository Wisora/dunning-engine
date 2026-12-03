import Link from 'next/link';
import { SiteFooter } from '@/components/SiteFooter';

export default function PrivacyPage() {
  return (
    <div className="flex min-h-screen flex-col bg-neutral-950 text-neutral-100">
      <header className="border-b border-neutral-800/80 bg-neutral-950/80 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-4xl items-center justify-between px-4 sm:px-6">
          <Link href="/dashboard" className="flex items-center gap-2.5 text-sm font-semibold">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-600 text-xs font-bold text-white">
              DE
            </span>
            <span>DunningEngine</span>
          </Link>
          <Link
            href="/dashboard"
            className="text-xs font-medium text-neutral-400 transition hover:text-neutral-100"
          >
            Back to Dashboard
          </Link>
        </div>
      </header>

      <main className="mx-auto w-full max-w-4xl flex-1 space-y-6 px-4 py-10 text-sm leading-relaxed text-neutral-300 sm:px-6">
        <div>
          <p className="font-mono text-xs text-indigo-400">LEGAL · PRIVACY POLICY</p>
          <h1 className="mt-1 text-2xl font-bold text-neutral-50 sm:text-3xl">Privacy Policy</h1>
          <p className="mt-1 text-xs text-neutral-500">
            Operated by Wisora Innovations · Contact:{' '}
            <a
              href="mailto:contact@wisorainnovations.com"
              className="text-indigo-400 hover:underline"
            >
              contact@wisorainnovations.com
            </a>
          </p>
        </div>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-neutral-100">1. Data We Process</h2>
          <p>
            We process founder account information, workspace settings, failed-invoice records, customer billing contact details needed to display or settle recovery links, and transaction references required to verify payments.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-neutral-100">2. Storage &amp; Sub-Processors</h2>
          <p>
            Application data is stored in Supabase with tenant isolation, while checkout and recovery payments are processed through payment providers such as Paystack. We do not sell customer or workspace data.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-neutral-100">3. Security &amp; Requests</h2>
          <p>
            Recovery links use unique tokens and server-side verification flows. To request data updates or account deletion support, email{' '}
            <a
              href="mailto:contact@wisorainnovations.com"
              className="text-indigo-400 hover:underline"
            >
              contact@wisorainnovations.com
            </a>
            .
          </p>
        </section>
      </main>

      <SiteFooter compact />
    </div>
  );
}