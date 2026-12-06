import { MAX_TICK, MIN_TICK, getAmountsForLiquidity } from '../clmm/math';
import { simulateSwap, withPosition, type PoolState } from '../clmm/pool';
import type { TokenConfig } from '../config';
import { usd } from './units';

/** Desired amounts carry 5 bps + 1 unit so the manager's rounded-down liquidity still reaches the plan's. */
export const mintBuffer = (x: bigint) => (x === 0n ? 0n : x + x / 2000n + 1n);

export interface Targets {
  qty: bigint; // base units customers buy or sell
  buyMax: bigint; // most quote units a buyer may pay for qty
  sellMin: bigint; // least quote units a seller must receive for qty
  margin: bigint; // extra headroom the plan must keep on both sides (quote units)
}

export interface SideCheck {
  filled: boolean;
  amount: bigint; // quote paid (buy) or received (sell)
  pass: boolean;
}

export interface Candidate {
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  amountBase: bigint;
  amountQuote: bigint;
  costUsd: number;
  buy: SideCheck;
  sell: SideCheck;
}

export interface SolveResult {
  best: Candidate | null; // cheapest passing position within the budget
  cheapestAny: Candidate | null; // cheapest passing position found under the search cap (may exceed budget)
  searched: number;
  capUsd: number;
}

export interface SolveInput {
  state: PoolState;
  baseIsToken0: boolean;
  base: TokenConfig;
  quote: TokenConfig;
  targets: Targets;
  budgetUsd: number;
  /** Search up to this multiple of the budget so a refusal can say how much would be needed. */
  capMultiple?: number;
  maxSpacings?: number;
}

export function checkSides(state: PoolState, baseIsToken0: boolean, t: Targets, margin = 0n): { buy: SideCheck; sell: SideCheck } {
  const b = simulateSwap(state, !baseIsToken0, -t.qty);
  const s = simulateSwap(state, baseIsToken0, t.qty);
  return {
    buy: { filled: b.filled, amount: b.amountIn, pass: b.filled && b.amountIn <= t.buyMax - margin },
    sell: { filled: s.filled, amount: s.amountOut, pass: s.filled && s.amountOut >= t.sellMin + margin },
  };
}

export function solve(input: SolveInput): SolveResult {
  const { state, baseIsToken0, base, quote, targets, budgetUsd } = input;
  const capUsd = budgetUsd * (input.capMultiple ?? 20);
  const maxK = input.maxSpacings ?? 150;
  const sp = state.tickSpacing;
  const floorTick = Math.floor(state.tick / sp) * sp;

  const costOf = (tl: number, tu: number, L: bigint) => {
    const { amount0, amount1 } = getAmountsForLiquidity(state.sqrtPriceX96, state.tick, tl, tu, L);
    // Cost the buffered amounts the mint may pull (see mintBuffer), so the budget bounds real spend.
    const [amountBase, amountQuote] = (baseIsToken0 ? [amount0, amount1] : [amount1, amount0]).map(mintBuffer);
    return { amountBase, amountQuote, costUsd: usd(amountBase, base) + usd(amountQuote, quote) };
  };

  let searched = 0;
  const memo = new Map<string, Candidate | null>();

  /** Smallest liquidity in [tl, tu) that passes both sides, if its cost stays under `limitUsd`. */
  const evaluate = (a: number, b: number, limitUsd: number): Candidate | null => {
    const key = `${a}:${b}`;
    if (memo.has(key)) return memo.get(key)!;
    searched++;
    const tl = floorTick - a * sp;
    const tu = floorTick + (b + 1) * sp;
    if (tl < MIN_TICK || tu > MAX_TICK) return null;
    const unit = 10n ** 18n;
    const unitCost = costOf(tl, tu, unit).costUsd;
    if (!(unitCost > 0)) return null;
    // Scaled as a float, not in 1e-6 steps of `unit`: on pools whose decimals make 1e18 liquidity worth millions of
    // dollars, a small budget is far below one step.
    const lCap = BigInt(Math.floor((limitUsd / unitCost) * Number(unit)));
    const passes = (L: bigint) => {
      const r = checkSides(withPosition(state, tl, tu, L), baseIsToken0, targets, targets.margin);
      return r.buy.pass && r.sell.pass;
    };
    if (lCap <= 0n || !passes(lCap)) {
      memo.set(key, null);
      return null;
    }
    let lo = 0n;
    let hi = lCap;
    while (hi - lo > hi / 200_000n + 1n) {
      const mid = (lo + hi) / 2n;
      if (passes(mid)) hi = mid;
      else lo = mid;
    }
    const sides = checkSides(withPosition(state, tl, tu, hi), baseIsToken0, targets);
    const c = { tickLower: tl, tickUpper: tu, liquidity: hi, ...costOf(tl, tu, hi), ...sides };
    memo.set(key, c);
    return c;
  };

  let cheapest: Candidate | null = null;
  const consider = (a: number, b: number) => {
    if (a < 0 || b < 0 || a > maxK || b > maxK) return;
    const c = evaluate(a, b, cheapest ? Math.min(capUsd, cheapest.costUsd * 1.0001) : capUsd);
    if (c && (!cheapest || c.costUsd < cheapest.costUsd)) cheapest = c;
  };

  // Symmetric sweep finds the right width; a local asymmetric search then trims whichever side is slack.
  for (let k = 0; k <= maxK; k++) consider(k, k);
  for (let pass = 0; pass < 3 && cheapest; pass++) {
    const c: Candidate = cheapest;
    const a0 = (floorTick - c.tickLower) / sp;
    const b0 = (c.tickUpper - floorTick) / sp - 1;
    for (let da = -6; da <= 6; da++) for (let db = -6; db <= 6; db++) consider(a0 + da, b0 + db);
    if (cheapest === c) break;
  }

  const found = cheapest as Candidate | null;
  return { best: found && found.costUsd <= budgetUsd ? found : null, cheapestAny: found, searched, capUsd };
}
