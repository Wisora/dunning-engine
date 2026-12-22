import Link from 'next/link';

interface SiteFooterProps {
  compact?: boolean;
}

const LEGAL_LINKS = [
  { href: '/terms', compactLabel: 'Terms', fullLabel: 'Terms & Conditions' },
  { href: '/privacy', compactLabel: 'Privacy', fullLabel: 'Privacy Policy' },
  { href: '/refund', compactLabel: 'Refunds', fullLabel: 'Refund & Cancellation Policy' },
] as const;

export function SiteFooter({ compact = false }: SiteFooterProps) {
  const year = new Date().getFullYear();

  if (compact) {
    return (
      <footer className="border-t border-neutral-800/80 bg-neutral-950/80 py-5 text-xs text-neutral-500">
        <div className="mx-auto flex max-w-5xl flex-col items-center justify-between gap-3 px-4 sm:flex-row sm:px-6">
          <span>
            Powered by{' '}
            <Link
              href="/dashboard"
              className="font-medium text-neutral-300 transition hover:text-indigo-400"
            >
              DunningEngine
            </Link>{' '}
            · Built by{' '}
            <a
              href="https://wisorainnovations.com"
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-neutral-300 transition hover:text-indigo-400"
            >
              Wisora Innovations
            </a>
          </span>

          <nav
            aria-label="Legal"
            className="flex flex-wrap items-center gap-4 font-mono text-[11px] text-neutral-400"
          >
            {LEGAL_LINKS.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className="transition hover:text-indigo-400"
              >
                {link.compactLabel}
              </Link>
            ))}
          </nav>
        </div>
      </footer>
    );
  }

  return (
    <footer className="border-t border-neutral-800/80 bg-neutral-950/90 py-8 text-xs text-neutral-400">
      <div className="mx-auto flex max-w-7xl flex-col gap-5 px-4 sm:px-6">
        <div className="flex flex-col justify-between gap-4 md:flex-row md:items-center">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-neutral-100">
              <span>DunningEngine</span>
              <span className="text-xs font-normal text-neutral-500">
                — © {year} Wisora Innovations. All rights reserved.
              </span>
            </div>
            <p className="text-xs text-neutral-500">
              Global failed-payment recovery, signed webhooks, hosted recovery links, and multi-gateway dunning.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-5 font-mono text-xs text-neutral-400">
            <a
              href="https://wisorainnovations.com"
              target="_blank"
              rel="noopener noreferrer"
              className="transition hover:text-indigo-400"
            >
              Wisora Innovations
            </a>
            <a
              href="https://invoiceflow.wisorainnovations.com"
              target="_blank"
              rel="noopener noreferrer"
              className="transition hover:text-indigo-400"
            >
              InvoiceFlow
            </a>
            <a
              href="mailto:contact@wisorainnovations.com"
              className="transition hover:text-indigo-400"
            >
              contact@wisorainnovations.com
            </a>
          </div>
        </div>

        <div className="flex flex-col items-center justify-between gap-3 border-t border-neutral-800/60 pt-5 font-mono text-[11px] text-neutral-500 sm:flex-row">
          <nav
            aria-label="Legal"
            className="flex flex-wrap justify-center gap-6 sm:justify-start"
          >
            {LEGAL_LINKS.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className="transition hover:text-indigo-400"
              >
                {link.fullLabel}
              </Link>
            ))}
          </nav>
          <span>Multi-currency · Paystack, Stripe, Payoneer &amp; Generic HMAC · Supabase</span>
        </div>
      </div>
    </footer>
  );
}