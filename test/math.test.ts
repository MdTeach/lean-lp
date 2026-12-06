import { describe, expect, it } from 'vitest';
import { MAX_TICK, MIN_TICK, getSqrtRatioAtTick, getTickAtSqrtRatio } from '../src/lib/clmm/math';
import { simulateSwap, withPosition, type PoolState } from '../src/lib/clmm/pool';

describe('TickMath', () => {
  it('matches known Uniswap constants', () => {
    expect(getSqrtRatioAtTick(MIN_TICK)).toBe(4295128739n);
    expect(getSqrtRatioAtTick(MAX_TICK)).toBe(1461446703485210103287273052203988822378723970342n);
    expect(getSqrtRatioAtTick(0)).toBe(1n << 96n);
  });
  it('round-trips ticks', () => {
    for (const t of [-887000, -60000, -6723, -1, 0, 1, 30, 69081, 500000]) {
      expect(getTickAtSqrtRatio(getSqrtRatioAtTick(t))).toBe(t);
      expect(getTickAtSqrtRatio(getSqrtRatioAtTick(t) + 1n)).toBe(t);
      expect(getTickAtSqrtRatio(getSqrtRatioAtTick(t) - 1n)).toBe(t - 1);
    }
  });
});

describe('swap simulator', () => {
  const pool = (): PoolState =>
    withPosition(
      { sqrtPriceX96: getSqrtRatioAtTick(0), tick: 0, liquidity: 0n, feePips: 3000, tickSpacing: 60, ticks: new Map() },
      -600,
      600,
      10n ** 12n,
    );

  it('charges the fee on exact input', () => {
    const r = simulateSwap(pool(), true, 1_000_000n);
    expect(r.filled).toBe(true);
    expect(r.amountOut).toBeLessThan(997_000n);
    expect(r.amountOut).toBeGreaterThan(996_000n);
  });

  it('exact output of an exact-input result costs no more than the input', () => {
    const s = pool();
    const out = simulateSwap(s, false, 5_000_000n).amountOut;
    const back = simulateSwap(s, false, -out);
    expect(back.amountIn).toBeLessThanOrEqual(5_000_000n);
    expect(back.amountIn).toBeGreaterThan(4_999_990n);
  });

  it('reports an unfilled order when liquidity runs out', () => {
    const r = simulateSwap(pool(), true, -(10n ** 15n));
    expect(r.filled).toBe(false);
  });

  it('more liquidity never worsens a quote', () => {
    const s = pool();
    const deeper = withPosition(s, -120, 120, 10n ** 12n);
    expect(simulateSwap(deeper, true, 10n ** 9n).amountOut).toBeGreaterThanOrEqual(simulateSwap(s, true, 10n ** 9n).amountOut);
    expect(simulateSwap(deeper, false, -(10n ** 9n)).amountIn).toBeLessThanOrEqual(simulateSwap(s, false, -(10n ** 9n)).amountIn);
  });
});
