import { describe, expect, it } from 'vitest';
import { parseBrief } from '../src/lib/agent/brief';

const read = (text: string) => {
  const b = parseBrief(text);
  return 'error' in b ? b : { budget: b.budgetUsd, trade: b.notionalUsd, bps: b.toleranceBps };
};

// Each case here was once read silently wrong (QA round 1); a misread must now be right or a clear error.
describe('parseBrief: no silent misreads', () => {
  it.each([
    ['takes the percentage worded as a tolerance, not the first one', 'We hold 20% of supply. Use at most $10,000 of inventory so customers can trade $500 worth within 0.5% of our reference price.', { budget: 10_000, trade: 500, bps: 50 }],
    ['reads ".5%" as half a percent', 'Use at most $10,000; customers trade $500 worth within .5% of reference.', { budget: 10_000, trade: 500, bps: 50 }],
    ['classifies amounts within their own clause', 'Customers trade up to $500; keep inventory at $10,000; within 1% of reference.', { budget: 10_000, trade: 500, bps: 100 }],
    ['joins clauses with "and"', 'Use at most $10,000 and let customers trade $500 worth within 1% of our price.', { budget: 10_000, trade: 500, bps: 100 }],
    ['ignores a word starting with k after an amount', 'Use at most $10,000 kept aside; customers buy $500 worth within 1% of reference.', { budget: 10_000, trade: 500, bps: 100 }],
    ['reads millions', 'Budget $0.5 million; customers trade $5k worth within 1%.', { budget: 500_000, trade: 5000, bps: 100 }],
    ['reads USD and dollars after the number, and bp', 'Inventory 10,000 USD. Customer trades of 500 dollars, within 50 bp of reference.', { budget: 10_000, trade: 500, bps: 50 }],
    ['falls back to larger-is-budget only for two bare amounts', '$10,000 and $500 within 1%', { budget: 10_000, trade: 500, bps: 100 }],
  ])('%s', (_name, text, want) => {
    expect(read(text)).toEqual(want);
  });

  it.each([
    ['$1.5 million is over the cap, not $1.50', 'Budget $1.5 million, customers trade $5k worth within 1%.', /Budget must be/],
    ['scientific notation', 'Budget $1e12, trades $500 within 1%.', /plain digits/],
    ['European number format', 'Usa como máximo $10.000,00 de inventario; clientes compran $500 con 1%.', /commas for thousands/],
    ['negative amounts', 'Use at most -$10,000; customers buy $500 worth within 1%.', /positive/],
    ['two trade sizes', 'Use at most $10,000; customers buy $500 worth or sell $2,000 worth within 1%.', /more than one trade size/],
    ['two tolerances', 'Use at most $10,000; customers trade $500 worth within 1% or 2% of reference.', /more than one tolerance/],
    ['trades under $0.01', 'Use at most $10,000; customers trade $0.000001 worth within 1%.', /Trade size must be/],
    ['empty text', '   ', /Write a brief/],
    ['text over the length limit', 'x'.repeat(1001), /under 1,000 characters/],
  ])('rejects %s with a clear error', (_name, text, msg) => {
    const r = parseBrief(text);
    expect(r).toHaveProperty('error');
    expect((r as { error: string }).error).toMatch(msg);
  });
});

// QA round 2: misreads introduced by or surviving the round-1 parser.
describe('parseBrief: round 2', () => {
  it.each([
    ['a labelled budget beats larger-is-budget', 'Budget $500. Also $2,000 at most 1% off reference.', { budget: 500, trade: 2000, bps: 100 }],
    ['a labelled trade beats larger-is-budget', 'Customers trade $20,000 worth; $5,000 is fine. Within 1%.', { budget: 5000, trade: 20_000, bps: 100 }],
    ['a spaced dash is not a minus', 'Inventory budget - $10,000. Customers trade $500 worth within 1%.', { budget: 10_000, trade: 500, bps: 100 }],
    ['"b/c" after an amount is not billions', 'Use at most $10,000; customers trade $500 b/c that is typical, within 1%.', { budget: 10_000, trade: 500, bps: 100 }],
    ['"m." after an amount is not millions', 'Use at most $10,000; customers trade $500 m. within 1%.', { budget: 10_000, trade: 500, bps: 100 }],
    ['a touching k still scales', 'Budget $10k. Customers trade $5k. Within 1%.', { budget: 10_000, trade: 5000, bps: 100 }],
    ['hex ids are not scientific notation', 'Pool 0x1e3f. Use at most $10,000; customers trade $500 worth within 1%.', { budget: 10_000, trade: 500, bps: 100 }],
  ])('%s', (_name, text, want) => {
    expect(read(text)).toEqual(want);
  });

  it.each([
    ['a decimal comma in a percentage', 'Budget $10,000. Customers buy or sell $500 worth within 1,5% of reference.', /commas for thousands/],
    ['a decimal comma in an amount', 'Budget $10,5 thousand; customers trade $500 within 1%.', /commas for thousands/],
    ['dot thousands without cents', 'Budget $1.000. Customers trade $500 worth within 1%.', /commas for thousands/],
    ['Spanish dot thousands', 'Usa como máximo $10.000 de inventario; clientes compran $500 con 1%.', /commas for thousands/],
    ['a tolerance range', 'Use at most $10,000; customers trade $500 worth within 1-2%.', /not a range/],
    ['a worded tolerance range', 'Use at most $10,000; customers trade $500 worth within 10 to 15 bps.', /not a range/],
  ])('rejects %s', (_name, text, msg) => {
    const r = parseBrief(text);
    expect(r).toHaveProperty('error');
    expect((r as { error: string }).error).toMatch(msg);
  });
});
