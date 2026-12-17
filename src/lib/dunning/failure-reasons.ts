import type { GatewayProvider, NormalizedFailureReason } from './types';

function hasTerm(text: string, term: string): boolean {
  if (!text || !term) return false;
  const needle = term.toLowerCase();
  if (!needle.includes(' ') && !needle.includes('_')) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(text);
  }
  return text.includes(needle);
}

export function normalizeFailureReason(
  _provider: GatewayProvider,
  rawCode?: string | null,
  rawMessage?: string | null
): NormalizedFailureReason {
  const code = (rawCode ?? '').trim().toLowerCase();
  const msg = (rawMessage ?? '').trim().toLowerCase();
  const combined = `${code} ${msg}`.trim();

  if (!combined) {
    return 'unknown';
  }

  // 1. Insufficient funds / over limit
  if (
    code === '05' ||
    code === '51' ||
    hasTerm(combined, 'insufficient') ||
    hasTerm(combined, 'not sufficient funds') ||
    hasTerm(combined, 'over_credit_limit') ||
    hasTerm(combined, 'withdrawal_count_exceeded') ||
    hasTerm(combined, 'exceeds withdrawal')
  ) {
    return 'insufficient_funds';
  }

  // 2. Expired or invalid card / account details
  if (
    code === '14' ||
    code === '54' ||
    hasTerm(combined, 'expired') ||
    hasTerm(combined, 'invalid_card') ||
    hasTerm(combined, 'invalid card') ||
    hasTerm(combined, 'incorrect_number') ||
    hasTerm(combined, 'incorrect number') ||
    hasTerm(combined, 'invalid_account') ||
    hasTerm(combined, 'invalid account')
  ) {
    return 'card_expired_or_invalid';
  }

  // 3. 3DS / SCA / customer authentication required
  if (
    hasTerm(combined, 'authentication') ||
    hasTerm(combined, '3ds') ||
    hasTerm(combined, '3d secure') ||
    hasTerm(combined, 'action_required') ||
    hasTerm(combined, 'sca')
  ) {
    return 'authentication_required';
  }

  // 4. Issuer / bank decline
  if (
    hasTerm(combined, 'do_not_honor') ||
    hasTerm(combined, 'do not honor') ||
    hasTerm(combined, 'generic_decline') ||
    hasTerm(combined, 'card_declined') ||
    hasTerm(combined, 'declined') ||
    hasTerm(combined, 'decline') ||
    hasTerm(combined, 'restricted_card') ||
    hasTerm(combined, 'stolen_card') ||
    hasTerm(combined, 'lost_card') ||
    hasTerm(combined, 'pickup_card')
  ) {
    return 'issuer_declined';
  }

  // 5. Gateway, network, or temporary processor errors
  if (
    code === '91' ||
    hasTerm(combined, 'timeout') ||
    hasTerm(combined, 'timed out') ||
    hasTerm(combined, 'temporarily') ||
    hasTerm(combined, 'processing_error') ||
    hasTerm(combined, 'processing error') ||
    hasTerm(combined, 'issuer_not_available') ||
    hasTerm(combined, 'gateway') ||
    hasTerm(combined, 'network') ||
    hasTerm(combined, 'rate_limit') ||
    hasTerm(combined, 'rate limit') ||
    hasTerm(combined, 'try again')
  ) {
    return 'gateway_or_network_error';
  }

  return 'unknown';
}