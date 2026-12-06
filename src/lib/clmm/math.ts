// Exact bigint port of the Uniswap V3 core math that SaucerSwap V2 inherits.
// Every rounding direction matches the Solidity so simulated quotes equal QuoterV2 to the unit.

export const Q96 = 1n << 96n;
export const MIN_TICK = -887272;
export const MAX_TICK = 887272;
export const MIN_SQRT_RATIO = 4295128739n;
export const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_UINT160 = (1n << 160n) - 1n;

export const mulDiv = (a: bigint, b: bigint, d: bigint) => (a * b) / d;
export const mulDivRoundingUp = (a: bigint, b: bigint, d: bigint) => {
  const p = a * b;
  return p % d === 0n ? p / d : p / d + 1n;
};
const divRoundingUp = (a: bigint, d: bigint) => (a % d === 0n ? a / d : a / d + 1n);

const TICK_FACTORS: [number, bigint][] = [
  [0x2, 0xfff97272373d413259a46990580e213an],
  [0x4, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
  [0x10, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20, 0xff973b41fa98c081472e6896dfb254c0n],
  [0x40, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80, 0xfe5dee046a99a2a811c461f1969c3053n],
  [0x100, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200, 0xf987a7253ac413176f2b074cf7815e54n],
  [0x400, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800, 0xe7159475a2c29b7443b29c7fa6e889d9n],
  [0x1000, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000, 0xa9f746462d870fdf8a65dc1f90e061e5n],
  [0x4000, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000, 0x31be135f97d08fd981231505542fcfa6n],
  [0x10000, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000, 0x5d6af8dedb81196699c329225ee604n],
  [0x40000, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000, 0x48a170391f7dc42444e8fa2n],
];

export function getSqrtRatioAtTick(tick: number): bigint {
  const absTick = Math.abs(tick);
  if (absTick > MAX_TICK) throw new Error(`tick ${tick} out of range`);
  let ratio = absTick & 0x1 ? 0xfffcb933bd6fad37aa2d162d1a594001n : 0x100000000000000000000000000000000n;
  for (const [bit, f] of TICK_FACTORS) if (absTick & bit) ratio = (ratio * f) >> 128n;
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

/** Greatest tick whose sqrt ratio is <= sqrtPriceX96 (identical to TickMath.getTickAtSqrtRatio). */
export function getTickAtSqrtRatio(sqrtPriceX96: bigint): number {
  if (sqrtPriceX96 < MIN_SQRT_RATIO || sqrtPriceX96 >= MAX_SQRT_RATIO) throw new Error('sqrt price out of range');
  let lo = MIN_TICK;
  let hi = MAX_TICK;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (getSqrtRatioAtTick(mid) <= sqrtPriceX96) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function getAmount0Delta(sa: bigint, sb: bigint, liquidity: bigint, roundUp: boolean): bigint {
  if (sa > sb) [sa, sb] = [sb, sa];
  const n1 = liquidity << 96n;
  const n2 = sb - sa;
  return roundUp ? divRoundingUp(mulDivRoundingUp(n1, n2, sb), sa) : mulDiv(n1, n2, sb) / sa;
}

export function getAmount1Delta(sa: bigint, sb: bigint, liquidity: bigint, roundUp: boolean): bigint {
  if (sa > sb) [sa, sb] = [sb, sa];
  return roundUp ? mulDivRoundingUp(liquidity, sb - sa, Q96) : mulDiv(liquidity, sb - sa, Q96);
}

function nextSqrtFromAmount0RoundingUp(sqrtP: bigint, liquidity: bigint, amount: bigint, add: boolean): bigint {
  if (amount === 0n) return sqrtP;
  const n1 = liquidity << 96n;
  const product = amount * sqrtP;
  if (add) {
    if (product <= MAX_UINT256 && n1 + product <= MAX_UINT256) return mulDivRoundingUp(n1, sqrtP, n1 + product);
    return divRoundingUp(n1, n1 / sqrtP + amount);
  }
  if (product > MAX_UINT256 || n1 <= product) throw new Error('insufficient liquidity for output');
  return mulDivRoundingUp(n1, sqrtP, n1 - product);
}

function nextSqrtFromAmount1RoundingDown(sqrtP: bigint, liquidity: bigint, amount: bigint, add: boolean): bigint {
  if (add) {
    const q = amount <= MAX_UINT160 ? (amount << 96n) / liquidity : mulDiv(amount, Q96, liquidity);
    return sqrtP + q;
  }
  const q = amount <= MAX_UINT160 ? divRoundingUp(amount << 96n, liquidity) : mulDivRoundingUp(amount, Q96, liquidity);
  if (sqrtP <= q) throw new Error('insufficient liquidity for output');
  return sqrtP - q;
}

export interface SwapStep {
  sqrtNext: bigint;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
}

/** SwapMath.computeSwapStep. amountRemaining > 0 is exact input, < 0 is exact output. */
export function computeSwapStep(
  sqrtCur: bigint,
  sqrtTarget: bigint,
  liquidity: bigint,
  amountRemaining: bigint,
  feePips: number,
): SwapStep {
  const fee = BigInt(feePips);
  const zeroForOne = sqrtCur >= sqrtTarget;
  const exactIn = amountRemaining >= 0n;
  let sqrtNext: bigint;
  let amountIn = 0n;
  let amountOut = 0n;

  if (exactIn) {
    const lessFee = mulDiv(amountRemaining, 1_000_000n - fee, 1_000_000n);
    amountIn = zeroForOne
      ? getAmount0Delta(sqrtTarget, sqrtCur, liquidity, true)
      : getAmount1Delta(sqrtCur, sqrtTarget, liquidity, true);
    sqrtNext =
      lessFee >= amountIn
        ? sqrtTarget
        : zeroForOne
          ? nextSqrtFromAmount0RoundingUp(sqrtCur, liquidity, lessFee, true)
          : nextSqrtFromAmount1RoundingDown(sqrtCur, liquidity, lessFee, true);
  } else {
    amountOut = zeroForOne
      ? getAmount1Delta(sqrtTarget, sqrtCur, liquidity, false)
      : getAmount0Delta(sqrtCur, sqrtTarget, liquidity, false);
    sqrtNext =
      -amountRemaining >= amountOut
        ? sqrtTarget
        : zeroForOne
          ? nextSqrtFromAmount1RoundingDown(sqrtCur, liquidity, -amountRemaining, false)
          : nextSqrtFromAmount0RoundingUp(sqrtCur, liquidity, -amountRemaining, false);
  }

  const max = sqrtTarget === sqrtNext;
  if (zeroForOne) {
    amountIn = max && exactIn ? amountIn : getAmount0Delta(sqrtNext, sqrtCur, liquidity, true);
    amountOut = max && !exactIn ? amountOut : getAmount1Delta(sqrtNext, sqrtCur, liquidity, false);
  } else {
    amountIn = max && exactIn ? amountIn : getAmount1Delta(sqrtCur, sqrtNext, liquidity, true);
    amountOut = max && !exactIn ? amountOut : getAmount0Delta(sqrtCur, sqrtNext, liquidity, false);
  }
  if (!exactIn && amountOut > -amountRemaining) amountOut = -amountRemaining;

  const feeAmount =
    exactIn && sqrtNext !== sqrtTarget ? amountRemaining - amountIn : mulDivRoundingUp(amountIn, fee, 1_000_000n - fee);
  return { sqrtNext, amountIn, amountOut, feeAmount };
}

/** Liquidity bought by a given amount of each token (LiquidityAmounts.getLiquidityForAmounts, rounds down). */
export function getLiquidityForAmounts(
  sqrtP: bigint,
  sqrtA: bigint,
  sqrtB: bigint,
  amount0: bigint,
  amount1: bigint,
): bigint {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA];
  const l0 = (a: bigint, lo: bigint, hi: bigint) => mulDiv(a, mulDiv(lo, hi, Q96), hi - lo);
  const l1 = (a: bigint, lo: bigint, hi: bigint) => mulDiv(a, Q96, hi - lo);
  if (sqrtP <= sqrtA) return l0(amount0, sqrtA, sqrtB);
  if (sqrtP < sqrtB) {
    const a = l0(amount0, sqrtP, sqrtB);
    const b = l1(amount1, sqrtA, sqrtP);
    return a < b ? a : b;
  }
  return l1(amount1, sqrtA, sqrtB);
}

/** Token amounts the pool pulls to mint `liquidity` in [tickLower, tickUpper) (Pool._modifyPosition, rounds up). */
export function getAmountsForLiquidity(
  sqrtP: bigint,
  tickCurrent: number,
  tickLower: number,
  tickUpper: number,
  liquidity: bigint,
): { amount0: bigint; amount1: bigint } {
  const sa = getSqrtRatioAtTick(tickLower);
  const sb = getSqrtRatioAtTick(tickUpper);
  if (tickCurrent < tickLower) return { amount0: getAmount0Delta(sa, sb, liquidity, true), amount1: 0n };
  if (tickCurrent < tickUpper)
    return {
      amount0: getAmount0Delta(sqrtP, sb, liquidity, true),
      amount1: getAmount1Delta(sa, sqrtP, liquidity, true),
    };
  return { amount0: 0n, amount1: getAmount1Delta(sa, sb, liquidity, true) };
}
