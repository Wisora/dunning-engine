import Link from 'next/link';
import { SiteFooter } from '@/components/SiteFooter';

export default function RefundPage() {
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
          <p className="font-mono text-xs text-indigo-400">LEGAL · REFUNDS &amp; CANCELLATION</p>
          <h1 className="mt-1 text-2xl font-bold text-neutral-50 sm:text-3xl">
            Refund &amp; Cancellation Policy
          </h1>
          <p className="mt-1 text-xs text-neutral-500">
            Operated by Wisora Innovations · Billing support:{' '}
            <a
              href="mailto:contact@wisorainnovations.com"
              className="text-indigo-400 hover:underline"
            >
              contact@wisorainnovations.com
            </a>
          </p>
        </div>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-neutral-100">1. Cancellations</h2>
          <p>
            You can cancel your recurring subscription before the next renewal cycle so future charges do not occur. Your current billing period remains active through the end of the paid term.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-neutral-100">2. Refunds</h2>
          <p>
            Subscription charges cover active platform capacity for the billing period and are generally non-refundable once a cycle starts, except where required by law or in verified cases of duplicate billing.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-neutral-100">3. Billing Assistance</h2>
          <p>
            For subscription or duplicate charge questions, reach out to{' '}
            <a
              href="mailto:contact@wisorainnovations.com"
              className="text-indigo-400 hover:underline"
            >
              contact@wisorainnovations.com
            </a>{' '}
            with your payment reference.
          </p>
        </section>
      </main>

      <SiteFooter compact />
    </div>
  );
}