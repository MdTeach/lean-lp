import { briefsFor, parseBrief, type Brief } from '@/lib/agent/brief';
import { loadMarket } from '@/lib/config';
import { briefFromBody, dryRun, json, liveCheck, rateLimited, readJson } from '@/lib/server';

export const dynamic = 'force-dynamic';

/** Read-only: plans against the live pool, never executes. Safe for public visitors. */
export async function POST(req: Request) {
  if (rateLimited(req)) return json({ error: 'Too many requests. Try again in a minute.' }, 429);
  const brief = briefFromBody(await readJson(req));
  if ('error' in brief) return json(brief, 400);
  const ev = await dryRun(brief);
  return ev ? json(ev) : json({ error: 'No market configured on this server yet.' }, 503);
}

/** Live check of the default brief. */
export async function GET() {
  const m = loadMarket();
  if (!m) return json({ error: 'No market configured on this server yet.' }, 503);
  const ev = await liveCheck(parseBrief(briefsFor(m).default) as Brief);
  return ev ? json(ev) : json({ error: 'The live check could not reach the mirror node. Try again shortly.' }, 503);
}
