import { getLiquidityForAmounts, getSqrtRatioAtTick } from '../clmm/math';
import { money } from '../format';
import type { MarketConfig } from '../config';
import type { OnchainQuote, PoolSnapshot } from '../hedera/mirror';
import type { Brief } from './brief';
import type { PositionPlan, QuotePair, QuoteSide, RefusalCode, RunEvidence, TxRecord, Verdict } from './evidence';
import { checkSides, solve, type Candidate, type Targets } from './solver';
import { basePriceInQuote, fmtUnits, tickToBasePrice, toUnits, usd } from './units';

/** Read-only view of the market. Production reads the mirror node; tests plug in an in-memory pool. */
export interface ChainReader {
  readPool(): Promise<PoolSnapshot>;
  quoteBuy(qty: bigint): Promise<OnchainQuote>;
  quoteSell(qty: bigint): Promise<OnchainQuote>;
}

export interface MintOrder {
  tickLower: number;
  tickUpper: number;
  amount0Desired: bigint;
  amount1Desired: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
}

export interface MintReceipt {
  txs: TxRecord[];
  mintFeeHbar: string;
}

/** A deposit that failed part-way. Carries every transaction already sent so evidence never drops them. */
export class DepositError extends Error {
  constructor(
    message: string,
    public txs: TxRecord[],
  ) {
    super(message);
  }
}

/** Spends from the operator wallet. Only present when the server holds a key and execution is authorized. */
export interface Executor {
  balances(): Promise<{ base: bigint; quote: bigint }>;
  deposit(order: MintOrder): Promise<MintReceipt>;
}

export interface RunOptions {
  execute: boolean;
  /** Headroom the plan keeps on each side, in bps of notional. */
  marginBps?: number;
  /** How long to wait for the mirror node to show the new liquidity. */
  settleTimeoutMs?: number;
  now?: () => Date;
}


