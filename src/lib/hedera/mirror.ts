import { ethers } from 'ethers';
import { MAX_SQRT_RATIO, MIN_SQRT_RATIO } from '../clmm/math';
import type { PoolState } from '../clmm/pool';
import { idToEvm, toEvm, type MarketConfig } from '../config';

const POOL_ABI = new ethers.Interface([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)',
  'function liquidity() view returns (uint128)',
  'function fee() view returns (uint24)',
  'function tickSpacing() view returns (int24)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function tickBitmap(int16) view returns (uint256)',
  'function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet, uint256, uint256, int56, uint160, uint32, bool initialized)',
]);

export const QUOTER_ABI = new ethers.Interface([
  'function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)',
  'function quoteExactOutput(bytes path, uint256 amountOut) returns (uint256 amountIn, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)',
]);

export const FACTORY_ABI = new ethers.Interface([
  'function getPool(address, address, uint24) view returns (address)',
  'function mintFee() view returns (uint256)',
  'function poolCreateFee() view returns (uint256)',
]);

export class MirrorError extends Error {}
/** The call reached the EVM and reverted (for QuoterV2: the pool cannot fill the order). */
export class RevertError extends MirrorError {}

// The public mirror node throttles bursts and drops the odd connection, so every request goes through a
// small concurrency gate and retries transient failures (network errors, 429, 5xx) with backoff.
const MAX_CONCURRENT = 6;
let active = 0;
const waiting: (() => void)[] = [];
async function gated<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT) await new Promise<void>((r) => waiting.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

async function fetchRetry(url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const r = await gated(() => fetch(url, { ...init, cache: 'no-store', signal: AbortSignal.timeout(15_000) })).catch((e: Error) => e);
    const transient = r instanceof Error || r.status === 429 || r.status >= 500;
    if (!transient || attempt >= 4) {
      if (r instanceof Error) throw new MirrorError(`mirror node unreachable: ${r.message}`);
      return r;
    }
    await new Promise((res) => setTimeout(res, 500 * 2 ** attempt));
  }
}

export async function mirrorGet<T = any>(base: string, p: string): Promise<T> {
  const r = await fetchRetry(base + p);
  if (!r.ok) throw new MirrorError(`mirror GET ${p} -> ${r.status}`);
  return r.json() as Promise<T>;
}

/** eth_call through the mirror node; returns raw hex, or throws with the revert detail. */
export async function mirrorCall(base: string, to: string, data: string): Promise<string> {
  const r = await fetchRetry(base + '/api/v1/contracts/call', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ block: 'latest', data, to, estimate: false }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (r.ok && typeof j.result === 'string') return j.result;
  const msg = j?._status?.messages?.[0];
  if (r.status === 400 && msg?.message === 'CONTRACT_REVERT_EXECUTED') throw new RevertError(`contract call reverted: ${msg?.detail || msg.message}`);
  throw new MirrorError(`mirror contract call failed: HTTP ${r.status} ${msg?.message ?? ''}`.trim());
}

/** A read-only eth_call. Throws RevertError when the EVM reverted, MirrorError when there was no answer. */
export type Caller = (to: string, data: string) => Promise<string>;

/** eth_call over JSON-RPC (a local anvil chain). */
export const rpcCaller =
  (rpcUrl: string): Caller =>
  async (to, data) => {
    const r = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }),
      cache: 'no-store',
    }).catch((e: Error) => {
      throw new MirrorError(`RPC unreachable at ${rpcUrl}: ${e.message}`);
    });
    const j: any = await r.json().catch(() => ({}));
    if (typeof j.result === 'string') return j.result;
    if (j.error && (j.error.code === 3 || /revert/i.test(j.error.message ?? ''))) throw new RevertError(`contract call reverted: ${j.error.message}`);
    throw new MirrorError(`RPC eth_call failed: ${j.error?.message ?? r.status}`);
  };

export const mirrorCaller =
  (base: string): Caller =>
  (to, data) =>
    mirrorCall(base, to, data);

export const callerFor = (m: MarketConfig): Caller => (m.network === 'local' ? rpcCaller(m.rpcUrl!) : mirrorCaller(m.mirrorUrl));

async function call(c: Caller, to: string, iface: ethers.Interface, fn: string, args: unknown[] = []) {
  return iface.decodeFunctionResult(fn, await c(to, iface.encodeFunctionData(fn, args)));
}

export interface PoolSnapshot extends PoolState {
  token0: string;
  token1: string;
  blockNote: string;
}

