/** Dollars with enough decimals to tell small limits apart: $10,000 · $652.59 · $0.30 · $0.303. */
export function money(n: number) {
  const small = Math.abs(n) < 1;
  const whole = Number.isInteger(n);
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: whole && !small ? 0 : 2, maximumFractionDigits: small ? 4 : 2 })}`;
}
