import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { resolveDunningTransition } from '../dunning-state';
import {
  genericWebhookSchema,
  MAX_WEBHOOK_BODY_BYTES,
  verifyHmacSignature,
} from '../schema';
import {
  createTenantSecretResolver,
  invalidateTenantSecretCache,
  type TenantSecretRow,
} from '../generic/secrets';
import {
  handleGenericWebhookPost,
  type WebhookIngestDeps,
} from '../generic/[tenantId]/handler';
import { POST } from '../generic/[tenantId]/route';

const { supabaseMaybeSingleMock, supabaseInsertMock, supabaseRpcMock } = vi.hoisted(() => ({
  supabaseMaybeSingleMock: vi.fn(async () => ({ data: null, error: null })),
  supabaseInsertMock: vi.fn(async () => ({ error: null })),
  supabaseRpcMock: vi.fn(async () => ({
    data: [{ inserted: true, webhook_event_id: 'evt_uuid', outbox_job_id: 'job_uuid' }],
    error: null,
  })),
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: vi.fn(() => {
        const terminal = { maybeSingle: supabaseMaybeSingleMock };
        const eqFn = vi.fn(() => ({
          ...terminal,
          eq: vi.fn(() => terminal),
        }));
        return { eq: eqFn };
      }),
      insert: supabaseInsertMock,
    })),
    rpc: supabaseRpcMock,
  })),
}));

const CURRENT_SECRET = 'whsec_current_secret_key';
const PREVIOUS_SECRET = 'whsec_previous_secret_key';
const NOW_SECONDS = 1_766_188_800;
const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const UNKNOWN_TENANT_ID = '22222222-2222-4222-8222-222222222222';

function signPayload(input: {
  secret: string;
  rawBody: string;
  timestamp: number;
  eventId?: string;
  includeEventIdInSigningString?: boolean;
  prefix?: boolean;
}): string {
  const signingInput =
    input.includeEventIdInSigningString && input.eventId
      ? `${input.eventId}.${input.timestamp}.${input.rawBody}`
      : `${input.timestamp}.${input.rawBody}`;

  const hex = crypto
    .createHmac('sha256', input.secret)
    .update(signingInput, 'utf8')
    .digest('hex');

  return input.prefix ? `sha256=${hex}` : hex;
}

function buildValidPayload(overrides?: Record<string, unknown>) {
  return {
    schema_version: '1.0',
    event_id: 'evt_01JFV9X8K2M4N6P8Q0R2S4T6',
    event_type: 'payment.failed',
    occurred_at: '2026-12-20T00:09:00+02:00',
    provider: {
      name: 'adyen',
      mode: 'live',
      raw_event_type: 'AUTHORISATION_FAILED',
    },
    payment: {
      id: 'pay_998172',
      invoice_id: 'inv_44102',
      subscription_id: 'sub_88210',
      amount_minor: 4900,
      currency: 'zar',
      attempt_number: 1,
      payment_method_type: 'card',
      failure: {
        category: 'soft_decline',
        code: 'insufficient_funds',
        message: 'Issuer declined due to insufficient funds',
        retryable: true,
      },
    },
    customer: {
      external_id: 'cus_12345',
      email: 'billing@clientdomain.co.za',
      name: 'Acme Holdings',
      locale: 'en-ZA',
    },
    recovery: {
      hosted_update_url: 'https://billing.clientdomain.co.za/update-card?token=abc',
      grace_period_ends_at: '2026-12-27T00:09:00Z',
    },
    ...overrides,
  };
}