export async function runBrief(
  brief: Brief,
  m: MarketConfig,
  chain: ChainReader,
  executor: Executor | null,
  opts: RunOptions,
): Promise<RunEvidence> {
  if (opts.execute && !executor) throw new Error('execute requested without an executor');
  const now = opts.now ?? (() => new Date());
  const trace: RunEvidence['trace'] = [];
  const log = (step: string) => trace.push({ at: now().toISOString(), step });

  const t = brief.toleranceBps / 10_000;
  const qty = toUnits(brief.notionalUsd / m.base.refUsd, m.base.decimals);
  const notionalQuote = brief.notionalUsd / m.quote.refUsd;
  // Limits in integer quote units, so "1% worse than $500" is exactly 505000000, not 504999999.
  const notionalUnits = BigInt(Math.round(notionalQuote * 10 ** m.quote.decimals));
  const tolPpm = BigInt(Math.round(brief.toleranceBps * 100));
  const targets: Targets = {
    qty,
    buyMax: (notionalUnits * (1_000_000n + tolPpm)) / 1_000_000n,
    sellMin: (notionalUnits * (1_000_000n - tolPpm) + 999_999n) / 1_000_000n,
    margin: BigInt(Math.ceil(notionalQuote * ((opts.marginBps ?? 5) / 10_000) * 10 ** m.quote.decimals)),
  };
  const buyMaxUsd = usd(targets.buyMax, m.quote);
  const sellMinUsd = usd(targets.sellMin, m.quote);

  const ev: RunEvidence = {
    id: `${now().toISOString().replace(/[:.]/g, '-')}`,
    createdAt: now().toISOString(),
    mode: opts.execute && executor ? 'executed' : 'dry-run',
    brief: { text: brief.text, budgetUsd: brief.budgetUsd, notionalUsd: brief.notionalUsd, toleranceBps: brief.toleranceBps },
    market: {
      poolId: m.pool.id,
      poolEvm: m.pool.evm,
      feePips: m.pool.feePips,
      base: { id: m.base.id, symbol: m.base.symbol, refUsd: m.base.refUsd },
      quote: { id: m.quote.id, symbol: m.quote.symbol, refUsd: m.quote.refUsd },
      referenceLabel: m.referenceLabel,
    },
    quantity: { units: qty.toString(), display: `${fmtUnits(qty, m.base.decimals)} ${m.base.symbol}`, refUsd: m.base.refUsd },
    thresholds: {
      buyMaxUsd,
      sellMinUsd,
      note: 'Pool fees are inside every quote. Hedera network fees (gas and the HBAR position fee) are excluded and listed separately.',
    },
    before: null,
    decision: { verdict: 'inconclusive', headline: '', reasons: [] },
    transactions: [],
    fees: { note: 'Network fees are paid in HBAR by the operator and are not part of the inventory budget.' },
    trace,
  };
  const decide = (verdict: Verdict, headline: string, reasons: string[], refusal?: RefusalCode) => {
    ev.decision = { verdict, headline, reasons, refusal };
    log(`Decision: ${headline}`);
    if (verdict !== 'improved' && verdict !== 'deposit-did-not-fix') ev.id += `-${verdict}`;
    return ev;
  };

  log(
    `Brief parsed: budget ${money(brief.budgetUsd)}, trade ${money(brief.notionalUsd)}, tolerance ${brief.toleranceBps / 100}%. ` +
      `Fixed quantity ${ev.quantity.display} at $${m.base.refUsd} reference.`,
  );

  // Observe
  let state: PoolSnapshot;
  try {
    state = await chain.readPool();
  } catch (e) {
    return decide('inconclusive', 'Could not read the pool, so no decision was made.', [(e as Error).message]);
  }
  const baseIsToken0 = state.token0 === m.base.evm.toLowerCase();
  const spotUsd = basePriceInQuote(state.sqrtPriceX96, baseIsToken0, m.base, m.quote) * m.quote.refUsd;
  log(`Pool read: spot $${spotUsd.toFixed(6)} per ${m.base.symbol}, active liquidity ${state.liquidity}, ${state.ticks.size} initialized ticks.`);

  const before = await onchainPair(chain, targets, m, state, spotUsd, now);
  ev.before = before;
  log(`Before (QuoterV2): buy ${sideText(before.buy)} vs max ${money(buyMaxUsd)}, sell ${sideText(before.sell)} vs min ${money(sellMinUsd)}.`);
  const unreadable = [before.buy, before.sell].find((s) => s.unavailable);
  if (unreadable) return decide('inconclusive', 'A quote could not be fetched, so no decision was made.', [unreadable.error ?? 'unknown error']);

  // Cross-check the model against the chain before trusting it to plan.
  const sim = checkSides(state, baseIsToken0, targets);
  const agree = (s: QuoteSide, x: { filled: boolean; amount: bigint }) => (s.ok ? x.filled && s.amount === x.amount.toString() : !x.filled);
  if (!agree(before.buy, sim.buy) || !agree(before.sell, sim.sell)) {
    return decide('refused', 'The local model disagrees with QuoterV2, so the agent will not plan from it.', [
      `simulated buy ${sim.buy.amount} (filled ${sim.buy.filled}) vs chain ${before.buy.amount}`,
      `simulated sell ${sim.sell.amount} (filled ${sim.sell.filled}) vs chain ${before.sell.amount}`,
    ], 'model-mismatch');
  }
  log('Model check: local simulator reproduces both QuoterV2 quotes to the smallest unit.');

  if (before.pass) {
    return decide('compliant', 'The market already meets the brief. No deposit.', [
      `Buying ${ev.quantity.display} costs $${before.buy.usd!.toFixed(4)} (limit ${money(buyMaxUsd)}).`,
      `Selling it returns $${before.sell.usd!.toFixed(4)} (limit ${money(sellMinUsd)}).`,
    ]);
  }

  // Structural limits no amount of liquidity can fix.
  // Both checks keep the planning margin, so a brief that only passes without it is refused here, not as over-budget.
  const fee = state.feePips / 1_000_000;
  const marginFrac = (opts.marginBps ?? 5) / 10_000;
  if (fee + marginFrac >= t) {
    const cause =
      fee >= t
        ? `the pool fee alone (${(fee * 100).toFixed(2)}%)`
        : `the pool fee (${(fee * 100).toFixed(2)}%) plus the agent's ${(marginFrac * 1e4).toFixed(0)} bps safety margin`;
    return decide('refused', `Refused: ${cause} uses up the ${brief.toleranceBps / 100}% tolerance.`, [
      `Every buy pays the fee on top of the price and every sell pays it out of the proceeds, so even unlimited depth cannot meet this brief (the agent also keeps a ${(marginFrac * 1e4).toFixed(0)} bps safety margin).`,
      'Nothing was deposited.',
    ], 'fee-exceeds-tolerance');
  }
  const bestBuyUsd = (spotUsd / (1 - fee)) * (brief.notionalUsd / m.base.refUsd);
  const bestSellUsd = spotUsd * (1 - fee) * (brief.notionalUsd / m.base.refUsd);
  const marginUsd = usd(targets.margin, m.quote);
  if (bestBuyUsd > buyMaxUsd - marginUsd || bestSellUsd < sellMinUsd + marginUsd) {
    return decide('refused', 'Refused: the pool price is too far from the reference for liquidity to help.', [
      `Spot is $${spotUsd.toFixed(6)} against a $${m.base.refUsd} reference. With unlimited depth at this price a buy would cost ${money(bestBuyUsd)} and a sell would return ${money(bestSellUsd)}.`,
      'Moving the price back takes a trade, which this agent does not make. Nothing was deposited.',
    ], 'mispriced');
  }

  // Plan
  const res = solve({ state, baseIsToken0, base: m.base, quote: m.quote, targets, budgetUsd: brief.budgetUsd });
  log(`Search: ${res.searched} tick ranges evaluated with the exact swap model.`);
  if (!res.best) {
    const need = res.cheapestAny;
    return decide('refused', 'Refused: the brief cannot be met within the budget.', [
      need
        ? `The cheapest position that passes both tests needs $${(Math.ceil(need.costUsd * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })} of inventory; the budget is ${money(brief.budgetUsd)}.`
        : `No position costing up to ${money(res.capUsd)} (20 times the budget) passes both tests.`,
      'Nothing was deposited.',
    ], 'over-budget');
  }
  const best = res.best;
  ev.plan = toPlan(best, brief, m, baseIsToken0, res.searched);
  log(
    `Plan: ${ev.plan.amountBaseDisplay} + ${ev.plan.amountQuoteDisplay} between $${ev.plan.priceLowerUsd.toFixed(5)} and $${ev.plan.priceUpperUsd.toFixed(5)} ` +
      `(${money(best.costUsd)} of ${money(brief.budgetUsd)}); simulated buy $${ev.plan.simulatedAfter.buyUsd.toFixed(4)}, sell $${ev.plan.simulatedAfter.sellUsd.toFixed(4)}.`,
  );

  if (!opts.execute || !executor) {
    return decide('planned', 'A deposit would fix this market within budget. Dry run: nothing was executed.', [
      `Deposit ${ev.plan.amountBaseDisplay} and ${ev.plan.amountQuoteDisplay} (${money(best.costUsd)}) in the range $${ev.plan.priceLowerUsd.toFixed(5)} to $${ev.plan.priceUpperUsd.toFixed(5)}.`,
      'The after-quotes shown for a dry run come from the local model, not from chain.',
    ]);
  }

  const order = mintOrder(best, state, baseIsToken0);
  const [needBase, needQuote] = baseIsToken0 ? [order.amount0Desired, order.amount1Desired] : [order.amount1Desired, order.amount0Desired];
  const bal = await executor.balances();
  if (bal.base < needBase || bal.quote < needQuote) {
    return decide('refused', 'Refused: the operator wallet holds less inventory than the plan needs.', [
      `Needs ${ev.plan.amountBaseDisplay} and ${ev.plan.amountQuoteDisplay}; holds ${fmtUnits(bal.base, m.base.decimals)} ${m.base.symbol} and ${fmtUnits(bal.quote, m.quote.decimals)} ${m.quote.symbol}.`,
    ], 'insufficient-inventory');
  }

  // Act. Re-read right before spending so a moved price cannot slip a stale plan through.
  const fresh = await chain.readPool();
  if (fresh.sqrtPriceX96 !== state.sqrtPriceX96 || fresh.liquidity !== state.liquidity) {
    return decide('inconclusive', 'The pool changed between planning and execution. Nothing was deposited; run again.', []);
  }
  log(`Executing mint on the position manager ${m.contracts.positionManager}.`);
  let receipt: MintReceipt;
  try {
    receipt = await executor.deposit(order);
  } catch (e) {
    ev.transactions = e instanceof DepositError ? e.txs : [];
    for (const tx of ev.transactions) log(`${tx.label}: ${tx.txId} ${tx.status}`);
    return decide('inconclusive', 'The deposit did not complete. Every transaction that was sent is listed with its on-chain status.', [
      (e as Error).message,
    ]);
  }
  ev.transactions = receipt.txs;
  ev.fees.mintFeeHbar = receipt.mintFeeHbar;
  for (const tx of receipt.txs) log(`${tx.label}: ${tx.txId} ${tx.status}`);

  // Verify on chain, after the mirror node has caught up with the new liquidity.
  // A failure here must not lose the evidence of a deposit that already happened.
  try {
    const deadline = Date.now() + (opts.settleTimeoutMs ?? 90_000);
    let after = await chain.readPool();
    while (after.liquidity === state.liquidity && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      after = await chain.readPool();
    }
    const afterSpot = basePriceInQuote(after.sqrtPriceX96, baseIsToken0, m.base, m.quote) * m.quote.refUsd;
    ev.after = await onchainPair(chain, targets, m, after, afterSpot, now);
  } catch (e) {
    return decide('inconclusive', 'Deposit made, but the re-quote could not be read. Run the brief again to verify.', [(e as Error).message]);
  }
  if ([ev.after.buy, ev.after.sell].some((x) => x.unavailable))
    return decide('inconclusive', 'Deposit made, but a re-quote could not be fetched. Run the brief again to verify.', []);
  log(`After (QuoterV2): buy ${sideText(ev.after.buy)}, sell ${sideText(ev.after.sell)}.`);
  ev.id += ev.after.pass ? '-improved' : '-deposit-did-not-fix';
  return ev.after.pass
    ? decide('improved', 'Deposit made. The market now meets the brief on both sides.', [
        `Buy: $${before.buy.usd?.toFixed(4) ?? 'no fill'} before, $${ev.after.buy.usd!.toFixed(4)} after (limit ${money(buyMaxUsd)}).`,
        `Sell: $${before.sell.usd?.toFixed(4) ?? 'no fill'} before, $${ev.after.sell.usd!.toFixed(4)} after (limit ${money(sellMinUsd)}).`,
      ])
    : decide('deposit-did-not-fix', 'Deposit made, but the on-chain re-quote still fails the brief.', [
        'This is reported as a failure. The usual cause is another trade or position changing the pool between planning and minting.',
      ]);
}

