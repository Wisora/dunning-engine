import type { GatewayProvider, NormalizedFailureReason } from './types';

export function normalizeFailureReason(
  provider: GatewayProvider,
  rawCode?: string | null,
  rawMessage?: string | null
): NormalizedFailureReason {
  const code = (rawCode ?? '').toLowerCase();
  const msg = (rawMessage ?? '').toLowerCase();

  if (
    code.includes('insufficient') ||
    code === '05' ||
    code === '51' ||
    msg.includes('insufficient funds')
  ) {
    return 'insufficient_funds';
  }

  if (
    code.includes('expired') ||
    code.includes('invalid_card') ||
    code.includes('incorrect_number') ||
    code === '54' ||
    msg.includes('expired')
  ) {
    return 'card_expired_or_invalid';
  }

  if (
    code.includes('authentication') ||
    code.includes('3ds') ||
    code.includes('action_required') ||
    msg.includes('authentication')
  ) {
    return 'authentication_required';
  }

  if (
    provider === 'paystack' ||
    provider === 'stripe' ||
    provider === 'payoneer'
  ) {
    if (
      code.includes('do_not_honor') ||
      code.includes('generic_decline') ||
      code.includes('declined') ||
      msg.includes('decline')
    ) {
      return 'issuer_declined';
    }

    if (
      code.includes('timeout') ||
      code.includes('temporarily') ||
      code.includes('processing_error') ||
      msg.includes('timeout')
    ) {
      return 'gateway_or_network_error';
    }
  }

  return 'unknown';
}