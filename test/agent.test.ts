import { describe, expect, it } from 'vitest';
import { DepositError, runBrief } from '../src/lib/agent/agent';
import { parseBrief, type Brief } from '../src/lib/agent/brief';
import { MemoryChain, MemoryExecutor, testMarket } from './fixtures';

const brief = (budgetUsd: number, notionalUsd = 500, toleranceBps = 100): Brief => ({
  text: `budget ${budgetUsd}`,
  budgetUsd,
  notionalUsd,
  toleranceBps,
});
const opts = { execute: true, settleTimeoutMs: 0 };

describe.each([true, false])('agent (base is token0: %s)', (baseIsToken0) => {
  it('deposits into a thin market and the re-quote passes both sides', async () => {
    const m = testMarket(baseIsToken0);
    const chain = new MemoryChain(m).seed(500, 50);
    const exec = new MemoryExecutor(chain);
    const ev = await runBrief(brief(10_000), m, chain, exec, opts);

    expect(ev.before!.pass).toBe(false);
    expect(ev.decision.verdict).toBe('improved');
    expect(exec.minted).toHaveLength(1);
    expect(ev.plan!.costUsd).toBeLessThanOrEqual(10_000);
    expect(ev.after!.buy.usd!).toBeLessThanOrEqual(505);
    expect(ev.after!.sell.usd!).toBeGreaterThanOrEqual(495);
    // The plan straddles the reference price.
    expect(ev.plan!.priceLowerUsd).toBeLessThan(0.25);
    expect(ev.plan!.priceUpperUsd).toBeGreaterThan(0.25);
  });

  it('re-running the same brief after the deposit spends nothing', async () => {
    const m = testMarket(baseIsToken0);
    const chain = new MemoryChain(m).seed(500, 50);
    const exec = new MemoryExecutor(chain);
    await runBrief(brief(10_000), m, chain, exec, opts);
    const again = await runBrief(brief(10_000), m, chain, exec, opts);
    expect(again.decision.verdict).toBe('compliant');
    expect(exec.minted).toHaveLength(1);
    expect(again.transactions).toHaveLength(0);
  });

  it('refuses when the budget is too small and says how much is needed', async () => {
    const m = testMarket(baseIsToken0);
    const chain = new MemoryChain(m).seed(500, 50);
    const exec = new MemoryExecutor(chain);
    const ev = await runBrief(brief(300), m, chain, exec, opts);
    expect(ev.decision.verdict).toBe('refused');
    expect(ev.decision.refusal).toBe('over-budget');
    expect(ev.decision.reasons[0]).toMatch(/needs \$[0-9,.]+ of inventory/);
    expect(exec.minted).toHaveLength(0);
  });

  it('refuses on structure when the fee uses up the tolerance', async () => {
    const m = testMarket(baseIsToken0, 1500);
    const chain = new MemoryChain(m).seed(500, 50);
    const exec = new MemoryExecutor(chain);
    const ev = await runBrief(brief(1_000_000, 500, 10), m, chain, exec, opts);
    expect(ev.decision.refusal).toBe('fee-exceeds-tolerance');
    expect(exec.minted).toHaveLength(0);
  });

  it('refuses a mispriced pool instead of depositing', async () => {
    const m = testMarket(baseIsToken0);
    const chain = new MemoryChain(m, 0.27).seed(500, 50); // 8% above the $0.25 reference
    const exec = new MemoryExecutor(chain);
    const ev = await runBrief(brief(10_000), m, chain, exec, opts);
    expect(ev.decision.refusal).toBe('mispriced');
    expect(exec.minted).toHaveLength(0);
  });

  it('treats an empty pool (quotes revert) as failing and plans a deposit', async () => {
    const m = testMarket(baseIsToken0);
    const chain = new MemoryChain(m);
    const ev = await runBrief(brief(10_000), m, chain, null, { execute: false });
    expect(ev.before!.buy.ok).toBe(false);
    expect(ev.before!.pass).toBe(false);
    expect(ev.decision.verdict).toBe('planned');
    expect(ev.transactions).toHaveLength(0);
  });

  it('refuses when the wallet holds less inventory than the plan', async () => {
    const m = testMarket(baseIsToken0);
    const chain = new MemoryChain(m).seed(500, 50);
    const exec = new MemoryExecutor(chain, { base: 10n, quote: 10n });
    const ev = await runBrief(brief(10_000), m, chain, exec, opts);
    expect(ev.decision.refusal).toBe('insufficient-inventory');
    expect(exec.minted).toHaveLength(0);
  });
});

describe('budget boundary', () => {
  it('a budget just above the minimum succeeds and just below is refused', async () => {
    const m = testMarket(true);
    const probe = await runBrief(brief(100_000), m, new MemoryChain(m).seed(500, 50), null, { execute: false });
    const min = probe.plan!.costUsd;
    const below = await runBrief(brief(min * 0.98), m, new MemoryChain(m).seed(500, 50), null, { execute: false });
    const above = await runBrief(brief(min * 1.02), m, new MemoryChain(m).seed(500, 50), null, { execute: false });
    expect(below.decision.refusal).toBe('over-budget');
    expect(above.decision.verdict).toBe('planned');
  });
});

