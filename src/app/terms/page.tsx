import Link from 'next/link';
import { SiteFooter } from '@/components/SiteFooter';

export default function TermsPage() {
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
          <p className="font-mono text-xs text-indigo-400">LEGAL · TERMS OF SERVICE</p>
          <h1 className="mt-1 text-2xl font-bold text-neutral-50 sm:text-3xl">
            Terms &amp; Conditions
          </h1>
          <p className="mt-1 text-xs text-neutral-500">
            Operated by Wisora Innovations · Support:{' '}
            <a
              href="mailto:contact@wisorainnovations.com"
              className="text-indigo-400 hover:underline"
            >
              contact@wisorainnovations.com
            </a>
          </p>
        </div>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-neutral-100">1. Service Scope</h2>
          <p>
            DunningEngine provides tools for tracking failed payments, generating customer payment recovery links, and managing subscription dunning workflows. Wisora Innovations is a software provider and does not act as a bank, collection agency, or legal advisor.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-neutral-100">2. Subscriptions &amp; Billing</h2>
          <p>
            Paid plans (Starter, Growth, and Scale) are billed on a recurring monthly basis in supported currencies such as ZAR or USD via configured payment gateways. Access and feature limits correspond to your selected plan.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-neutral-100">3. Customer Communications &amp; Compliance</h2>
          <p>
            You are responsible for ensuring your customer billing data, email sender configuration, tax obligations, and recovery notices comply with applicable laws and payment network rules.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-neutral-100">4. Limitation of Liability</h2>
          <p>
            Services are provided on an &ldquo;as is&rdquo; and &ldquo;as available&rdquo; basis. To the fullest extent permitted by law, Wisora Innovations is not liable for indirect losses, missed third-party webhook or email deliveries, or payment delays outside its direct control.
          </p>
        </section>
      </main>

      <SiteFooter compact />
    </div>
  );
}