import { Q96 } from '../clmm/math';
import type { TokenConfig } from '../config';

/** Whole-token decimal string, exact. */
export function fmtUnits(v: bigint, decimals: number, maxFrac = 6): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const s = a.toString().padStart(decimals + 1, '0');
  const int = s.slice(0, s.length - decimals);
  let frac = s.slice(s.length - decimals).slice(0, maxFrac).replace(/0+$/, '');
  return (neg ? '-' : '') + BigInt(int).toLocaleString('en-US') + (frac ? '.' + frac : '');
}

/** Rounds down, so the fixed quantity never exceeds the notional at the reference. */
export const toUnits = (whole: number, decimals: number) => BigInt(Math.floor(whole * 10 ** decimals + 1e-9));

/** USD value of `v` smallest units of `t` at its reference price. */
export const usd = (v: bigint, t: TokenConfig) => (Number(v) / 10 ** t.decimals) * t.refUsd;

/** Price of one whole base token in quote tokens, from a pool sqrt price. */
export function basePriceInQuote(sqrtPriceX96: bigint, baseIsToken0: boolean, base: TokenConfig, quote: TokenConfig): number {
  const r = Number(sqrtPriceX96) / Number(Q96);
  const raw1per0 = r * r; // token1 smallest units per token0 smallest unit
  const [d0, d1] = baseIsToken0 ? [base.decimals, quote.decimals] : [quote.decimals, base.decimals];
  const p1per0 = raw1per0 * 10 ** (d0 - d1);
  return baseIsToken0 ? p1per0 : 1 / p1per0;
}

/** Sqrt price for a target base price in quote tokens (used to initialize the fixture pool). */
export function sqrtPriceForBasePrice(price: number, baseIsToken0: boolean, base: TokenConfig, quote: TokenConfig): bigint {
  const [d0, d1] = baseIsToken0 ? [base.decimals, quote.decimals] : [quote.decimals, base.decimals];
  const p1per0 = baseIsToken0 ? price : 1 / price;
  const raw = p1per0 * 10 ** (d1 - d0);
  const scaled = BigInt(Math.round(Math.sqrt(raw) * 2 ** 48)); // 48 bits of float precision, then shift
  return scaled << 48n;
}

export const tickToBasePrice = (tick: number, baseIsToken0: boolean, base: TokenConfig, quote: TokenConfig) => {
  const [d0, d1] = baseIsToken0 ? [base.decimals, quote.decimals] : [quote.decimals, base.decimals];
  const p1per0 = 1.0001 ** tick * 10 ** (d0 - d1);
  return baseIsToken0 ? p1per0 : 1 / p1per0;
};