describe('parseBrief', () => {
  it('reads the canonical brief', () => {
    const b = parseBrief(
      'Use at most $10,000 of inventory. Let customers buy or sell the same $500 worth of our token at no more than 1% worse than our reference price.',
    );
    expect(b).toMatchObject({ budgetUsd: 10_000, notionalUsd: 500, toleranceBps: 100 });
  });
  it('handles k suffix, bps, and reversed order', () => {
    expect(parseBrief('Customers should trade $250 worth within 50 bps; spend up to $2k.')).toMatchObject({
      budgetUsd: 2000,
      notionalUsd: 250,
      toleranceBps: 50,
    });
  });
  it('rejects a brief without a tolerance', () => {
    expect(parseBrief('Use $1,000 so customers can buy $100 worth.')).toHaveProperty('error');
  });
  it('rejects nonsense ranges', () => {
    expect(parseBrief('Use $1,000 so customers can buy $100 worth within 80%.')).toHaveProperty('error');
  });
});

describe('scenario sequence (same briefs and seed as scripts/demo.ts and setup-testnet.ts)', () => {
  it.each([true, false])('refused, improved, compliant, refused on structure (base is token0: %s)', async (baseIsToken0) => {
    const m = testMarket(baseIsToken0, 1500);
    const chain = new MemoryChain(m).seed(1500, 50);
    const exec = new MemoryExecutor(chain);
    const texts = [
      'Use at most $300 of inventory. Let customers buy or sell the same $500 worth of our token at no more than 1% worse than our reference price.',
      'Use at most $10,000 of inventory. Let customers buy or sell the same $500 worth of our token at no more than 1% worse than our reference price.',
      'Use at most $10,000 of inventory. Let customers buy or sell the same $500 worth of our token at no more than 1% worse than our reference price.',
      'Use at most $10,000 of inventory. Let customers buy or sell the same $500 worth of our token at no more than 0.1% worse than our reference price.',
    ];
    const out = [];
    for (const t of texts) out.push(await runBrief(parseBrief(t) as Brief, m, chain, exec, opts));
    expect(out.map((e) => e.decision.refusal ?? e.decision.verdict)).toEqual(['over-budget', 'improved', 'compliant', 'fee-exceeds-tolerance']);
    expect(exec.minted).toHaveLength(1);
    // The seeded market fails with real (filled) quotes, so the page shows numbers rather than "no quote".
    expect(out[1].before!.buy.ok && out[1].before!.sell.ok).toBe(true);
  });
});

describe('review regressions', () => {
  it('a deposit whose verification cannot be read still keeps its transactions', async () => {
    const m = testMarket(true);
    const chain = new MemoryChain(m).seed(1500, 50);
    const exec = new MemoryExecutor(chain);
    let reads = 0;
    const real = chain.readPool.bind(chain);
    chain.readPool = async () => {
      if (++reads > 2) throw new Error('mirror node unreachable');
      return real();
    };
    const ev = await runBrief(brief(10_000), m, chain, exec, opts);
    expect(exec.minted).toHaveLength(1);
    expect(ev.decision.verdict).toBe('inconclusive');
    expect(ev.decision.headline).toMatch(/Deposit made/);
    expect(ev.transactions).toHaveLength(1);
  });

  it('a deposit that fails part-way reports the transactions it sent', async () => {
    const m = testMarket(true);
    const chain = new MemoryChain(m).seed(1500, 50);
    const exec = new MemoryExecutor(chain);
    exec.deposit = async () => {
      throw new DepositError('mint failed: CONTRACT_REVERT_EXECUTED', [
        { label: 'allow', txId: 'a', hashscan: '', status: 'SUCCESS' },
        { label: 'mint', txId: 'b', hashscan: '', status: 'CONTRACT_REVERT_EXECUTED' },
      ]);
    };
    const ev = await runBrief(brief(10_000), m, chain, exec, opts);
    expect(ev.decision.verdict).toBe('inconclusive');
    expect(ev.transactions.map((t) => t.status)).toEqual(['SUCCESS', 'CONTRACT_REVERT_EXECUTED']);
  });

  it('a tolerance inside fee + margin is refused on structure, not as over-budget', async () => {
    const m = testMarket(true, 1500);
    const ev = await runBrief(brief(10_000, 500, 20), m, new MemoryChain(m).seed(1500, 50), null, { execute: false });
    expect(ev.decision.refusal).toBe('fee-exceeds-tolerance');
  });

  it('checks the wallet against the buffered amounts the mint may pull, and costs them', async () => {
    const m = testMarket(true);
    const probe = await runBrief(brief(10_000), m, new MemoryChain(m).seed(1500, 50), null, { execute: false });
    const base = BigInt(probe.plan!.amountBase);
    const quote = BigInt(probe.plan!.amountQuote);
    const chain = new MemoryChain(m).seed(1500, 50);
    const short = await runBrief(brief(10_000), m, chain, new MemoryExecutor(chain, { base: base - 1n, quote }), opts);
    expect(short.decision.refusal).toBe('insufficient-inventory');
    const chain2 = new MemoryChain(m).seed(1500, 50);
    const exact = await runBrief(brief(10_000), m, chain2, new MemoryExecutor(chain2, { base, quote }), opts);
    expect(exact.decision.verdict).toBe('improved');
  });

  it('dry runs are tagged dry-run and execute without an executor is a programming error', async () => {
    const m = testMarket(true);
    const ev = await runBrief(brief(10_000), m, new MemoryChain(m).seed(1500, 50), null, { execute: false });
    expect(ev.mode).toBe('dry-run');
    await expect(runBrief(brief(10_000), m, new MemoryChain(m), null, { execute: true })).rejects.toThrow();
  });
});
