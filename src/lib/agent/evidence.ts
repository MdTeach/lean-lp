import fs from 'node:fs';
import path from 'node:path';
import { EVIDENCE_DIR } from '../config';

/** Quote-token amounts are decimal strings of smallest units; bigint does not survive JSON. */
export interface QuoteSide {
  ok: boolean;
  amount: string | null;
  usd: number | null;
  limitUsd: number;
  pass: boolean;
  error?: string;
  /** True when the quote could not be fetched at all (as opposed to the pool not filling it). */
  unavailable?: boolean;
}

export interface QuotePair {
  source: 'QuoterV2 on chain' | 'local simulator';
  takenAt: string;
  buy: QuoteSide; // cost to buy qty
  sell: QuoteSide; // proceeds from selling qty
  pass: boolean;
  spotUsd: number;
  activeLiquidity: string;
}

export type Verdict =
  | 'compliant' // already meets the brief, nothing spent
  | 'improved' // deposit executed and the on-chain re-quote passes
  | 'deposit-did-not-fix' // deposit executed but the re-quote still fails (reported, not hidden)
  | 'planned' // dry run: a deposit would be needed and fits the budget; nothing executed
  | 'refused' // infeasible: nothing spent
  | 'inconclusive'; // quotes or state could not be read; no decision

export type RefusalCode = 'fee-exceeds-tolerance' | 'mispriced' | 'over-budget' | 'insufficient-inventory' | 'model-mismatch';

export interface TxRecord {
  label: string;
  txId: string;
  hashscan: string;
  status: string;
  consensusTimestamp?: string;
}

export interface PositionPlan {
  tickLower: number;
  tickUpper: number;
  priceLowerUsd: number;
  priceUpperUsd: number;
  liquidity: string;
  amountBase: string;
  amountQuote: string;
  amountBaseDisplay: string;
  amountQuoteDisplay: string;
  costUsd: number;
  budgetUsd: number;
  candidatesSearched: number;
  simulatedAfter: { buyUsd: number; sellUsd: number };
}

export interface RunEvidence {
  id: string;
  createdAt: string;
  mode: 'executed' | 'dry-run';
  brief: { text: string; budgetUsd: number; notionalUsd: number; toleranceBps: number };
  market: {
    poolId: string;
    poolEvm: string;
    feePips: number;
    base: { id: string; symbol: string; refUsd: number };
    quote: { id: string; symbol: string; refUsd: number };
    referenceLabel: string;
  };
  quantity: { units: string; display: string; refUsd: number };
  thresholds: { buyMaxUsd: number; sellMinUsd: number; note: string };
  before: QuotePair | null;
  decision: { verdict: Verdict; refusal?: RefusalCode; headline: string; reasons: string[] };
  plan?: PositionPlan;
  transactions: TxRecord[];
  after?: QuotePair;
  fees: { mintFeeHbar?: string; note: string };
  trace: { at: string; step: string }[];
}

export function saveEvidence(e: RunEvidence, dir = EVIDENCE_DIR) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${e.id}.json`);
  fs.writeFileSync(file, JSON.stringify(e, null, 2) + '\n');
  return file;
}

export function listEvidence(dir = EVIDENCE_DIR): RunEvidence[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => {
      // One unreadable file must not take down the page or the API.
      try {
        return [JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as RunEvidence];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
