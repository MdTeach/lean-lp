export interface Brief {
  text: string;
  budgetUsd: number;
  notionalUsd: number;
  toleranceBps: number;
}

export const DEFAULT_BRIEF_TEXT =
  'Use at most $10,000 of inventory. Let customers buy or sell the same $500 worth of our token at no more than 1% worse than our reference price.';

export const MAX_BRIEF_CHARS = 1000;

/** The briefs the page, the presets and the demo script use; a market config can replace them to fit its scale. */
export interface DemoBriefs {
  default: string;
  smallBudget: string;
  belowFee: string;
  bigger: string;
}

export const DEFAULT_BRIEFS: DemoBriefs = {
  default: DEFAULT_BRIEF_TEXT,
  smallBudget: 'Use at most $300 of inventory. Let customers buy or sell the same $500 worth of our token at no more than 1% worse than our reference price.',
  belowFee: 'Use at most $10,000 of inventory. Let customers buy or sell the same $500 worth of our token at no more than 0.1% worse than our reference price.',
  bigger: 'Use at most $10,000 of inventory. Let customers buy or sell the same $2,000 worth of our token at no more than 0.5% worse than our reference price.',
};

export const briefsFor = (m: { briefs?: DemoBriefs } | null | undefined): DemoBriefs => m?.briefs ?? DEFAULT_BRIEFS;

const NUM = String.raw`\d[\d,]*(?:\.\d+)?|\.\d+`;
// Words may follow a space; single letters must touch the number ("$5k", not "$500 b/c" or "$500 m.").
const SCALE = String.raw`(?:\s*(thousand|million|billion)\b|(k|mm|mn|m|bn|b)(?![\w/]))?`;
// A sign is a "-" touching the amount and not part of a range or a word: "-$5", "$-5", but not "budget - $5", "1-2%".
const SIGN = String.raw`((?<![\w.%])-)?`;
// "$10,000", "$ 1.5 million", "$-5"   and   "10,000 USD", "2k dollars", "500$"
const DOLLAR_FIRST = new RegExp(String.raw`${SIGN}\$\s*(-)?(${NUM})${SCALE}`, 'gi');
const DOLLAR_AFTER = new RegExp(String.raw`${SIGN}(?<![\w.$])(${NUM})${SCALE}\s*(?:\$|usdc?\b|dollars?\b)`, 'gi');
const PERCENT = new RegExp(String.raw`${SIGN}(?<![\w.])(${NUM})\s*(%|per\s?cent\b|bps\b|bp\b|basis\s+points?\b)`, 'gi');
const PCT_UNIT = String.raw`\s*(?:%|per\s?cent\b|bps?\b|basis\s+points?\b)`;
const RANGE = new RegExp(String.raw`\d(?:${PCT_UNIT})?\s*(?:-|–|to)\s*\.?\d[\d.]*${PCT_UNIT}`, 'i');

const MULTIPLIER: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, mn: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 };

const BUDGET_WORDS = /\b(inventory|budget|capital|treasury|deploy|spend|liquidity|use|allocate|commit)\b/g;
const TRADE_WORDS = /\b(worth|buy|buys|sell|sells|trade|trades|order|orders|customers?|swap|swaps|size|purchase)\b/g;
const TOLERANCE_WORDS = /\b(worse|within|slippage|tolerance|tolerate|deviat\w*|off|away|reference|impact|no more than|at most)\b/;

interface Hit {
  value: number;
  index: number;
  end: number;
  negative: boolean;
}

/** Sentence-like spans: amounts are only classified by words in their own clause. */
function clauseAround(text: string, index: number, end: number) {
  const boundary = /[;!?\n]|\.(?=\s|$)/g;
  let start = 0;
  let stop = text.length;
  for (const b of text.matchAll(boundary)) {
    if (b.index! < index) start = b.index! + 1;
    else if (b.index! >= end) {
      stop = b.index!;
      break;
    }
  }
  return { start, stop };
}

/** Distance to the nearest keyword of a class in the clause; words after the amount count 1.5x as far. */
function nearest(text: string, hit: Hit, words: RegExp) {
  const { start, stop } = clauseAround(text, hit.index, hit.end);
  let best = Infinity;
  for (const w of text.slice(start, stop).toLowerCase().matchAll(words)) {
    const at = start + w.index!;
    const d = at < hit.index ? hit.index - (at + w[0].length) : (at - hit.end) * 1.5;
    best = Math.min(best, d);
  }
  return best;
}

function scan(text: string, re: RegExp, numGroup: number, scaleGroup: number, signGroups: number[]): Hit[] {
  const out: Hit[] = [];
  for (const m of text.matchAll(re)) {
    const scale = (m[scaleGroup] ?? m[scaleGroup + 1])?.toLowerCase();
    out.push({
      value: Number(m[numGroup].replace(/,/g, '')) * (scale ? MULTIPLIER[scale] : 1),
      index: m.index!,
      end: m.index! + m[0].length,
      negative: signGroups.some((g) => !!m[g]),
    });
  }
  return out;
}

/**
 * Reads budget, trade size and tolerance from a plain-English brief. Each dollar amount is classified by the nearest
 * budget or trade word in its own clause; the tolerance is the percentage worded as a tolerance. Anything ambiguous
 * is an error naming what to fix, never a guess.
 */