/** Reads slot0, active liquidity and every initialized tick within `wordRadius` bitmap words of the price. */
export async function readPool(base: Caller, poolEvm: string, wordRadius = 2): Promise<PoolSnapshot> {
  const [slot0, liq, fee, spacing, t0, t1] = await Promise.all([
    call(base, poolEvm, POOL_ABI, 'slot0'),
    call(base, poolEvm, POOL_ABI, 'liquidity'),
    call(base, poolEvm, POOL_ABI, 'fee'),
    call(base, poolEvm, POOL_ABI, 'tickSpacing'),
    call(base, poolEvm, POOL_ABI, 'token0'),
    call(base, poolEvm, POOL_ABI, 'token1'),
  ]);
  const tick = Number(slot0[1]);
  const tickSpacing = Number(spacing[0]);
  const word = Math.floor(Math.floor(tick / tickSpacing) / 256);
  const words: number[] = [];
  for (let w = word - wordRadius; w <= word + wordRadius; w++) words.push(w);
  const bitmaps = await Promise.all(words.map((w) => call(base, poolEvm, POOL_ABI, 'tickBitmap', [w])));

  const initialized: number[] = [];
  words.forEach((w, i) => {
    let bits = BigInt(bitmaps[i][0]);
    for (let b = 0; bits > 0n; b++, bits >>= 1n) if (bits & 1n) initialized.push((w * 256 + b) * tickSpacing);
  });
  const nets = await Promise.all(initialized.map((t) => call(base, poolEvm, POOL_ABI, 'ticks', [t])));
  const ticks = new Map<number, bigint>();
  initialized.forEach((t, i) => ticks.set(t, BigInt(nets[i][1])));

  return {
    sqrtPriceX96: BigInt(slot0[0]),
    tick,
    liquidity: BigInt(liq[0]),
    feePips: Number(fee[0]),
    tickSpacing,
    ticks,
    token0: String(t0[0]).toLowerCase(),
    token1: String(t1[0]).toLowerCase(),
    blockNote: `latest @ ${new Date().toISOString()}`,
  };
}

export interface OnchainQuote {
  /** ok: a full fill was quoted. no-fill: the pool cannot fill the whole quantity. unavailable: no answer. */
  kind: 'ok' | 'no-fill' | 'unavailable';
  amount: bigint | null; // quote token paid (buy) or received (sell), smallest unit
  error?: string;
}

const path2 = (a: string, fee: number, b: string) => ethers.solidityPacked(['address', 'uint24', 'address'], [a, fee, b]);

async function quote(m: MarketConfig, fn: 'quoteExactInput' | 'quoteExactOutput', qty: bigint): Promise<OnchainQuote> {
  try {
    const data = QUOTER_ABI.encodeFunctionData(fn, [path2(m.base.evm, m.pool.feePips, m.quote.evm), qty]);
    const res = QUOTER_ABI.decodeFunctionResult(fn, await callerFor(m)(toEvm(m.contracts.quoter), data));
    // Exact input does not revert when liquidity runs out: it stops at the price limit and quotes a partial fill.
    const after = BigInt(res[1][0]);
    if (after === MIN_SQRT_RATIO + 1n || after === MAX_SQRT_RATIO - 1n)
      return { kind: 'no-fill', amount: null, error: 'pool ran out of liquidity before filling the quantity' };
    return { kind: 'ok', amount: BigInt(res[0]) };
  } catch (e) {
    if (e instanceof RevertError) return { kind: 'no-fill', amount: null, error: 'pool cannot fill the quantity (QuoterV2 reverted)' };
    return { kind: 'unavailable', amount: null, error: (e as Error).message };
  }
}

/** Buy: pay quote token to receive exactly `qty` base. quoteExactOutput takes the path reversed (out first). */
export const quoteBuy = (m: MarketConfig, qty: bigint) => quote(m, 'quoteExactOutput', qty);
/** Sell: give exactly `qty` base, receive quote token. */
export const quoteSell = (m: MarketConfig, qty: bigint) => quote(m, 'quoteExactInput', qty);

export async function factoryFeesTinycent(m: MarketConfig) {
  const f = idToEvm(m.contracts.factory);
  const c = mirrorCaller(m.mirrorUrl);
  const [mint, create] = await Promise.all([call(c, f, FACTORY_ABI, 'mintFee'), call(c, f, FACTORY_ABI, 'poolCreateFee')]);
  return { mintFee: BigInt(mint[0]), poolCreateFee: BigInt(create[0]) };
}

/** Converts tinycents (1e-8 US cent) to tinybars with the mirror node's current exchange rate. */
export async function tinycentToTinybar(mirrorUrl: string, tinycent: bigint): Promise<bigint> {
  const r = await mirrorGet<any>(mirrorUrl, '/api/v1/network/exchangerate');
  const { cent_equivalent, hbar_equivalent } = r.current_rate;
  return (tinycent * BigInt(hbar_equivalent) + BigInt(cent_equivalent) - 1n) / BigInt(cent_equivalent);
}

export interface TxStatus {
  found: boolean;
  result?: string;
  consensusTimestamp?: string;
  name?: string;
}

/** Looks a transaction up on the public mirror node (id form 0.0.x-sss-nnn or 0.0.x@sss.nnn). */
export async function txStatus(mirrorUrl: string, txId: string): Promise<TxStatus> {
  const id = txId.includes('@') ? txId.replace('@', '-').replace(/\.(\d+)$/, '-$1') : txId;
  try {
    const r = await mirrorGet<any>(mirrorUrl, `/api/v1/transactions/${id}`);
    const t = r.transactions?.[0];
    if (!t) return { found: false };
    return { found: true, result: t.result, consensusTimestamp: t.consensus_timestamp, name: t.name };
  } catch {
    return { found: false };
  }
}
