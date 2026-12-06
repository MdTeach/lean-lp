// Runs the agent on a brief against the configured testnet market and saves the evidence file.
// Usage:
//   npm run agent -- "Use at most $10,000 ..."            dry run (no key needed, nothing spent)
//   npm run agent -- --execute "Use at most $10,000 ..."  executes with the operator key in .env.local
import './env';
import path from 'node:path';
import { runBrief } from '../src/lib/agent/agent';
import { briefsFor, parseBrief } from '../src/lib/agent/brief';
import { saveEvidence } from '../src/lib/agent/evidence';
import { ROOT, loadMarket } from '../src/lib/config';
import { mirrorChain } from '../src/lib/hedera/chain';
import { executorFor } from '../src/lib/executors';

async function main() {
  const args = process.argv.slice(2);
  const execute = args.includes('--execute');
  const save = execute || args.includes('--save');
  const m = loadMarket();
  const text = args.filter((a) => !a.startsWith('--')).join(' ') || briefsFor(m).default;
  if (!m) throw new Error('No config/market.testnet.json. Run `npm run setup` first.');
  const brief = parseBrief(text);
  if ('error' in brief) throw new Error(brief.error);

  let executor = null;
  if (execute) {
    executor = await executorFor(m);
    if (!executor) throw new Error('--execute needs HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY in .env.local');
  }
  const ev = await runBrief(brief, m, mirrorChain(m), executor, { execute });
  for (const t of ev.trace) console.log(`- ${t.step}`);
  for (const tx of ev.transactions) console.log(`  tx ${tx.label}: ${tx.status} ${tx.hashscan}`);
  console.log(`\nverdict: ${ev.decision.verdict}${ev.decision.refusal ? ` (${ev.decision.refusal})` : ''}`);
  if (save) console.log(`evidence: ${path.relative(ROOT, saveEvidence(ev))}`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
