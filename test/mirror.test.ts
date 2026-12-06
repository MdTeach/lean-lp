import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MAX_SQRT_RATIO, MIN_SQRT_RATIO } from '../src/lib/clmm/math';
import { QUOTER_ABI, quoteBuy, quoteSell } from '../src/lib/hedera/mirror';
import { testMarket } from './fixtures';

const m = { ...testMarket(true), mirrorUrl: 'https://mirror.test' };
const encode = (fn: 'quoteExactInput' | 'quoteExactOutput', amount: bigint, after: bigint) =>
  QUOTER_ABI.encodeFunctionResult(fn, [amount, [after], [1], 100000]);
const respond = (status: number, body: unknown) =>
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

afterEach(() => vi.unstubAllGlobals());

describe('QuoterV2 over the mirror node', () => {
  it('a full fill is ok', async () => {
    respond(200, { result: encode('quoteExactInput', 495_000_000n, 2n ** 96n) });
    expect(await quoteSell(m, 1n)).toEqual({ kind: 'ok', amount: 495_000_000n });
  });
  it('a revert is a no-fill (the market fails), not an outage', async () => {
    respond(400, { _status: { messages: [{ message: 'CONTRACT_REVERT_EXECUTED', detail: 'Unexpected error' }] } });
    expect((await quoteBuy(m, 1n)).kind).toBe('no-fill');
  });
  it('an exact-input quote that stops at the price limit is a partial fill, so a no-fill', async () => {
    respond(200, { result: encode('quoteExactInput', 1n, MIN_SQRT_RATIO + 1n) });
    expect((await quoteSell(m, 1n)).kind).toBe('no-fill');
    respond(200, { result: encode('quoteExactInput', 1n, MAX_SQRT_RATIO - 1n) });
    expect((await quoteSell(m, 1n)).kind).toBe('no-fill');
  });
  it('a bad request is unavailable, not a pass or a market fail', async () => {
    respond(400, { _status: { messages: [{ message: 'Bad request', detail: 'invalid data' }] } });
    expect((await quoteSell(m, 1n)).kind).toBe('unavailable');
  });
  it('sends the path base -> fee -> quote for both directions', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ result: encode('quoteExactOutput', 5n, 2n ** 96n) }), { status: 200 }));
    vi.stubGlobal('fetch', f);
    await quoteBuy(m, 7n);
    const body = JSON.parse((f.mock.calls[0] as any)[1].body);
    const [path, qty] = QUOTER_ABI.decodeFunctionData('quoteExactOutput', body.data);
    expect(path).toBe(ethers.solidityPacked(['address', 'uint24', 'address'], [m.base.evm, 1500, m.quote.evm]).toLowerCase());
    expect(qty).toBe(7n);
  });
});