function makeWebhookRequest(params: {
  rawBody: string | ReadableStream<Uint8Array>;
  signature?: string;
  timestamp?: number;
  eventId?: string;
  contentLength?: number;
  contentType?: string;
  tenantId?: string;
}) {
  const headers = new Headers({
    'content-type': params.contentType ?? 'application/json',
  });
  if (params.signature) headers.set('x-webhook-signature', params.signature);
  if (params.timestamp !== undefined) {
    headers.set('x-webhook-timestamp', String(params.timestamp));
  }
  if (params.eventId) headers.set('x-webhook-event-id', params.eventId);
  if (params.contentLength !== undefined) {
    headers.set('content-length', String(params.contentLength));
  }

  const init: RequestInit & { duplex?: 'half' } = {
    method: 'POST',
    headers,
    body: params.rawBody,
  };
  if (typeof params.rawBody !== 'string') {
    init.duplex = 'half';
  }

  return new NextRequest(
    `https://dunningengine.wisorainnovations.com/api/webhooks/generic/${params.tenantId ?? TENANT_ID}`,
    init as RequestInit
  );
}

function callPost(req: NextRequest, tenantId = TENANT_ID) {
  return POST(req, { params: Promise.resolve({ tenantId }) });
}

function createOversizedStream(totalBytes = MAX_WEBHOOK_BODY_BYTES + 128 * 1024) {
  const chunkSize = 64 * 1024;
  let remaining = totalBytes;

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (remaining <= 0) {
        controller.close();
        return;
      }
      const size = Math.min(chunkSize, remaining);
      remaining -= size;
      controller.enqueue(new Uint8Array(size).fill(97));
    },
  });
}

function makeSignedRequest(params: {
  payload: Record<string, unknown>;
  secret?: string;
  timestamp?: number;
  contentType?: string;
  tenantId?: string;
}) {
  const eventId = String(params.payload.event_id ?? '');
  const timestamp = params.timestamp ?? NOW_SECONDS;
  const rawBody = JSON.stringify(params.payload);
  const signature = signPayload({
    secret: params.secret ?? CURRENT_SECRET,
    rawBody,
    timestamp,
    eventId,
    includeEventIdInSigningString: Boolean(eventId),
    prefix: true,
  });

  return makeWebhookRequest({
    rawBody,
    signature,
    timestamp,
    eventId: eventId || undefined,
    contentType: params.contentType,
    tenantId: params.tenantId,
  });
}

