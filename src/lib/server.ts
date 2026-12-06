import 'server-only';
import crypto from 'node:crypto';
import { runBrief } from './agent/agent';
import { MAX_BRIEF_CHARS, parseBrief, validateBrief, type Brief } from './agent/brief';
import type { RunEvidence } from './agent/evidence';
import { loadMarket } from './config';
import { mirrorChain } from './hedera/chain';
import { executorFor, hasHederaKey } from './executors';

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

const FIELDS = ['budgetUsd', 'notionalUsd', 'toleranceBps'] as const;

/** Marks a body that was not JSON; a symbol so no client-sent body can look like it. */
export const BAD_JSON = Symbol('bad-json');

/** Reads a JSON request body, telling a malformed one apart from an empty one. */
export async function readJson(req: Request): Promise<unknown> {
  const raw = await req.text();
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return BAD_JSON;
  }
}

/** Accepts either a plain-English brief ({ text }) or all three explicit numeric fields, never both. */
export function briefFromBody(body: any): Brief | { error: string } {
  if (body === BAD_JSON) return { error: 'The request body must be JSON.' };
  const fields = FIELDS.filter((f) => body?.[f] !== undefined);
  if (body?.text !== undefined) {
    if (fields.length) return { error: 'Send either text or the explicit fields, not both.' };
    if (typeof body.text !== 'string') return { error: 'text must be a string.' };
    if (body.text.length > MAX_BRIEF_CHARS) return { error: `Keep the brief under ${MAX_BRIEF_CHARS.toLocaleString('en-US')} characters.` };
    return parseBrief(body.text);
  }
  if (fields.length === 0) return { error: 'Send a brief: { "text": "Use at most $10,000 ..." } or budgetUsd, notionalUsd and toleranceBps.' };
  const bad = FIELDS.find((f) => typeof body[f] !== 'number' || !Number.isFinite(body[f]));
  if (bad) return { error: `${bad} must be a number.` };
  return validateBrief({ text: '', budgetUsd: body.budgetUsd, notionalUsd: body.notionalUsd, toleranceBps: body.toleranceBps });
}

const hits = new Map<string, number[]>();
const globalHits = new Map<string, number[]>();
const GLOBAL_PER_MINUTE: Record<string, number> = { public: 60, execute: 20 };

/**
 * Per-IP limit plus a per-instance global budget. The client IP header is only trustworthy behind a proxy that sets
 * it (Vercel does); the per-bucket global budget caps mirror-node load and admin-token guessing even when it is spoofed.
 */
export function rateLimited(req: Request, perMinute = 12, bucket = 'public') {
  const now = Date.now();
  const fresh = (ts: number[]) => ts.filter((t) => now - t < 60_000);
  const cap = GLOBAL_PER_MINUTE[bucket];
  const all = fresh(globalHits.get(bucket) ?? []);
  globalHits.set(bucket, all);
  if (cap !== undefined && all.length >= cap) return true;
  const ip = `${bucket}:${req.headers.get('x-real-ip') || req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'local'}`;
  if (hits.size > 5000) for (const [k, v] of hits) if (!fresh(v).length) hits.delete(k);
  const recent = fresh(hits.get(ip) ?? []);
  if (recent.length >= perMinute) return true;
  recent.push(now);
  hits.set(ip, recent);
  if (cap !== undefined) all.push(now);
  return false;
}

let liveCache: { at: number; ev: Promise<RunEvidence | null> } | null = null;
/** The default-brief live check is shared by every page view, so it is computed at most every 15 seconds. */
export function liveCheck(brief: Brief) {
  if (!liveCache || Date.now() - liveCache.at > 15_000) liveCache = { at: Date.now(), ev: dryRun(brief).catch(() => null) };
  return liveCache.ev;
}

export async function dryRun(brief: Brief) {
  const m = loadMarket();
  if (!m) return null;
  return runBrief(brief, m, mirrorChain(m), null, { execute: false });
}

export function executionStatus() {
  const m = loadMarket();
  const reasons: string[] = [];
  if (!m) reasons.push('no market configured (run npm run setup)');
  if (process.env.EXECUTE_ENABLED !== 'true') reasons.push('EXECUTE_ENABLED is not true');
  if (!process.env.ADMIN_TOKEN) reasons.push('ADMIN_TOKEN is not set');
  if (m?.network !== 'local' && !hasHederaKey()) reasons.push('no operator key on the server');
  return { enabled: reasons.length === 0, reasons };
}

/** Compares digests, so neither the token's bytes nor its length leak through timing. */
export function authorized(req: Request) {
  const token = process.env.ADMIN_TOKEN ?? '';
  if (!token) return false;
  const digest = (v: string) => crypto.createHash('sha256').update(v).digest();
  return crypto.timingSafeEqual(digest((req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '')), digest(token));
}

let running = false;
/** One execution at a time: two concurrent mints would invalidate each other's plan. */
export async function execute(brief: Brief) {
  if (running) throw new Error('Another execution is in progress.');
  running = true;
  try {
    const m = loadMarket()!;
    const executor = await executorFor(m);
    if (!executor) throw new Error('No signer available.');
    return await runBrief(brief, m, mirrorChain(m), executor, { execute: true, settleTimeoutMs: m.network === 'local' ? 5_000 : undefined });
  } finally {
    running = false;
  }
}