export function parseBrief(text: string): Brief | { error: string } {
  if (!text.trim()) return { error: 'Write a brief, for example: ' + DEFAULT_BRIEF_TEXT };
  if (text.length > MAX_BRIEF_CHARS) return { error: `Keep the brief under ${MAX_BRIEF_CHARS.toLocaleString('en-US')} characters.` };
  // Comma not followed by exactly three digits ("1,5%", "$1,0000"), or dots as thousands ("$1.000", "$10.000,00").
  const badComma = /\d,(?!\d{3}(?!\d))\d/.test(text);
  const dotThousands = /\$\s*\d{1,3}(?:\.\d{3})+(?![\d,.]*\d)|\d\.\d{3}(?:,\d|\.\d{3})|\d{1,3}(?:\.\d{3})+\s*(?:\$|usd|dollars)/i.test(text);
  if (badComma || dotThousands) return { error: 'Write numbers as 10,000.50, with commas for thousands and a dot for decimals.' };
  if (/(?<![\w.])\d+(?:\.\d+)?[eE][+-]?\d/.test(text)) return { error: 'Write amounts in plain digits, for example $1,000,000 or $1 million.' };
  if (RANGE.test(text)) return { error: 'Name one tolerance, not a range: for example "within 1% of our reference price".' };

  const first = scan(text, DOLLAR_FIRST, 3, 4, [1, 2]);
  const after = scan(text, DOLLAR_AFTER, 2, 3, [1]).filter((a) => !first.some((f) => a.index < f.end && f.index < a.end));
  const amounts = [...first, ...after].sort((a, b) => a.index - b.index);
  if (amounts.some((a) => a.negative)) return { error: 'Amounts must be positive.' };
  if (amounts.length < 2) return { error: 'Name two dollar amounts: an inventory budget and a trade size (for example $10,000 and $500).' };

  const classified = amounts.map((a) => {
    const b = nearest(text, a, BUDGET_WORDS);
    const t = nearest(text, a, TRADE_WORDS);
    return { ...a, kind: b === Infinity && t === Infinity ? 'unknown' : b < t ? 'budget' : 'trade' };
  });
  const distinct = (kind: string) => [...new Set(classified.filter((a) => a.kind === kind).map((a) => a.value))];
  let budgets = distinct('budget');
  let trades = distinct('trade');
  const unknown = distinct('unknown');
  if (budgets.length > 1) return { error: `The brief names more than one budget (${budgets.map(fmt).join(', ')}). Name one.` };
  if (trades.length > 1)
    return { error: `The brief names more than one trade size (${trades.map(fmt).join(', ')}). The agent tests buying and selling the same size, so name one.` };
  const unsure = { error: 'Could not tell which amount is the budget and which is the trade size. Say "budget $X" and "trades of $Y".' };
  if (budgets.length + trades.length === 1) {
    // One labelled amount: a single unlabelled one is the other kind, whatever its size.
    if (unknown.length !== 1) return unsure;
    if (budgets.length) trades = unknown;
    else budgets = unknown;
  } else if (budgets.length === 0 || trades.length === 0) {
    // Only two plain amounts with no telling words: the larger is the budget.
    const all = [...new Set(amounts.map((a) => a.value))].sort((a, b) => b - a);
    if (all.length !== 2) return unsure;
    budgets = [all[0]];
    trades = [all[1]];
  } else if (unknown.length) {
    return { error: `Not sure what ${unknown.map(fmt).join(', ')} is for. Keep to one budget and one trade size.` };
  }

  const pcts = [...text.matchAll(PERCENT)].map((m) => {
    const value = Number(m[2].replace(/,/g, ''));
    const { start, stop } = clauseAround(text, m.index!, m.index! + m[0].length);
    return {
      negative: !!m[1],
      bps: /^b/i.test(m[3]) ? value : value * 100,
      isTolerance: TOLERANCE_WORDS.test(text.slice(start, stop).toLowerCase()),
    };
  });
  if (pcts.some((p) => p.negative)) return { error: 'The tolerance must be positive.' };
  const worded = [...new Set(pcts.filter((p) => p.isTolerance).map((p) => p.bps))];
  const candidates = worded.length ? worded : [...new Set(pcts.map((p) => p.bps))];
  if (candidates.length === 0) return { error: 'Name a tolerance, for example "no more than 1% worse than our reference price" or "within 50 bps".' };
  if (candidates.length > 1)
    return { error: `The brief has more than one tolerance (${candidates.map((b) => `${b / 100}%`).join(', ')}). Name one, for example "within 1% of our reference price".` };

  return validateBrief({ text, budgetUsd: budgets[0], notionalUsd: trades[0], toleranceBps: candidates[0] });
}

const fmt = (v: number) => `$${v.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

export function validateBrief(b: Brief): Brief | { error: string } {
  const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  if (!finite(b.budgetUsd) || b.budgetUsd < 0.01 || b.budgetUsd > 1_000_000) return { error: 'Budget must be between $0.01 and $1,000,000.' };
  if (!finite(b.notionalUsd) || b.notionalUsd < 0.01 || b.notionalUsd > 100_000) return { error: 'Trade size must be between $0.01 and $100,000.' };
  if (!finite(b.toleranceBps) || b.toleranceBps <= 0 || b.toleranceBps >= 5000) return { error: 'Tolerance must be above 0% and below 50%.' };
  return b;
}

export const briefToText = (b: Omit<Brief, 'text'>) =>
  `Use at most $${b.budgetUsd.toLocaleString('en-US')} of inventory. Let customers buy or sell the same $${b.notionalUsd.toLocaleString(
    'en-US',
  )} worth of our token at no more than ${b.toleranceBps / 100}% worse than our reference price.`;