describe('Dunning Engine generic webhooks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_SECONDS * 1000));
    vi.stubEnv('GENERIC_WEBHOOK_SECRET', CURRENT_SECRET);
    vi.stubEnv('GENERIC_WEBHOOK_PREVIOUS_SECRET', PREVIOUS_SECRET);
    vi.stubEnv(
      'GENERIC_WEBHOOK_PREVIOUS_EXPIRES_AT',
      new Date((NOW_SECONDS + 3600) * 1000).toISOString()
    );
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test_service_role_key');

    invalidateTenantSecretCache();
    supabaseMaybeSingleMock.mockResolvedValue({ data: null, error: null });
    supabaseInsertMock.mockResolvedValue({ error: null });
    supabaseRpcMock.mockResolvedValue({
      data: [{ inserted: true, webhook_event_id: 'evt_uuid', outbox_job_id: 'job_uuid' }],
      error: null,
    });
  });

  afterEach(() => {
    invalidateTenantSecretCache();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    supabaseMaybeSingleMock.mockReset();
    supabaseInsertMock.mockReset();
    supabaseRpcMock.mockReset();
    vi.restoreAllMocks();
  });

  describe('signature verification & key rotation', () => {
    it('accepts previousSecret before expiry with event_id-bound signing', () => {
      const payload = buildValidPayload();
      const rawBody = JSON.stringify(payload);
      const sig = signPayload({
        secret: PREVIOUS_SECRET,
        rawBody,
        timestamp: NOW_SECONDS,
        eventId: payload.event_id,
        includeEventIdInSigningString: true,
        prefix: true,
      });

      const result = verifyHmacSignature({
        rawBody,
        signatureHeader: sig,
        timestampHeader: String(NOW_SECONDS),
        eventIdHeader: payload.event_id,
        secrets: {
          currentSecret: CURRENT_SECRET,
          previousSecret: PREVIOUS_SECRET,
          previousSecretExpiresAt: new Date((NOW_SECONDS + 600) * 1000),
        },
        nowSeconds: NOW_SECONDS,
      });

      expect(result).toEqual({ valid: true, matchedSlot: 'previous' });
    });

    it('accepts comma-separated candidates during cutover', () => {
      const rawBody = JSON.stringify(buildValidPayload());
      const staleSig = `sha256=${'0'.repeat(64)}`;
      const validCurrentSig = signPayload({
        secret: CURRENT_SECRET,
        rawBody,
        timestamp: NOW_SECONDS,
        prefix: true,
      });

      const result = verifyHmacSignature({
        rawBody,
        signatureHeader: `${staleSig}, ${validCurrentSig}`,
        timestampHeader: String(NOW_SECONDS),
        secrets: { currentSecret: CURRENT_SECRET, previousSecret: PREVIOUS_SECRET },
        nowSeconds: NOW_SECONDS,
      });

      expect(result).toEqual({ valid: true, matchedSlot: 'current' });
    });

    it('rejects expired previousSecret and stale replay timestamps', () => {
      const rawBody = JSON.stringify(buildValidPayload());
      const expiredKeySig = signPayload({
        secret: PREVIOUS_SECRET,
        rawBody,
        timestamp: NOW_SECONDS,
      });

      const expiredSlot = verifyHmacSignature({
        rawBody,
        signatureHeader: expiredKeySig,
        timestampHeader: String(NOW_SECONDS),
        secrets: {
          currentSecret: CURRENT_SECRET,
          previousSecret: PREVIOUS_SECRET,
          previousSecretExpiresAt: new Date((NOW_SECONDS - 1) * 1000),
        },
        nowSeconds: NOW_SECONDS,
      });
      expect(expiredSlot).toMatchObject({
        valid: false,
        internalReason: 'signature_mismatch',
      });

      const oldTs = NOW_SECONDS - 600;
      const replaySig = signPayload({
        secret: CURRENT_SECRET,
        rawBody,
        timestamp: oldTs,
      });
      const replayCheck = verifyHmacSignature({
        rawBody,
        signatureHeader: replaySig,
        timestampHeader: String(oldTs),
        secrets: { currentSecret: CURRENT_SECRET },
        toleranceSeconds: 300,
        nowSeconds: NOW_SECONDS,
      });
      expect(replayCheck).toMatchObject({
        valid: false,
        internalReason: 'timestamp_outside_tolerance',
      });
    });

    it('returns generic 401 without leaking internal reason when route rejects expired secret', async () => {
      vi.stubEnv(
        'GENERIC_WEBHOOK_PREVIOUS_EXPIRES_AT',
        new Date((NOW_SECONDS - 60) * 1000).toISOString()
      );

      const payload = buildValidPayload();
      const rawBody = JSON.stringify(payload);
      const req = makeWebhookRequest({
        rawBody,
        signature: signPayload({
          secret: PREVIOUS_SECRET,
          rawBody,
          timestamp: NOW_SECONDS,
          prefix: true,
        }),
        timestamp: NOW_SECONDS,
        eventId: payload.event_id,
      });

      const res = await callPost(req);
      const text = await res.text();

      expect(res.status).toBe(401);
      expect(JSON.parse(text)).toEqual({ error: 'Unauthorized' });
      expect(text).not.toContain('signature_mismatch');
    });

    it('returns generic 401 when tenant secret is missing or tenantId is not a UUID', async () => {
      vi.stubEnv('GENERIC_WEBHOOK_SECRET', '');
      const payload = buildValidPayload();

      const unknownTenantRes = await callPost(
        makeSignedRequest({ payload, tenantId: UNKNOWN_TENANT_ID }),
        UNKNOWN_TENANT_ID
      );
      expect(unknownTenantRes.status).toBe(401);
      expect(await unknownTenantRes.json()).toEqual({ error: 'Unauthorized' });

      const invalidUuidRes = await callPost(
        makeSignedRequest({ payload, tenantId: 'not-a-uuid' }),
        'not-a-uuid'
      );
      expect(invalidUuidRes.status).toBe(401);
      expect(await invalidUuidRes.json()).toEqual({ error: 'Unauthorized' });
    });
  });

  describe('per-tenant secret resolver caching, coalescing, and rotation expiry', () => {
    it('caches secrets within TTL and re-fetches after expiry or invalidation', async () => {
      let currentClockMs = NOW_SECONDS * 1000;
      let secretValue = 'whsec_v1';
      const loadFromSupabase = vi.fn(async (): Promise<TenantSecretRow | null> => ({
        current_secret: secretValue,
        previous_secret: null,
        previous_secret_expires_at: null,
      }));

      const resolver = createTenantSecretResolver(
        () => {
          throw new Error('supabaseFactory should not be called when loadFromSupabase is provided');
        },
        {
          ttlMs: 30_000,
          nowMs: () => currentClockMs,
          loadFromSupabase,
        }
      );

      const first = await resolver(TENANT_ID);
      currentClockMs += 15_000;
      secretValue = 'whsec_v2';
      const cached = await resolver(TENANT_ID);

      expect(first?.currentSecret).toBe('whsec_v1');
      expect(cached?.currentSecret).toBe('whsec_v1');
      expect(loadFromSupabase).toHaveBeenCalledTimes(1);

      invalidateTenantSecretCache(TENANT_ID);
      const afterInvalidation = await resolver(TENANT_ID);
      expect(afterInvalidation?.currentSecret).toBe('whsec_v2');
      expect(loadFromSupabase).toHaveBeenCalledTimes(2);

      currentClockMs += 30_001;
      secretValue = 'whsec_v3';
      const afterTtl = await resolver(TENANT_ID);
      expect(afterTtl?.currentSecret).toBe('whsec_v3');
      expect(loadFromSupabase).toHaveBeenCalledTimes(3);
    });

    it('coalesces concurrent lookups for the same tenantId', async () => {
      let resolveRow!: (value: TenantSecretRow | null) => void;

      const loadFromSupabase = vi.fn(
        (_tenantId: string): Promise<TenantSecretRow | null> =>
          new Promise<TenantSecretRow | null>((resolve) => {
            resolveRow = resolve;
          })
      );

      const resolver = createTenantSecretResolver(
        () => {
          throw new Error('supabaseFactory should not be called when loadFromSupabase is provided');
        },
        {
          ttlMs: 30_000,
          nowMs: () => NOW_SECONDS * 1000,
          loadFromSupabase,
        }
      );

      const [p1, p2, p3] = [resolver(TENANT_ID), resolver(TENANT_ID), resolver(TENANT_ID)];
      expect(loadFromSupabase).toHaveBeenCalledTimes(1);

      resolveRow({
        current_secret: 'whsec_coalesced',
        previous_secret: 'whsec_old',
        previous_secret_expires_at: new Date((NOW_SECONDS + 300) * 1000).toISOString(),
      });

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1?.currentSecret).toBe('whsec_coalesced');
      expect(r2).toEqual(r1);
      expect(r3).toEqual(r1);
    });

    it('strips expired previousSecret on both initial resolution and cached reads', async () => {
      let currentClockMs = NOW_SECONDS * 1000;
      const expiresAtIso = new Date((NOW_SECONDS + 10) * 1000).toISOString();

      const resolver = createTenantSecretResolver(
        () => {
          throw new Error('supabaseFactory should not be called when loadFromSupabase is provided');
        },
        {
          ttlMs: 60_000,
          nowMs: () => currentClockMs,
          loadFromSupabase: async () => ({
            current_secret: CURRENT_SECRET,
            previous_secret: PREVIOUS_SECRET,
            previous_secret_expires_at: expiresAtIso,
          }),
        }
      );

      const activeRotation = await resolver(TENANT_ID);
      expect(activeRotation?.previousSecret).toBe(PREVIOUS_SECRET);

      currentClockMs += 15_000;
      const afterRotationExpiry = await resolver(TENANT_ID);
      expect(afterRotationExpiry?.currentSecret).toBe(CURRENT_SECRET);
      expect(afterRotationExpiry?.previousSecret).toBeNull();
      expect(afterRotationExpiry?.previousSecretExpiresAt).toBeNull();
    });
  });

  describe('schema, content-type, and body-size guards', () => {
    it.each([
      'https://billing.clientdomain.co.za/update-card?token=abc',
      'https://checkout.example.com/retry',
    ])('accepts valid https recovery URL: %s', (url) => {
      const parsed = genericWebhookSchema.safeParse(
        buildValidPayload({ recovery: { hosted_update_url: url } })
      );
      expect(parsed.success).toBe(true);
    });

    it.each([
      'http://billing.clientdomain.co.za/update-card',
      'javascript:alert(1)',
      'not-a-url',
    ])('rejects non-https or invalid recovery URL: %s', (badUrl) => {
      const parsed = genericWebhookSchema.safeParse(
        buildValidPayload({ recovery: { hosted_update_url: badUrl } })
      );
      expect(parsed.success).toBe(false);
    });

    it.each(['text/plain', 'application/x-www-form-urlencoded', ''])(
      'returns 415 for unsupported content-type %j',
      async (badType) => {
        const req = makeWebhookRequest({
          rawBody: '{}',
          signature: `sha256=${'a'.repeat(64)}`,
          timestamp: NOW_SECONDS,
          contentType: badType,
        });

        const res = await callPost(req);
        expect(res.status).toBe(415);
        expect(await res.json()).toEqual({ error: 'Unsupported Media Type' });
      }
    );

    it('accepts application/json with charset parameters', async () => {
      const payload = buildValidPayload({ event_id: 'evt_charset_01' });
      const res = await callPost(
        makeSignedRequest({ payload, contentType: 'application/json; charset=utf-8' })
      );
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({
        status: 'accepted',
        event_id: payload.event_id,
      });
    });

    it('returns 413 for oversized content-length and oversized streams', async () => {
      const headerLimitedRes = await callPost(
        makeWebhookRequest({
          rawBody: '{}',
          signature: `sha256=${'a'.repeat(64)}`,
          timestamp: NOW_SECONDS,
          contentLength: MAX_WEBHOOK_BODY_BYTES + 1,
        })
      );
      expect(headerLimitedRes.status).toBe(413);
      expect(await headerLimitedRes.json()).toEqual({ error: 'Payload too large' });

      const streamLimitedRes = await callPost(
        makeWebhookRequest({
          rawBody: createOversizedStream(),
          signature: `sha256=${'b'.repeat(64)}`,
          timestamp: NOW_SECONDS,
        })
      );
      expect(streamLimitedRes.status).toBe(413);
      expect(await streamLimitedRes.json()).toEqual({ error: 'Payload too large' });
    });

    it('returns 400 for malformed JSON and 422 for schema violations', async () => {
      const badJsonBody = '{not-json';
      const badJsonRes = await callPost(
        makeWebhookRequest({
          rawBody: badJsonBody,
          signature: signPayload({
            secret: CURRENT_SECRET,
            rawBody: badJsonBody,
            timestamp: NOW_SECONDS,
            prefix: true,
          }),
          timestamp: NOW_SECONDS,
        })
      );
      expect(badJsonRes.status).toBe(400);

      const invalidSchemaBody = JSON.stringify({ event_id: 'evt_bad_shape' });
      const invalidSchemaRes = await callPost(
        makeWebhookRequest({
          rawBody: invalidSchemaBody,
          signature: signPayload({
            secret: CURRENT_SECRET,
            rawBody: invalidSchemaBody,
            timestamp: NOW_SECONDS,
            prefix: true,
          }),
          timestamp: NOW_SECONDS,
        })
      );
      expect(invalidSchemaRes.status).toBe(422);
    });
  });

  describe('idempotency & out-of-order guards', () => {
    it('enforces 202 on first event and 200 duplicate_ignored on replay', async () => {
      const seen = new Set<string>();
      const enqueue = vi.fn(async (_tenantId: string, _payload: unknown) => undefined);

      async function ingest(req: NextRequest) {
        const rawBody = await req.text();
        const eventId = req.headers.get('x-webhook-event-id');
        const sig = verifyHmacSignature({
          rawBody,
          signatureHeader: req.headers.get('x-webhook-signature'),
          timestampHeader: req.headers.get('x-webhook-timestamp'),
          eventIdHeader: eventId,
          secrets: { currentSecret: CURRENT_SECRET },
          nowSeconds: NOW_SECONDS,
        });
        if (!sig.valid) return new Response(null, { status: 401 });

        const parsed = genericWebhookSchema.safeParse(JSON.parse(rawBody));
        if (!parsed.success) return new Response(null, { status: 422 });

        const key = `${TENANT_ID}:${parsed.data.event_id}`;
        if (seen.has(key)) {
          return Response.json(
            { status: 'duplicate_ignored', event_id: parsed.data.event_id },
            { status: 200 }
          );
        }

        seen.add(key);
        await enqueue(TENANT_ID, parsed.data);
        return Response.json(
          { status: 'accepted', event_id: parsed.data.event_id },
          { status: 202 }
        );
      }

      const payload = buildValidPayload({ event_id: 'evt_dup_999' });
      const first = await ingest(makeSignedRequest({ payload }));
      const second = await ingest(makeSignedRequest({ payload }));

      expect(first.status).toBe(202);
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({
        status: 'duplicate_ignored',
        event_id: 'evt_dup_999',
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it('returns 200 duplicate_ignored when persistAndEnqueueEvent reports a 23505 duplicate', async () => {
      const payload = buildValidPayload({ event_id: 'evt_23505_dup' });
      const deps: WebhookIngestDeps = {
        getTenantSecrets: async () => ({ currentSecret: CURRENT_SECRET }),
        persistAndEnqueueEvent: async () => 'duplicate',
      };

      const res = await handleGenericWebhookPost(
        makeSignedRequest({ payload }),
        { params: Promise.resolve({ tenantId: TENANT_ID }) },
        deps
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        status: 'duplicate_ignored',
        event_id: 'evt_23505_dup',
      });
    });

    it('returns 200 duplicate_ignored when ingest_webhook_event RPC reports inserted: false', async () => {
      supabaseRpcMock.mockResolvedValueOnce({
        data: [{ inserted: false, webhook_event_id: null, outbox_job_id: null }],
        error: null,
      });

      const payload = buildValidPayload({ event_id: 'evt_rpc_dup' });
      const res = await callPost(makeSignedRequest({ payload }));

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        status: 'duplicate_ignored',
        event_id: 'evt_rpc_dup',
      });
    });

    it('returns 200 duplicate_ignored when ingest_webhook_event RPC hits 23505 via defaultDeps', async () => {
      supabaseRpcMock.mockResolvedValueOnce({
        data: null,
        error: { code: '23505', message: 'duplicate key value violates unique constraint' },
      });

      const payload = buildValidPayload({ event_id: 'evt_pg_23505' });
      const res = await callPost(makeSignedRequest({ payload }));

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        status: 'duplicate_ignored',
        event_id: 'evt_pg_23505',
      });
    });

    it('ignores delayed payment.failed after newer payment.succeeded and equal-timestamp ties', () => {
      const succeeded = {
        eventType: 'payment.succeeded' as const,
        occurredAt: '2026-12-20T00:15:00Z',
        sequence: 2,
      };
      const delayedFailure = {
        eventType: 'payment.failed' as const,
        occurredAt: '2026-12-20T00:05:00Z',
        sequence: 1,
      };

      const afterSuccess = resolveDunningTransition('past_due', null, succeeded);
      expect(afterSuccess).toEqual({
        accept: true,
        nextStatus: 'healthy',
        reason: 'applied',
      });

      expect(
        resolveDunningTransition(afterSuccess.nextStatus, succeeded, delayedFailure)
      ).toEqual({
        accept: false,
        nextStatus: 'healthy',
        reason: 'stale_sequence',
      });

      const tie = '2026-12-20T00:10:00Z';
      expect(
        resolveDunningTransition(
          'healthy',
          { eventType: 'payment.succeeded', occurredAt: tie },
          { eventType: 'payment.failed', occurredAt: tie }
        )
      ).toEqual({
        accept: false,
        nextStatus: 'healthy',
        reason: 'tie_breaker_protected',
      });
    });
  });
});