import { listEvidence } from '@/lib/agent/evidence';
import { json, rateLimited } from '@/lib/server';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  if (rateLimited(req, 30, 'evidence')) return json({ error: 'Too many requests. Try again in a minute.' }, 429);
  return json(listEvidence());
}
