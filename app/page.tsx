import { EvidenceCard } from '@/components/Evidence';
import { DryRun, LiveCheck } from '@/components/Live';
import { briefsFor, parseBrief, type Brief } from '@/lib/agent/brief';
import { money } from '@/lib/format';
import { listEvidence, type RunEvidence } from '@/lib/agent/evidence';
import { loadMarket, type MarketConfig } from '@/lib/config';

export const dynamic = 'force-dynamic';

const short = (id: string) => (id.startsWith('0x') && id.length > 14 ? `${id.slice(0, 6)}\u2026${id.slice(-4)}` : id);

function Ref({ m, kind, id }: { m: MarketConfig; kind: 'contract' | 'token'; id: string }) {
  if (!m.hashscanUrl) return <span className="mono" title={id}>{short(id)}</span>;
  return (
    <a href={`${m.hashscanUrl}/${kind}/${id}`} target="_blank" rel="noreferrer" className="mono" title={id}>
      {short(id)}
    </a>
  );
}

const signed = (ev: RunEvidence, v: number | null | undefined) => {
  if (v == null) return 'no fill';
  const d = (v / ev.brief.notionalUsd - 1) * 100;
  return `${d > 0 ? '+' : d < 0 ? '\u2212' : ''}${Math.abs(d).toFixed(2)}%`;
};

/** The recorded fix in one line: how far off the reference each side was, what it cost, and where it ended up. */
function ResultStrip({ ev }: { ev: RunEvidence }) {
  if (!ev.before || !ev.after || !ev.plan) return null;
  return (
    <div className="result-strip" aria-label="Recorded result">
      <div className="stat">
        <span>Before: {money(ev.brief.notionalUsd)} buy / sell vs reference</span>
        <b className="bad-text">{signed(ev, ev.before.buy.usd)} / {signed(ev, ev.before.sell.usd)}</b>
        <em>{ev.before.buy.pass || ev.before.sell.pass ? 'one side fails' : 'both fail'} the {ev.brief.toleranceBps / 100}% limit</em>
      </div>
      <div className="stat">
        <span>Agent deposit</span>
        <b>{money(ev.plan.costUsd)}</b>
        <em>{((ev.plan.costUsd / ev.plan.budgetUsd) * 100).toFixed(1)}% of the {money(ev.plan.budgetUsd)} budget</em>
      </div>
      <div className="stat">
        <span>After, re-quoted on chain</span>
        <b className="good-text">{signed(ev, ev.after.buy.usd)} / {signed(ev, ev.after.sell.usd)}</b>
        <em>both pass</em>
      </div>
    </div>
  );
}

const latest = (all: RunEvidence[], f: (e: RunEvidence) => boolean) => [...all].reverse().find(f);

