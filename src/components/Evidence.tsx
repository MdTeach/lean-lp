'use client';
import { useEffect, useState } from 'react';
import type { QuotePair, QuoteSide, RunEvidence, TxRecord } from '@/lib/agent/evidence';
import { money } from '@/lib/format';

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const usd = (n: number | null | undefined) => (n == null ? 'no fill' : money(n));
const price = (n: number) => `$${n.toFixed(5)}`;

const VERDICT: Record<string, { label: string; tone: string }> = {
  improved: { label: 'Deposited and verified', tone: 'good' },
  compliant: { label: 'Already compliant, no deposit', tone: 'good' },
  refused: { label: 'Refused, nothing spent', tone: 'warn' },
  planned: { label: 'Simulation, not executed', tone: 'info' },
  'deposit-did-not-fix': { label: 'Deposited, still failing', tone: 'bad' },
  inconclusive: { label: 'Inconclusive, no decision', tone: 'bad' },
};

export function VerdictPill({ ev }: { ev: RunEvidence }) {
  const v = VERDICT[ev.decision.verdict] ?? { label: ev.decision.verdict, tone: 'info' };
  return <span className={`pill ${v.tone}`}>{v.label}</span>;
}

/** Signed distance from the reference value of the trade, in percent. */
export const devPct = (ev: RunEvidence, v: number) => (v / ev.brief.notionalUsd - 1) * 100;
const pct = (d: number) => `${d > 0 ? '+' : d < 0 ? '\u2212' : ''}${Math.abs(d).toFixed(2)}%`;

function Cell({ ev, s }: { ev: RunEvidence; s: QuoteSide | undefined }) {
  if (!s) return <td className="muted">not measured</td>;
  return (
    <td>
      <span className="num" title={s.ok && s.usd != null ? `$${s.usd}` : undefined}>{s.ok ? usd(s.usd) : 'no quote'}</span>{' '}
      {s.ok && s.usd != null ? <span className="tiny muted num">{pct(devPct(ev, s.usd))}</span> : null}{' '}
      <span className={`chip ${s.pass ? 'good' : 'bad'}`}>{s.pass ? 'pass' : 'fail'}</span>
      {!s.ok && s.error ? <div className="tiny muted">{s.error}</div> : null}
    </td>
  );
}

/** Before and after price impact of the trade against the tolerance band, one row per side. */
export function ImpactChart({ ev }: { ev: RunEvidence }) {
  const b = ev.before;
  if (!b || (!b.buy?.ok && !b.sell?.ok)) return null;
  const sim = !ev.after && ev.plan ? ev.plan.simulatedAfter : null;
  const after = ev.after?.buy?.ok && ev.after.sell?.ok ? { buy: ev.after.buy.usd!, sell: ev.after.sell.usd! } : sim ? { buy: sim.buyUsd, sell: sim.sellUsd } : null;
  const tol = ev.brief.toleranceBps / 100;
  // A side QuoterV2 cannot fill at all is drawn at the edge of the scale and labeled, not dropped.
  const side = (q: QuoteSide | undefined) => (q?.ok && q.usd != null ? devPct(ev, q.usd) : null);
  const rows = [
    { label: 'Buy', dir: 1, y: 52, before: side(b.buy), beforePass: !!b.buy?.pass, after: after && devPct(ev, after.buy), afterPass: ev.after?.buy?.pass ?? true },
    { label: 'Sell', dir: -1, y: 104, before: side(b.sell), beforePass: !!b.sell?.pass, after: after && devPct(ev, after.sell), afterPass: ev.after?.sell?.pass ?? true },
  ];
  const span = Math.max(tol * 2, ...rows.flatMap((r) => [Math.abs(r.before ?? 0), Math.abs(r.after ?? 0)]).map((d) => d * 1.15));
  const R = span < 1 ? Math.ceil(span * 4) / 4 : Math.ceil(span);
  const x = (d: number) => 330 + (Math.max(-R, Math.min(R, d)) / R) * 250;
  const tone = (pass: boolean) => ({ fill: pass ? 'var(--good)' : 'var(--bad)' });
  const desc = rows
    .map((r) => `${r.label} ${r.before == null ? 'no fill' : pct(r.before)} before${r.after != null ? `, ${pct(r.after)} after${sim ? ' (simulated)' : ''}` : ''}`)
    .join('; ');
  return (
    <figure className="impact">
      <svg viewBox="0 0 640 152" role="img" aria-label={`Price impact against the ${pct(tol).slice(1)} tolerance band. ${desc}.`}>
        <text x={x(0)} y={12} textAnchor="middle" className="ax band">allowed: within {tol}%</text>
        <rect x={x(-tol)} y={20} width={x(tol) - x(-tol)} height={110} style={{ fill: 'var(--good-bg)' }} />
        <line x1={x(0)} x2={x(0)} y1={20} y2={130} style={{ stroke: 'var(--muted)' }} strokeDasharray="3 4" />
        <line x1={x(-R)} x2={x(R)} y1={130} y2={130} style={{ stroke: 'var(--line)' }} />
        {[-R, 0, R].map((d) => (
          <text key={d} x={x(d)} y={146} textAnchor="middle" className="ax">{d === 0 ? 'reference' : `${d > 0 ? '+' : '\u2212'}${Math.abs(d)}%`}</text>
        ))}
        {rows.map((r) => (
          <g key={r.label}>
            <text x={0} y={r.y + 5} className="lbl">{r.label}</text>
            {r.after != null ? <line x1={x(r.before ?? r.dir * R)} x2={x(r.after)} y1={r.y} y2={r.y} style={{ stroke: 'var(--muted)' }} strokeWidth={2} /> : null}
            <circle cx={x(r.before ?? r.dir * R)} cy={r.y} r={7} style={tone(r.beforePass)} />
            <text x={x(r.before ?? r.dir * R)} y={r.y - 12} textAnchor={r.before == null ? (r.dir > 0 ? 'end' : 'start') : 'middle'} className="ax">
              {r.before == null ? 'no fill' : pct(r.before)}
            </text>
            {r.after != null ? (
              <>
                <rect x={x(r.after) - 7} y={r.y - 7} width={14} height={14} style={sim ? { fill: 'var(--card)', stroke: 'var(--good)', strokeWidth: 2 } : tone(r.afterPass)} />
                <text x={x(r.after)} y={r.y + 24} textAnchor="middle" className="ax">{pct(r.after)}</text>
              </>
            ) : null}
          </g>
        ))}
      </svg>
      <figcaption className="tiny muted">
        Price impact of the trade vs the reference. Circle: before{after ? (sim ? '. Hollow square: after the planned deposit, simulated.' : '. Square: after the deposit, re-quoted on chain.') : '.'} 
      </figcaption>
    </figure>
  );
}

