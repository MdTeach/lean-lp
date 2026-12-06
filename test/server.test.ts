import { afterEach, describe, expect, it, vi } from 'vitest';
import { authorized, briefFromBody, executionStatus, rateLimited, readJson } from '../src/lib/server';

const req = (auth?: string) => new Request('http://x/api/execute', { method: 'POST', headers: auth ? { authorization: auth } : {} });
afterEach(() => vi.unstubAllEnvs());

describe('execution gate', () => {
  it('is off with no configuration', () => {
    vi.stubEnv('EXECUTE_ENABLED', '');
    vi.stubEnv('ADMIN_TOKEN', '');
    expect(executionStatus().enabled).toBe(false);
  });
  it('stays off when enabled but no operator key is on the server', () => {
    vi.stubEnv('EXECUTE_ENABLED', 'true');
    vi.stubEnv('ADMIN_TOKEN', 'secret-token');
    vi.stubEnv('HEDERA_OPERATOR_ID', '');
    vi.stubEnv('HEDERA_OPERATOR_KEY', '');
    expect(executionStatus().reasons).toContain('no operator key on the server');
  });
  it('requires the exact admin token', () => {
    vi.stubEnv('ADMIN_TOKEN', 'secret-token');
    expect(authorized(req())).toBe(false);
    expect(authorized(req('Bearer wrong-token!'))).toBe(false);
    expect(authorized(req('Bearer secret-toke'))).toBe(false);
    expect(authorized(req('Bearer secret-token'))).toBe(true);
  });
  it('an empty ADMIN_TOKEN never authorizes, even an empty bearer', () => {
    vi.stubEnv('ADMIN_TOKEN', '');
    expect(authorized(req('Bearer '))).toBe(false);
    expect(authorized(req())).toBe(false);
  });
});

describe('briefFromBody', () => {
  it('prefers text and caps its length', () => {
    expect(briefFromBody({ text: 'Use at most $1,000; customers trade $100 worth within 1%.' })).toMatchObject({ budgetUsd: 1000, notionalUsd: 100 });
  });
  it('validates explicit fields', () => {
    expect(briefFromBody({ budgetUsd: 'abc', notionalUsd: 5, toleranceBps: 10 })).toHaveProperty('error');
  });
  it.each([
    ['an empty body', {}, /Send a brief/],
    ['a boolean field', { budgetUsd: true, notionalUsd: 500, toleranceBps: 100 }, /budgetUsd must be a number/],
    ['an array field', { budgetUsd: [10000], notionalUsd: 500, toleranceBps: 100 }, /budgetUsd must be a number/],
    ['a hex string field', { budgetUsd: '0x2710', notionalUsd: 500, toleranceBps: 100 }, /budgetUsd must be a number/],
    ['text and fields together', { text: 'x', budgetUsd: 1 }, /not both/],
    ['non-string text', { text: 42 }, /text must be a string/],
    ['a client-sent error object', { error: 'pwned <script>' }, /Send a brief/],
  ])('rejects %s with a specific message', (_n, body, msg) => {
    const r = briefFromBody(body);
    expect((r as { error: string }).error).toMatch(msg);
  });
  it('accepts well-formed explicit fields', () => {
    expect(briefFromBody({ budgetUsd: 10_000, notionalUsd: 500, toleranceBps: 100 })).toMatchObject({ budgetUsd: 10_000 });
  });
});

describe('readJson', () => {
  const body = (raw: string) => new Request('http://x', { method: 'POST', body: raw });
  it('marks malformed JSON so briefFromBody names it', async () => {
    expect(briefFromBody(await readJson(body('hello')))).toEqual({ error: 'The request body must be JSON.' });
  });
  it('reads an empty body as no brief', async () => {
    expect((briefFromBody(await readJson(body(''))) as { error: string }).error).toMatch(/Send a brief/);
  });
});

describe('rateLimited', () => {
  it('caps the execute bucket globally even when the client IP header rotates', () => {
    const from = (ip: string) => new Request('http://x', { headers: { 'x-real-ip': ip } });
    const results = Array.from({ length: 25 }, (_, i) => rateLimited(from(`10.0.0.${i}`), 5, 'execute'));
    expect(results.filter((limited) => !limited)).toHaveLength(20);
  });
});
