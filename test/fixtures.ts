import { getAmountsForLiquidity, getLiquidityForAmounts, getSqrtRatioAtTick, getTickAtSqrtRatio } from '../src/lib/clmm/math';
import { simulateSwap, withPosition } from '../src/lib/clmm/pool';
import type { ChainReader, Executor, MintOrder } from '../src/lib/agent/agent';
import { sqrtPriceForBasePrice } from '../src/lib/agent/units';
import type { MarketConfig } from '../src/lib/config';
import type { PoolSnapshot } from '../src/lib/hedera/mirror';

export function testMarket(baseIsToken0: boolean, feePips = 1500): MarketConfig {
  const lo = '0x00000000000000000000000000000000000a0001';
  const hi = '0x00000000000000000000000000000000000a0002';
  return {
    network: 'testnet',
    mirrorUrl: 'memory://',
    hashscanUrl: 'memory://',
    referenceLabel: 'unit-test fixture',
    pool: { id: '0.0.1', evm: '0x0000000000000000000000000000000000000001', feePips },
    base: { id: '0.0.2', evm: baseIsToken0 ? lo : hi, symbol: 'DEPTH', decimals: 6, refUsd: 0.25 },
    quote: { id: '0.0.3', evm: baseIsToken0 ? hi : lo, symbol: 'tUSD', decimals: 6, refUsd: 1 },
    contracts: { factory: '0.0.4', positionManager: '0.0.5', quoter: '0.0.6', lpNft: '0.0.7' },
  };
}

/** An in-memory SaucerSwap V2 pool whose "QuoterV2" is the simulator itself. */
export class MemoryChain implements ChainReader {
  state: PoolSnapshot;
  constructor(
    public m: MarketConfig,
    priceUsd = 0.25,
  ) {
    const baseIsToken0 = m.base.evm < m.quote.evm;
    const sqrt = sqrtPriceForBasePrice(priceUsd / m.quote.refUsd, baseIsToken0, m.base, m.quote);
    const spacing = { 500: 10, 1500: 30, 3000: 60, 10000: 200 }[m.pool.feePips]!;
    this.state = {
      sqrtPriceX96: sqrt,
      tick: getTickAtSqrtRatio(sqrt),
      liquidity: 0n,
      feePips: m.pool.feePips,
      tickSpacing: spacing,
      ticks: new Map(),
      token0: (baseIsToken0 ? m.base.evm : m.quote.evm).toLowerCase(),
      token1: (baseIsToken0 ? m.quote.evm : m.base.evm).toLowerCase(),
      blockNote: 'memory',
    };
  }
  get baseIsToken0() {
    return this.state.token0 === this.m.base.evm.toLowerCase();
  }
  /** Adds a position worth roughly `usdEach` of each token across +-`widthPct` around the price. */
  seed(usdEach: number, widthPct: number) {
    const s = this.state;
    const ticks = Math.round(Math.log(1 + widthPct / 100) / Math.log(1.0001));
    const tl = Math.floor((s.tick - ticks) / s.tickSpacing) * s.tickSpacing;
    const tu = Math.ceil((s.tick + ticks) / s.tickSpacing) * s.tickSpacing;
    const base = BigInt(Math.round((usdEach / this.m.base.refUsd) * 1e6));
    const quote = BigInt(Math.round((usdEach / this.m.quote.refUsd) * 1e6));
    const [a0, a1] = this.baseIsToken0 ? [base, quote] : [quote, base];
    const L = getLiquidityForAmounts(s.sqrtPriceX96, getSqrtRatioAtTick(tl), getSqrtRatioAtTick(tu), a0, a1);
    this.state = { ...withPosition(s, tl, tu, L), token0: s.token0, token1: s.token1, blockNote: s.blockNote };
    return this;
  }
  async readPool() {
    return { ...this.state, ticks: new Map(this.state.ticks) };
  }
  async quoteBuy(qty: bigint) {
    const r = simulateSwap(this.state, !this.baseIsToken0, -qty);
    return r.filled ? { kind: 'ok' as const, amount: r.amountIn } : { kind: 'no-fill' as const, amount: null, error: 'no fill' };
  }
  async quoteSell(qty: bigint) {
    const r = simulateSwap(this.state, this.baseIsToken0, qty);
    return r.filled ? { kind: 'ok' as const, amount: r.amountOut } : { kind: 'no-fill' as const, amount: null, error: 'no fill' };
  }
}

/** Test-only executor: mutates the memory pool. Its tx ids are obviously fake and never reach evidence/. */
export class MemoryExecutor implements Executor {
  minted: MintOrder[] = [];
  constructor(
    private chain: MemoryChain,
    private holdings = { base: 10n ** 15n, quote: 10n ** 15n },
  ) {}
  async balances() {
    return this.holdings;
  }
  async deposit(o: MintOrder) {
    const s = this.chain.state;
    const L = getLiquidityForAmounts(s.sqrtPriceX96, getSqrtRatioAtTick(o.tickLower), getSqrtRatioAtTick(o.tickUpper), o.amount0Desired, o.amount1Desired);
    const used = getAmountsForLiquidity(s.sqrtPriceX96, s.tick, o.tickLower, o.tickUpper, L);
    if (used.amount0 < o.amount0Min || used.amount1 < o.amount1Min) throw new Error('Price slippage check');
    this.chain.state = { ...withPosition(s, o.tickLower, o.tickUpper, L), token0: s.token0, token1: s.token1, blockNote: s.blockNote };
    this.minted.push(o);
    return { txs: [{ label: 'mint (memory)', txId: 'memory-only', hashscan: 'memory://', status: 'SUCCESS' }], mintFeeHbar: '0' };
  }
}
