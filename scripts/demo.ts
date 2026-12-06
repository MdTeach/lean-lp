// Records the evidence the public page shows, in order, against the configured testnet market:
//   1. a $300 budget on the thin market      -> refused, over budget (must run before the deposit fixes the market)
//   2. default brief on the thin market      -> deposit, verified by re-quote
//   3. the same brief again                  -> already compliant, nothing spent
//   4. a 0.1% tolerance under a 0.15% fee    -> refused on structure
// Usage: npm run demo   (needs the operator key in .env.local; spends testnet inventory and HBAR)
import './env';
import path from 'node:path';
import { runBrief } from '../src/lib/agent/agent';
import { briefsFor, parseBrief, type Brief } from '../src/lib/agent/brief';
import { saveEvidence } from '../src/lib/agent/evidence';
import { ROOT, loadMarket } from '../src/lib/config';
import { mirrorChain } from '../src/lib/hedera/chain';
import { executorFor } from '../src/lib/executors';


async function main() {
  const m = loadMarket();
  if (!m) throw new Error('Run `npm run setup` first.');
  const executor = await executorFor(m);
  if (!executor) throw new Error('Needs HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY in .env.local');
  const b = briefsFor(m);
  for (const text of [b.smallBudget, b.default, b.default, b.belowFee]) {
    const ev = await runBrief(parseBrief(text) as Brief, m, mirrorChain(m), executor, { execute: true });
    const file = saveEvidence(ev);
    console.log(`${ev.decision.verdict.padEnd(12)} ${ev.decision.headline}`);
    for (const tx of ev.transactions) console.log(`             ${tx.label}: ${tx.status} ${tx.hashscan}`);
    console.log(`             -> ${path.relative(ROOT, file)}`);
    if (ev.decision.verdict === 'inconclusive' || ev.decision.verdict === 'deposit-did-not-fix') process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