async function onchainPair(
  chain: ChainReader,
  t: Targets,
  m: MarketConfig,
  state: PoolSnapshot,
  spotUsd: number,
  now: () => Date,
): Promise<QuotePair> {
  const [b, s] = await Promise.all([chain.quoteBuy(t.qty), chain.quoteSell(t.qty)]);
  const buy = side(b, m, usd(t.buyMax, m.quote), (a) => a <= t.buyMax);
  const sell = side(s, m, usd(t.sellMin, m.quote), (a) => a >= t.sellMin);
  return {
    source: 'QuoterV2 on chain',
    takenAt: now().toISOString(),
    buy,
    sell,
    pass: buy.pass && sell.pass,
    spotUsd,
    activeLiquidity: state.liquidity.toString(),
  };
}

function side(q: OnchainQuote, m: MarketConfig, limitUsd: number, ok: (a: bigint) => boolean): QuoteSide {
  if (q.kind !== 'ok' || q.amount === null)
    return { ok: false, amount: null, usd: null, limitUsd, pass: false, error: q.error, unavailable: q.kind === 'unavailable' || undefined };
  return { ok: true, amount: q.amount.toString(), usd: usd(q.amount, m.quote), limitUsd, pass: ok(q.amount) };
}

const sideText = (s: QuoteSide) => (s.ok ? `$${s.usd!.toFixed(4)} (${s.pass ? 'pass' : 'fail'})` : `no quote (fail: ${s.error})`);

