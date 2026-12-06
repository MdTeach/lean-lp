'use client';
import type { PresetBriefs } from '@/lib/agent/brief';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunEvidence } from '@/lib/agent/evidence';
import { EvidenceCard, ImpactChart, LiveQuotes, QuoteTable, VerdictPill } from './Evidence';

async function call(url: string, init?: RequestInit): Promise<RunEvidence> {
  const r = await fetch(url, init);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

/** Re-quotes the default brief against the pool right now. Read-only. */
export function LiveCheck() {
  const [ev, setEv] = useState<RunEvidence | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setBusy(true);
    setErr('');
    try {
      setEv(await call('/api/plan'));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  return (
    <div className="card">
      <header className="card-head">
        <div>
          <div className="eyebrow">Live, read-only</div>
          <h3>{ev ? ev.decision.headline : busy ? 'Quoting the pool...' : 'Live check'}</h3>
        </div>
        <div className="row">
          {ev ? <VerdictPill ev={ev} /> : null}
          <button onClick={load} disabled={busy}>
            {busy ? 'Quoting...' : 'Re-check now'}
          </button>
        </div>
      </header>
      {err ? <p className="error">{err}</p> : null}
      {ev ? (
        <>
          <ImpactChart ev={ev} />
          <QuoteTable ev={ev} />
          {ev.before ? <LiveQuotes pair={ev.before} /> : null}
          <p className="tiny muted">The default brief, re-quoted through QuoterV2 just now. This never spends.</p>
        </>
      ) : null}
    </div>
  );
}

const presetList = (b: PresetBriefs) => [
  { label: 'Default brief', text: b.default },
  { label: 'Small budget', text: b.smallBudget },
  { label: 'Tolerance below fee', text: b.belowFee },
  { label: 'Bigger trades', text: b.bigger },
];

/** Lets a visitor try any brief against the live pool. Always a dry run. */
export function DryRun({ presets }: { presets: PresetBriefs }) {
  const PRESETS = presetList(presets);
  const [text, setText] = useState(PRESETS[0].text);
  const [ev, setEv] = useState<RunEvidence | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const result = useRef<HTMLDivElement>(null);
  const run = async (brief = text) => {
    setBusy(true);
    setErr('');
    setEv(null);
    try {
      setEv(await call('/api/plan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: brief }) }));
      requestAnimationFrame(() => result.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="stack">
      <div className="card">
        <label htmlFor="brief" className="eyebrow">
          Issuer brief (plain English)
        </label>
        <textarea
          id="brief"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !busy) run();
          }}
          rows={3}
        />
        <div className="row wrap">
          {PRESETS.map((p) => (
            <button
              key={p.label}
              className="ghost"
              disabled={busy}
              onClick={() => {
                setText(p.text);
                run(p.text);
              }}
            >
              {p.label}
            </button>
          ))}
          <span className="spacer" />
          <button onClick={() => run()} disabled={busy} title="Cmd/Ctrl + Enter">
            {busy ? 'Planning...' : 'Plan (dry run)'}
          </button>
        </div>
        {err ? <p className="error">{err}</p> : null}
      </div>
      <div ref={result} aria-live="polite">{ev ? <EvidenceCard ev={ev} title="Dry run against the live pool" /> : null}</div>
    </div>
  );
}
