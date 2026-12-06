import { describe, expect, it } from 'vitest';
import { getSqrtRatioAtTick } from '../src/lib/clmm/math';
import { solve } from '../src/lib/agent/solver';

describe('solve', () => {
  // A 6-decimal token at ~81 HBAR (8 decimals): 1e18 liquidity over one spacing is worth millions of dollars, so a
  // small budget once rounded the liquidity cap to zero and no position was ever tried.
  it('plans on a pool where the budget is a tiny fraction of 1e18 liquidity', () => {
    const tick = 90_038; // about 81.3 HBAR per token
    const state = { sqrtPriceX96: getSqrtRatioAtTick(tick), tick, liquidity: 109_544_508n, feePips: 3000, tickSpacing: 60, ticks: new Map<number, bigint>() };
    const quote = { id: 'q', evm: '0x2', symbol: 'WHBAR', decimals: 8, refUsd: 0.0485 };
    const base = { id: 'b', evm: '0x1', symbol: 'CLXY', decimals: 6, refUsd: (1.0001 ** tick / 100) * quote.refUsd };
    const notional = BigInt(Math.round((0.1 / quote.refUsd) * 1e8));
    const r = solve({
      state,
      baseIsToken0: true,
      base,
      quote,
      targets: { qty: BigInt(Math.round((0.1 / base.refUsd) * 1e6)), buyMax: (notional * 101n) / 100n, sellMin: (notional * 99n) / 100n, margin: notional / 2000n },
      budgetUsd: 0.25,
    });
    expect(r.best).not.toBeNull();
    expect(r.best!.costUsd).toBeLessThan(0.25);
  });
});
