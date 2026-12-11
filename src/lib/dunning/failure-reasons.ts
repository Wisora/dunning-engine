import type { GatewayProvider, NormalizedFailureReason } from './types';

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
    combined.includes('insufficient') ||
    combined.includes('not sufficient funds') ||
    combined.includes('over_credit_limit') ||
    combined.includes('withdrawal_count_exceeded') ||
    combined.includes('exceeds withdrawal')
  ) {
    return 'insufficient_funds';
  }

  // 2. Expired or invalid card / account details
  if (
    code === '14' ||
    code === '54' ||
    combined.includes('expired') ||
    combined.includes('invalid_card') ||
    combined.includes('invalid card') ||
    combined.includes('incorrect_number') ||
    combined.includes('incorrect number') ||
    combined.includes('invalid_account') ||
    combined.includes('invalid account')
  ) {
    return 'card_expired_or_invalid';
  }

  // 3. 3DS / SCA / customer authentication required
  if (
    combined.includes('authentication') ||
    combined.includes('3ds') ||
    combined.includes('3d secure') ||
    combined.includes('action_required') ||
    combined.includes('sca')
  ) {
    return 'authentication_required';
  }

  // 4. Issuer / bank decline
  if (
    combined.includes('do_not_honor') ||
    combined.includes('do not honor') ||
    combined.includes('generic_decline') ||
    combined.includes('card_declined') ||
    combined.includes('declined') ||
    combined.includes('decline') ||
    combined.includes('restricted_card') ||
    combined.includes('stolen_card') ||
    combined.includes('lost_card') ||
    combined.includes('pickup_card')
  ) {
    return 'issuer_declined';
  }

  // 5. Gateway, network, or temporary processor errors
  if (
    code === '91' ||
    combined.includes('timeout') ||
    combined.includes('timed out') ||
    combined.includes('temporarily') ||
    combined.includes('processing_error') ||
    combined.includes('processing error') ||
    combined.includes('issuer_not_available') ||
    combined.includes('gateway') ||
    combined.includes('network') ||
    combined.includes('rate_limit') ||
    combined.includes('rate limit') ||
    combined.includes('try again')
  ) {
    return 'gateway_or_network_error';
  }

  return 'unknown';
}