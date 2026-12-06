import {
  MAX_SQRT_RATIO,
  MAX_TICK,
  MIN_SQRT_RATIO,
  MIN_TICK,
  computeSwapStep,
  getSqrtRatioAtTick,
  getTickAtSqrtRatio,
} from './math';

/** Everything the swap loop reads from a pool. Ticks maps initialized tick -> liquidityNet. */
export interface PoolState {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  feePips: number;
  tickSpacing: number;
  ticks: Map<number, bigint>;
}

export interface SwapResult {
  amountIn: bigint;
  amountOut: bigint;
  /** False when the pool ran out of liquidity before the specified amount was filled. */
  filled: boolean;
  sqrtPriceAfter: bigint;
  ticksCrossed: number;
}

const floorDiv = (a: number, b: number) => Math.floor(a / b);

/** TickBitmap.nextInitializedTickWithinOneWord over a plain tick map. */
function nextInitializedTick(state: PoolState, sortedTicks: number[], tick: number, lte: boolean) {
  const spacing = state.tickSpacing;
  const compressed = floorDiv(tick, spacing);
  if (lte) {
    const bitPos = ((compressed % 256) + 256) % 256;
    const floor = compressed - bitPos;
    for (let i = sortedTicks.length - 1; i >= 0; i--) {
      const c = sortedTicks[i] / spacing;
      if (c <= compressed) return c >= floor ? { next: c * spacing, initialized: true } : { next: floor * spacing, initialized: false };
    }
    return { next: floor * spacing, initialized: false };
  }
  const c0 = compressed + 1;
  const bitPos = ((c0 % 256) + 256) % 256;
  const ceil = c0 + (255 - bitPos);
  for (const t of sortedTicks) {
    const c = t / spacing;
    if (c >= c0) return c <= ceil ? { next: c * spacing, initialized: true } : { next: ceil * spacing, initialized: false };
  }
  return { next: ceil * spacing, initialized: false };
}

/**
 * UniswapV3Pool.swap without state writes. amountSpecified > 0 is exact input, < 0 is exact output.
 * zeroForOne: token0 in, token1 out.
 */
export function simulateSwap(state: PoolState, zeroForOne: boolean, amountSpecified: bigint): SwapResult {
  const exactIn = amountSpecified > 0n;
  const limit = zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n;
  const sortedTicks = [...state.ticks.keys()].sort((a, b) => a - b);
  let remaining = amountSpecified;
  let calculated = 0n;
  let sqrtP = state.sqrtPriceX96;
  let tick = state.tick;
  let liquidity = state.liquidity;
  let crossed = 0;

  while (remaining !== 0n && sqrtP !== limit) {
    const start = sqrtP;
    let { next, initialized } = nextInitializedTick(state, sortedTicks, tick, zeroForOne);
    next = Math.max(MIN_TICK, Math.min(MAX_TICK, next));
    const sqrtNext = getSqrtRatioAtTick(next);
    const target = (zeroForOne ? sqrtNext < limit : sqrtNext > limit) ? limit : sqrtNext;

    // A zero-liquidity gap moves the price for free; the loop keeps walking to the next tick.
    const step = computeSwapStep(sqrtP, target, liquidity, remaining, state.feePips);
    sqrtP = step.sqrtNext;
    if (exactIn) {
      remaining -= step.amountIn + step.feeAmount;
      calculated -= step.amountOut;
    } else {
      remaining += step.amountOut;
      calculated += step.amountIn + step.feeAmount;
    }

    if (sqrtP === sqrtNext) {
      if (initialized) {
        const net = state.ticks.get(next) ?? 0n;
        liquidity += zeroForOne ? -net : net;
        crossed++;
      }
      tick = zeroForOne ? next - 1 : next;
    } else if (sqrtP !== start) {
      tick = getTickAtSqrtRatio(sqrtP);
    }
  }

  const amountIn = exactIn ? amountSpecified - remaining : calculated;
  const amountOut = exactIn ? -calculated : -amountSpecified + remaining;
  return { amountIn, amountOut, filled: remaining === 0n, sqrtPriceAfter: sqrtP, ticksCrossed: crossed };
}

/** Pool state after minting `liquidity` in [tickLower, tickUpper). */
export function withPosition(state: PoolState, tickLower: number, tickUpper: number, liquidity: bigint): PoolState {
  const ticks = new Map(state.ticks);
  ticks.set(tickLower, (ticks.get(tickLower) ?? 0n) + liquidity);
  ticks.set(tickUpper, (ticks.get(tickUpper) ?? 0n) - liquidity);
  const active = state.tick >= tickLower && state.tick < tickUpper;
  return { ...state, ticks, liquidity: active ? state.liquidity + liquidity : state.liquidity };
}