function toPlan(c: Candidate, brief: Brief, m: MarketConfig, baseIsToken0: boolean, searched: number): PositionPlan {
  const pa = tickToBasePrice(c.tickLower, baseIsToken0, m.base, m.quote) * m.quote.refUsd;
  const pb = tickToBasePrice(c.tickUpper, baseIsToken0, m.base, m.quote) * m.quote.refUsd;
  return {
    tickLower: c.tickLower,
    tickUpper: c.tickUpper,
    priceLowerUsd: Math.min(pa, pb),
    priceUpperUsd: Math.max(pa, pb),
    liquidity: c.liquidity.toString(),
    amountBase: c.amountBase.toString(),
    amountQuote: c.amountQuote.toString(),
    amountBaseDisplay: `${fmtUnits(c.amountBase, m.base.decimals, 2)} ${m.base.symbol}`,
    amountQuoteDisplay: `${fmtUnits(c.amountQuote, m.quote.decimals, 2)} ${m.quote.symbol}`,
    costUsd: c.costUsd,
    budgetUsd: brief.budgetUsd,
    candidatesSearched: searched,
    simulatedAfter: { buyUsd: usd(c.buy.amount, m.quote), sellUsd: usd(c.sell.amount, m.quote) },
  };
}

/** Candidate amounts are already buffered (solver costs what the mint may pull); minimums allow 2% price drift. */
export function mintOrder(c: Candidate, state: PoolSnapshot, baseIsToken0: boolean): MintOrder {
  const [d0, d1] = baseIsToken0 ? [c.amountBase, c.amountQuote] : [c.amountQuote, c.amountBase];
  const L = getLiquidityForAmounts(state.sqrtPriceX96, getSqrtRatioAtTick(c.tickLower), getSqrtRatioAtTick(c.tickUpper), d0, d1);
  if (L < c.liquidity) throw new Error(`mint amounts buy ${L} liquidity, plan needs ${c.liquidity}`);
  return { tickLower: c.tickLower, tickUpper: c.tickUpper, amount0Desired: d0, amount1Desired: d1, amount0Min: (d0 * 98n) / 100n, amount1Min: (d1 * 98n) / 100n };
}
