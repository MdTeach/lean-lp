'use client';
import { useState } from 'react';
import type { RunEvidence } from '@/lib/agent/evidence';
import { EvidenceCard } from './Evidence';

export function Operator({ chain }: { chain: string }) {
  const [token, setToken] = useState('');
  const [text, setText] = useState(
    'Use at most $10,000 of inventory. Let customers buy or sell the same $500 worth of our token at no more than 1% worse than our reference price.',
  );
  const [ev, setEv] = useState<RunEvidence | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!confirm('Execute this brief? It can spend the operator inventory on the configured chain.')) return;
    setBusy(true);
    setErr('');
    setEv(null);
    try {
      const r = await fetch('/api/execute', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ text }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      setEv(j.evidence);
      setSaved(j.saved);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="stack">
      <div className="card">
        <label className="eyebrow" htmlFor="tok">Admin token</label>
        <input id="tok" type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" />
        <label className="eyebrow" htmlFor="b">Brief</label>
        <textarea id="b" rows={3} value={text} onChange={(e) => setText(e.target.value)} />
        <div className="row">
          <span className="spacer" />
          <button onClick={run} disabled={busy || !token}>{busy ? 'Executing (up to 2 min)...' : `Execute on ${chain === 'testnet' ? 'testnet' : 'local chain'}`}</button>
        </div>
        {err ? <p className="error">{err}</p> : null}
        {saved ? <p className="tiny muted">Saved to {saved}</p> : ev ? <p className="tiny muted">Could not write evidence on this host; commit the JSON from the API response.</p> : null}
      </div>
      {ev ? <EvidenceCard ev={ev} title="Executed run" /> : null}
    </div>
  );
}