export function QuoteTable({ ev, afterLabel = 'After deposit' }: { ev: RunEvidence; afterLabel?: string }) {
  const simAfter = !ev.after && ev.plan ? ev.plan.simulatedAfter : null;
  return (
    <div className="table-wrap">
    <table className="quotes">
      <thead>
        <tr>
          <th>{ev.quantity.display}</th>
          <th>Limit</th>
          <th>Before (QuoterV2)</th>
          <th>{ev.after ? `${afterLabel} (QuoterV2)` : simAfter ? 'After, simulated only' : 'After'}</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>Customer buys: pays</td>
          <td className="num">at most {usd(ev.thresholds.buyMaxUsd)}</td>
          <Cell ev={ev} s={ev.before?.buy} />
          {ev.after ? <Cell ev={ev} s={ev.after.buy} /> : <td className="muted num">{simAfter ? usd(simAfter.buyUsd) + ' (model)' : 'no deposit'}</td>}
        </tr>
        <tr>
          <td>Customer sells: receives</td>
          <td className="num">at least {usd(ev.thresholds.sellMinUsd)}</td>
          <Cell ev={ev} s={ev.before?.sell} />
          {ev.after ? <Cell ev={ev} s={ev.after.sell} /> : <td className="muted num">{simAfter ? usd(simAfter.sellUsd) + ' (model)' : 'no deposit'}</td>}
        </tr>
      </tbody>
    </table>
    </div>
  );
}

