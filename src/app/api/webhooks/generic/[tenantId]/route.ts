import { NextRequest } from 'next/server';
import { defaultDeps, handleGenericWebhookPost } from './handler';

export const runtime = 'nodejs';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ tenantId: string }> }
) {
  return handleGenericWebhookPost(req, context, defaultDeps);
}