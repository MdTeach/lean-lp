// Sets up the testnet demo on a 10 HBAR budget. Creating tokens ($1 each) and a pool ($10) costs about 250 HBAR,
// so this uses an existing SaucerSwap V2 pool instead: WHBAR/USDC at the 0.15% fee tier, thin enough that a
// $0.30 trade fails a 1% brief. It wraps a few HBAR into WHBAR and approves the position manager for WHBAR and
// USDC in one allowance transaction. The USDC (Circle's testnet USDC, 0.0.429274) comes free from
// faucet.circle.com; no HBAR pool sells it without moving the demo pool's own price. Every contract call's gas is
// estimated on the mirror node first, because Hedera charges at least 80% of the gas limit.
//
// Usage: npm run setup:budget -- --dry     estimates only, sends nothing
//        npm run setup:budget              spends at most BUDGET_HBAR (default 10) including the inventory
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import type { DemoBriefs } from '../src/lib/agent/brief';
import type { TxRecord } from '../src/lib/agent/evidence';
import { HASHSCAN_TESTNET, MARKET_FILE, MIRROR_TESTNET, ROOT, SAUCERSWAP_TESTNET, idToEvm, type MarketConfig } from '../src/lib/config';
import { approveAll, estimateGas, executeContract, must, operatorFromEnv, withEvm, type Operator } from '../src/lib/hedera/executor';
import { mirrorCaller, mirrorGet, readPool } from '../src/lib/hedera/mirror';
import './env';

const POOL = '0x80a50f005517ff37550a9315fd8cd790b2bd1860'; // SaucerSwap V2 WHBAR/USDC 0.15%
const WHBAR = { token: '0.0.15058', contract: '0.0.15057' };
const USDC = '0.0.429274';
const WRAP_TINYBAR = 400_000_000n; // 4 HBAR -> WHBAR inventory
const MIN_USDC = 300_000n; // 0.30 USDC
const BUDGET_TINYBAR = BigInt(Math.round(Number(process.env.BUDGET_HBAR ?? 10) * 1e8));

const WHBAR_ABI = new ethers.Interface(['function deposit() payable']);

const BRIEFS: DemoBriefs = {
  default: 'Use at most $0.50 of inventory. Let customers buy or sell the same $0.30 worth of HBAR at no more than 1% worse than our reference price.',
  smallBudget: 'Use at most $0.20 of inventory. Let customers buy or sell the same $0.30 worth of HBAR at no more than 1% worse than our reference price.',
  belowFee: 'Use at most $0.50 of inventory. Let customers buy or sell the same $0.30 worth of HBAR at no more than 0.1% worse than our reference price.',
  bigger: 'Use at most $5 of inventory. Let customers buy or sell the same $1 worth of HBAR at no more than 1% worse than our reference price.',
};

const hbar = (t: bigint) => `${(Number(t) / 1e8).toFixed(4)} HBAR`;
const holding = async (op: Operator, token: string) =>
  BigInt((await mirrorGet<any>(MIRROR_TESTNET, `/api/v1/accounts/${op.accountId}/tokens?token.id=${token}`)).tokens?.[0]?.balance ?? 0);
const hbarBalance = async (op: Operator) => BigInt((await mirrorGet<any>(MIRROR_TESTNET, `/api/v1/accounts/${op.accountId}`)).balance.balance);

async function main() {
  const dry = process.argv.includes('--dry');
  const base = operatorFromEnv(MIRROR_TESTNET, HASHSCAN_TESTNET);
  if (!base) throw new Error('Set HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY (testnet) in .env.local first.');
  const op = await withEvm(base);
  const start = await hbarBalance(op);
  console.log(`operator ${op.accountId} (${op.evm}), ${hbar(start)}; budget ${hbar(BUDGET_TINYBAR)}${dry ? ' (dry run: nothing is sent)' : ''}`);

  const usdc = await holding(op, USDC);
  console.log(`USDC ${USDC}: ${(Number(usdc) / 1e6).toFixed(2)}`);
  if (usdc < MIN_USDC && !dry)
    throw new Error(`Needs at least 0.30 USDC (${USDC}). Get testnet USDC on Hedera from https://faucet.circle.com to ${op.accountId}, then re-run.`);

  const txs: TxRecord[] = [];
  const spent = async () => start - (await hbarBalance(op));

  // 1. The market config, priced at the pool when configured.
  const info = await mirrorGet<any>(MIRROR_TESTNET, `/api/v1/contracts/${POOL}`);
  const s = await readPool(mirrorCaller(MIRROR_TESTNET), POOL, 1);
  const px = Number(((1.0001 ** s.tick * 1e8) / 1e6).toFixed(5)); // USDC per HBAR
  const m: MarketConfig = {
    network: 'testnet',
    mirrorUrl: MIRROR_TESTNET,
    hashscanUrl: HASHSCAN_TESTNET,
    referenceLabel: `Existing SaucerSwap V2 testnet pool. Reference: 1 USDC = $1.00 and 1 HBAR = $${px}, the pool price when this demo was configured.`,
    pool: { id: info.contract_id, evm: POOL, feePips: 1500 },
    base: { id: WHBAR.token, evm: idToEvm(WHBAR.token), symbol: 'WHBAR', decimals: 8, refUsd: px },
    quote: { id: USDC, evm: idToEvm(USDC), symbol: 'USDC', decimals: 6, refUsd: 1 },
    contracts: SAUCERSWAP_TESTNET,
    briefs: BRIEFS,
  };
  console.log(`pool ${m.pool.id}: 1 HBAR = ${px} USDC, active liquidity ${s.liquidity}`);

  // 2. WHBAR inventory.
  if ((await holding(op, WHBAR.token)) < WRAP_TINYBAR) {
    const data = WHBAR_ABI.encodeFunctionData('deposit');
    const gas = await estimateGas(op, WHBAR.contract, data, WRAP_TINYBAR, 1_200_000);
    console.log(`  wrap ${hbar(WRAP_TINYBAR)} into WHBAR: gas limit ${gas.toLocaleString('en-US')} (about ${hbar(BigInt(Math.round(gas * 0.8 * 184)))} in gas)`);
    if (!dry) {
      if ((await spent()) + WRAP_TINYBAR > BUDGET_TINYBAR) throw new Error('Stopping: the wrap would take total spend past the budget.');
      const t = await executeContract(op, 'wrap HBAR into WHBAR', WHBAR.contract, data, gas, WRAP_TINYBAR);
      console.log(`    ${t.status} ${t.hashscan}`);
      txs.push(must(t));
    }
  }

  // 3. One allowance transaction for both tokens.
  console.log(`  approve the position manager for WHBAR and USDC (one transaction)`);
  if (dry) return process.exit(0);
  const t = (await approveAll(op, m.contracts.positionManager, [[WHBAR.token, 1_000_000_000n], [USDC, 2_000_000n]]))[0];
  console.log(`    ${t.status} ${t.hashscan}`);
  txs.push(must(t));

  m.setup = {
    createdAt: new Date().toISOString(),
    txIds: txs.map((x) => x.txId),
    note: `Inventory: ${hbar(WRAP_TINYBAR)} wrapped to WHBAR, plus faucet USDC. The pool was created by someone else; this demo only adds a position.`,
  };
  fs.writeFileSync(MARKET_FILE, JSON.stringify(m, null, 2) + '\n');
  const end = await hbarBalance(op);
  console.log(`wrote ${path.relative(ROOT, MARKET_FILE)}; spent ${hbar(start - end)} so far, ${hbar(end)} left`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