/** Re-checks a transaction live: Hedera ones against the public mirror node, local ones through this server. */
export function TxLink({ tx }: { tx: TxRecord }) {
  const [state, setState] = useState<'checking' | 'ok' | 'missing' | 'error'>('checking');
  const [result, setResult] = useState('');
  useEffect(() => {
    const local = tx.txId.startsWith('0x');
    const id = local ? tx.txId : tx.txId.replace('@', '-').replace(/\.(\d+)$/, '-$1');
    const check = async () => {
      try {
        // Hedera transactions are checked straight against the public mirror node; local ones via this server's anvil.
        let r = local ? null : await fetch(`${MIRROR}/api/v1/transactions/${id}`).catch(() => null);
        if (!r) r = await fetch(`/api/tx?id=${encodeURIComponent(id)}`);
        const j = await r.json();
        const res = j.transactions?.[0]?.result ?? j.result;
        if (!res) return setState('missing');
        setResult(res);
        setState(res === 'SUCCESS' ? 'ok' : 'error');
      } catch {
        setState('error');
      }
    };
    check();
  }, [tx.txId]);
  return (
    <li className="tx">
      <span>{tx.label}</span>
      {tx.hashscan ? (
        <a href={tx.hashscan} target="_blank" rel="noreferrer" className="mono">
          {tx.txId}
        </a>
      ) : (
        <span className="mono">{tx.txId}</span>
      )}
      <span className={`chip ${state === 'ok' ? 'good' : state === 'checking' ? 'info' : 'bad'}`}>
        {state === 'checking' ? 'checking' : state === 'ok' ? (tx.txId.startsWith('0x') ? 'SUCCESS, verified on the local chain' : 'SUCCESS, verified live') : state === 'missing' ? 'not found' : result || 'check failed'}
      </span>
    </li>
  );
}

export function EvidenceCard({ ev, title }: { ev: RunEvidence; title?: string }) {
  const p = ev.plan;
  return (
    <article className="card">
      <header className="card-head">
        <div>
          {title ? <div className="eyebrow">{title}</div> : null}
          <h3>{ev.decision.headline}</h3>
        </div>
        <VerdictPill ev={ev} />
      </header>
      {ev.brief.text ? <p className="brief-line">&ldquo;{ev.brief.text}&rdquo;</p> : null}
      <p className="read-as tiny">
        Read as: budget <b>{usd(ev.brief.budgetUsd)}</b> · trade <b>{usd(ev.brief.notionalUsd)}</b> · tolerance{' '}
        <b>{ev.brief.toleranceBps / 100}%</b> ({ev.brief.toleranceBps} bps)
      </p>
      <ImpactChart ev={ev} />
      <QuoteTable ev={ev} />
      {/* The table already states improved and compliant results; their reasons only repeat it. */}
      {ev.decision.verdict === 'improved' || ev.decision.verdict === 'compliant' ? null : (
        <ul className="reasons">
          {ev.decision.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
      {p && (
        <dl className="plan">
          <div>
            <dt>Position chosen</dt>
            <dd>
              {p.amountBaseDisplay} + {p.amountQuoteDisplay}
            </dd>
          </div>
          <div>
            <dt>Price range</dt>
            <dd>
              {price(p.priceLowerUsd)} to {price(p.priceUpperUsd)}
            </dd>
          </div>
          <div>
            <dt>Inventory used</dt>
            <dd>
              {usd(p.costUsd)} of {usd(p.budgetUsd)} ({((p.costUsd / p.budgetUsd) * 100).toFixed(1)}%)
            </dd>
          </div>
          <div>
            <dt>Ranges searched</dt>
            <dd>{p.candidatesSearched}</dd>
          </div>
        </dl>
      )}
      {ev.transactions.length > 0 ? (
        <>
          <h4>{ev.transactions[0]?.txId.startsWith('0x') ? 'Transactions on the local anvil chain' : 'Transactions on Hedera testnet'}</h4>
          <ul className="txs">
            {ev.transactions.map((t) => (
              <TxLink key={t.txId} tx={t} />
            ))}
          </ul>
          {ev.fees.mintFeeHbar ? <p className="tiny muted">SaucerSwap position fee {ev.fees.mintFeeHbar} HBAR plus gas, paid by the operator and excluded from the budget.</p> : null}
        </>
      ) : (
        <p className="tiny muted">{ev.mode === 'dry-run' ? 'Dry run: no transaction was sent.' : 'No transaction was sent.'}</p>
      )}
      <details>
        <summary>Agent trace ({ev.trace.length} steps)</summary>
        <ol className="trace">
          {ev.trace.map((t, i) => (
            <li key={i}>
              <span className="mono tiny muted">{t.at.slice(11, 19)}Z</span> {t.step}
            </li>
          ))}
        </ol>
      </details>
      <p className="tiny muted">
        {ev.mode === 'dry-run' ? (
          <>Planned {new Date(ev.createdAt).toUTCString()} · not saved</>
        ) : (
          <>
            Recorded {new Date(ev.createdAt).toUTCString()} · evidence file <span className="mono">{ev.id}.json</span>
          </>
        )}
      </p>
    </article>
  );
}

export function LiveQuotes({ pair }: { pair: QuotePair }) {
  return (
    <p className="tiny muted">
      Pool price {price(pair.spotUsd)} · quoted {new Date(pair.takenAt).toUTCString()}
    </p>
  );
}
