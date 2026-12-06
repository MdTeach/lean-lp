import { Operator } from '@/components/Operator';
import { loadMarket } from '@/lib/config';
import { executionStatus } from '@/lib/server';

export const dynamic = 'force-dynamic';

export default function OperatorPage() {
  const status = executionStatus();
  const chain = loadMarket()?.network === 'local' ? 'the local anvil chain' : 'testnet';
  return (
    <main>
      <section className="hero">
        <div className="eyebrow">Authorized execution · {chain}</div>
        <h1>Operator</h1>
        <p className="lede">Runs a brief with execution on. Spends inventory on {chain} from the server&apos;s signer. Requires the admin token.</p>
        <p className="muted"><a href="/">Back to the evidence page</a></p>
      </section>
      {status.enabled ? (
        <Operator chain={chain} />
      ) : (
        <div className="card">
          <h3>Execution is disabled on this server</h3>
          <ul className="reasons">{status.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
          <p className="tiny muted">This is the expected state for a public deployment.</p>
        </div>
      )}
    </main>
  );
}
