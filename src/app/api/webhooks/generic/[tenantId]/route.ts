import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { NextRequest, NextResponse } from 'next/server';
import {
  formatWebhookValidationError,
  genericWebhookSchema,
  MAX_WEBHOOK_BODY_BYTES,
  verifyHmacSignature,
  type GenericWebhookPayload,
  type TenantWebhookSecrets,
} from '../../schema';
import { createTenantSecretResolver } from '../secrets';

export const runtime = 'nodejs';

const WEBHOOK_TOLERANCE_SECONDS = 300;
const PG_UNIQUE_VIOLATION = '23505';
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class PayloadTooLargeError extends Error {
  constructor() {
    super('Payload too large');
  }
}

class InvalidUtf8Error extends Error {
  constructor() {
    super('Invalid UTF-8 body');
  }
}

export type PersistEventResult = 'inserted' | 'duplicate';

export interface WebhookIngestDeps {
  getTenantSecrets: (tenantId: string) => Promise<TenantWebhookSecrets | null>;
  hasProcessedEvent?: (tenantId: string, eventId: string) => Promise<boolean>;
  persistAndEnqueueEvent: (
    tenantId: string,
    payload: GenericWebhookPayload
  ) => Promise<PersistEventResult | void>;
}

interface IngestWebhookRpcRow {
  inserted: boolean;
  webhook_event_id: string | null;
  outbox_job_id: string | null;
}

function getPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const record = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof record.code === 'string') return record.code;
  if (record.cause && typeof record.cause.code === 'string') return record.cause.code;
  return undefined;
}

function createServiceSupabaseClient(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceKey) {
    throw new Error('Missing Supabase URL or SUPABASE_SERVICE_ROLE_KEY');
  }

  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

const resolveTenantSecrets = createTenantSecretResolver(createServiceSupabaseClient, {
  allowEnvFallback: process.env.ALLOW_ENV_WEBHOOK_SECRET_FALLBACK !== 'false',
});

async function persistAndEnqueueEventWithRpc(
  supabase: SupabaseClient,
  tenantId: string,
  payload: GenericWebhookPayload
): Promise<PersistEventResult> {
  const { data, error } = await supabase.rpc('ingest_webhook_event', {
    p_tenant_id: tenantId,
    p_event_id: payload.event_id,
    p_event_type: payload.event_type,
    p_occurred_at: payload.occurred_at,
    p_payload: payload,
  });

  if (error) {
    if (error.code === PG_UNIQUE_VIOLATION || getPgErrorCode(error) === PG_UNIQUE_VIOLATION) {
      return 'duplicate';
    }
    throw new Error(`Failed to persist and enqueue webhook event: ${error.message}`);
  }

  const row = Array.isArray(data)
    ? (data[0] as IngestWebhookRpcRow | undefined)
    : (data as IngestWebhookRpcRow | null);

  if (!row) {
    throw new Error('ingest_webhook_event returned no row');
  }

  return row.inserted ? 'inserted' : 'duplicate';
}

async function readRawBodyWithLimit(req: NextRequest, maxBytes: number): Promise<string> {
  const contentLength = req.headers.get('content-length');
  if (contentLength) {
    const declaredBytes = Number(contentLength);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw new PayloadTooLargeError();
    }
  }

  if (!req.body) {
    return '';
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new PayloadTooLargeError();
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(merged);
  } catch {
    throw new InvalidUtf8Error();
  }
}

const defaultDeps: WebhookIngestDeps = {
  getTenantSecrets: resolveTenantSecrets,

  async hasProcessedEvent(tenantId: string, eventId: string): Promise<boolean> {
    const supabase = createServiceSupabaseClient();
    const { data, error } = await supabase
      .from('webhook_events')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('event_id', eventId)
      .maybeSingle();

    if (error) {
      throw new Error(`Idempotency lookup failed: ${error.message}`);
    }
    return Boolean(data);
  },

  async persistAndEnqueueEvent(
    tenantId: string,
    payload: GenericWebhookPayload
  ): Promise<PersistEventResult> {
    const supabase = createServiceSupabaseClient();
    return persistAndEnqueueEventWithRpc(supabase, tenantId, payload);
  },
};

export async function handleGenericWebhookPost(
  req: NextRequest,
  context: { params: Promise<{ tenantId: string }> },
  deps: WebhookIngestDeps = defaultDeps
) {
  const { tenantId } = await context.params;
  const normalizedTenantId = tenantId.trim();
  if (!normalizedTenantId || !UUID_REGEX.test(normalizedTenantId)) {
    // Generic 401 prevents tenant-existence and UUID-format probing
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const contentType = req.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return NextResponse.json({ error: 'Unsupported Media Type' }, { status: 415 });
  }

  let rawBody: string;
  try {
    rawBody = await readRawBodyWithLimit(req, MAX_WEBHOOK_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
    }
    if (err instanceof InvalidUtf8Error) {
      return NextResponse.json({ error: 'Invalid UTF-8 payload' }, { status: 400 });
    }
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const secrets = await deps.getTenantSecrets(normalizedTenantId);
  if (!secrets) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const signatureCheck = verifyHmacSignature({
    rawBody,
    signatureHeader: req.headers.get('x-webhook-signature'),
    timestampHeader: req.headers.get('x-webhook-timestamp'),
    eventIdHeader: req.headers.get('x-webhook-event-id'),
    secrets,
    toleranceSeconds: WEBHOOK_TOLERANCE_SECONDS,
    nowSeconds,
  });

  if (!signatureCheck.valid) {
    console.warn('Webhook signature rejected', {
      tenantId: normalizedTenantId,
      reason: signatureCheck.internalReason,
    });
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let jsonBody: unknown;
  try {
    jsonBody = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
  }

  const parsed = genericWebhookSchema.safeParse(jsonBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: 'Schema validation failed',
        issues: formatWebhookValidationError(parsed.error),
      },
      { status: 422 }
    );
  }

  const payload = parsed.data;

  if (
    deps.hasProcessedEvent &&
    (await deps.hasProcessedEvent(normalizedTenantId, payload.event_id))
  ) {
    return NextResponse.json(
      { status: 'duplicate_ignored', event_id: payload.event_id },
      { status: 200 }
    );
  }

  const persistResult = await deps.persistAndEnqueueEvent(normalizedTenantId, payload);
  if (persistResult === 'duplicate') {
    return NextResponse.json(
      { status: 'duplicate_ignored', event_id: payload.event_id },
      { status: 200 }
    );
  }

  return NextResponse.json(
    { status: 'accepted', event_id: payload.event_id },
    { status: 202 }
  );
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ tenantId: string }> }
) {
  return handleGenericWebhookPost(req, context, defaultDeps);
}