export default function Home() {
  const m = loadMarket();
  const briefs = briefsFor(m);
  const b = parseBrief(briefs.default) as Brief;
  const refUsd = m?.base.refUsd ?? 0.25;
  const qty = b.notionalUsd / refUsd;
  // Only evidence recorded against this server's pool, so QA runs on another pool can never pose as this one.
  const all = listEvidence().filter((e) => m && e.market.poolId === m.pool.id);
  const improved = latest(all, (e) => e.decision.verdict === 'improved');
  const compliant = latest(all, (e) => e.decision.verdict === 'compliant' && (!improved || e.createdAt > improved.createdAt));
  const overBudget = latest(all, (e) => e.decision.refusal === 'over-budget');
  const structural = latest(all, (e) => e.decision.refusal === 'fee-exceeds-tolerance' || e.decision.refusal === 'mispriced');
  const outcomes: [string, RunEvidence | undefined, string][] = [
    ['1 · Failing market, fixed by a deposit', improved, 'Not recorded yet. Run the setup and an executed brief (see README).'],
    ['2 · Same brief afterwards: already compliant', compliant, 'Not recorded yet. Re-run the default brief after the deposit.'],
    ['3 · Infeasible brief: refused, nothing spent', overBudget, 'Not recorded yet. Run a brief with a $300 budget.'],
  ];

  return (
    <main>
      <section className="hero">
        <div className="eyebrow">{m?.network === 'local' ? 'local anvil chain · Uniswap V3 (SaucerSwap V2 code)' : 'Hedera testnet · SaucerSwap V2'}</div>
        <h1>lean-lp</h1>
        <p className="lede">
          An issuer states an outcome, not pool settings. The agent checks whether customers can already trade that size near the reference price, deposits the
          smallest SaucerSwap V2 position that fixes it if it can, and refuses if it cannot. Every claim below is a QuoterV2 quote or a{' '}
          {m?.network === 'local' ? 'local chain' : 'Hedera'} transaction you can open.
        </p>
        {improved ? <ResultStrip ev={improved} /> : null}
        <nav className="cta" aria-label="Jump to">
          <a className="primary" href="#try">Try a brief</a>
          <a href="#outcomes">See the recorded outcomes</a>
          <a href="#how">How it decides</a>
        </nav>
        {m?.network === 'local' ? (
          <p className="banner">
            Local mode: an anvil chain at <span className="mono">{m.rpcUrl}</span> running the Uniswap V3 contracts SaucerSwap V2 forked (same pool
            and quote math). Not Hedera testnet; transactions here are real on this local chain only.
          </p>
        ) : null}
        {m ? (
          <p className="tiny">
            Pool <Ref m={m} kind="contract" id={m.pool.id} /> ({m.base.symbol}/{m.quote.symbol}, {(m.pool.feePips / 10_000).toFixed(2)}% fee) · {m.base.symbol}{' '}
            <Ref m={m} kind="token" id={m.base.id} /> · {m.quote.symbol} <Ref m={m} kind="token" id={m.quote.id} />
          </p>
        ) : (
          <p className="error">No market is configured on this server yet. Run <span className="mono">npm run setup</span> with a testnet operator key.</p>
        )}
      </section>

      <section>
        <h2>The brief and the test</h2>
        <blockquote>{briefs.default}</blockquote>
        <div className="grid4">
          <div className="stat">
            <span>Quantity, fixed once</span>
            <b>{qty.toLocaleString('en-US')} {m?.base.symbol ?? 'tokens'}</b>
            <em>{money(b.notionalUsd)} at the ${refUsd} reference</em>
          </div>
          <div className="stat"><span>Buy test</span><b>pay ≤ {money(b.notionalUsd * (1 + b.toleranceBps / 1e4))}</b><em>QuoterV2 exact output</em></div>
          <div className="stat"><span>Sell test</span><b>receive ≥ {money(b.notionalUsd * (1 - b.toleranceBps / 1e4))}</b><em>QuoterV2 exact input</em></div>
          <div className="stat"><span>Budget</span><b>{money(b.budgetUsd)}</b><em>valued at reference</em></div>
        </div>
        <p className="tiny muted">
          {m?.referenceLabel ?? 'Reference prices are a labeled testnet fixture.'} Pool fees are inside every quote.{' '}
          {m?.network === 'local' ? 'Gas is excluded.' : 'Hedera gas and the SaucerSwap position fee (HBAR) are excluded and shown separately.'} A quote that reverts or cannot be fetched counts as a fail.
        </p>
      </section>

      <section id="outcomes">
        <h2>Three outcomes, recorded on {m?.network === 'local' ? 'the local chain' : 'testnet'}</h2>
        <div className="stack">
          {outcomes.map(([title, ev, missing]) =>
            ev ? (
              <EvidenceCard key={title} ev={ev} title={title} />
            ) : (
              <article key={title} className="card placeholder">
                <div className="eyebrow">{title}</div>
                <p className="muted">{missing}</p>
              </article>
            ),
          )}
          {structural ? <EvidenceCard ev={structural} title="Also refused: a brief no deposit can satisfy" /> : null}
        </div>
      </section>

      <section>
        <h2>The market right now</h2>
        {m ? <LiveCheck /> : <p className="muted">Appears once a market is configured.</p>}
      </section>

      <section id="try">
        <h2>Try a brief</h2>
        <p className="muted">Plans against the live pool with the same agent. Pick a preset or write your own; Cmd/Ctrl + Enter runs it. Public visitors can only dry-run: nothing is signed and no wallet is needed.</p>
        {m ? <DryRun presets={briefs} /> : <p className="muted">Appears once a market is configured.</p>}
      </section>

      <section id="how">
        <h2>How the agent decides</h2>
        <ol className="how">
          <li>Fix the quantity from the reference price, then take both QuoterV2 quotes. Both pass: no deposit.</li>
          <li>Refuse on structure: if the pool fee alone uses the tolerance, or the pool price sits outside the tolerance band (that needs a trade, not depth).</li>
          <li>Rebuild the pool locally (price, active liquidity, every initialized tick) and confirm the model reproduces both QuoterV2 quotes to the smallest unit.</li>
          <li>Search tick ranges for the cheapest position that passes both tests with a 5 bps margin. Over budget, or more than the wallet holds: refuse and say how much it would take.</li>
          <li>Re-read the pool, mint through the SaucerSwap V2 position manager, wait for confirmation, and re-quote. The after-quote decides pass or fail, not the model.</li>
        </ol>
        <p className="tiny muted">
          Execution needs a server-side {m?.network === 'local' ? 'signer (the anvil dev account)' : 'testnet key'} and an admin token, used from the CLI or the <a href="/operator">operator page</a>. The public page cannot spend.
        </p>
      </section>
    </main>
  );
}
