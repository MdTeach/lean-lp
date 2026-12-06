import path from 'node:path';
import { saveEvidence } from '@/lib/agent/evidence';
import { ROOT } from '@/lib/config';
import { authorized, briefFromBody, execute, executionStatus, json, rateLimited, readJson } from '@/lib/server';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function GET() {
  return json(executionStatus());
}

/** Spends from the operator wallet. Needs EXECUTE_ENABLED, an operator key and the ADMIN_TOKEN bearer. */
export async function POST(req: Request) {
  const status = executionStatus();
  if (!status.enabled) return json({ error: 'Execution is disabled on this server.', reasons: status.reasons }, 403);
  // Counted before the token check, so the token cannot be guessed at full speed.
  if (rateLimited(req, 5, 'execute')) return json({ error: 'Too many requests. Try again in a minute.' }, 429);
  if (!authorized(req)) return json({ error: 'Missing or wrong admin token.' }, 401);
  const brief = briefFromBody(await readJson(req));
  if ('error' in brief) return json(brief, 400);
  try {
    const ev = await execute(brief);
    let saved: string | null = null;
    try {
      saved = path.relative(ROOT, saveEvidence(ev));
    } catch {
      /* read-only filesystem (hosted): the caller gets the JSON to commit */
    }
    return json({ evidence: ev, saved });
  } catch (e) {
    return json({ error: (e as Error).message }, 409);
  }
}
