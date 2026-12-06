// Sets up a testnet market on a 10 HBAR budget. Creating a token ($1) and a pool ($10) costs about 230 HBAR, so
// this uses an existing SaucerSwap V2 token/HBAR pool instead: CLXY/WHBAR at the 0.3% fee tier, thin enough that
// a $0.10 trade fails a 1% brief. CLXY stands in for the issuer's token. The pool has to be one QuoterV2 can quote
// both ways: on Hedera the quoter runs a real swap into itself, so it reverts for any token it is not associated
// with.
//
// Steps: buy a little CLXY in the pool with HBAR, wrap a few HBAR into WHBAR, then read the pool price as the
// reference (after the purchase moved it) and approve the position manager for both tokens in one transaction.
// Every contract call's gas is estimated on the mirror node first, because Hedera charges at least 80% of the
// gas limit.
//
// Usage: npm run setup:budget -- --dry     estimates only, sends nothing
//        npm run setup:budget              spends at most BUDGET_HBAR (default 10) including the inventory
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import type { PresetBriefs } from '../src/lib/agent/brief';
import type { TxRecord } from '../src/lib/agent/evidence';
import { HASHSCAN_TESTNET, MARKET_FILE, MIRROR_TESTNET, ROOT, SAUCERSWAP_TESTNET, idToEvm, type MarketConfig } from '../src/lib/config';
import { approveAll, estimateGas, executeContract, must, operatorFromEnv, withEvm, type Operator } from '../src/lib/hedera/executor';
import { QUOTER_ABI, mirrorCall, mirrorCaller, mirrorGet, readPool } from '../src/lib/hedera/mirror';
import './env';

const POOL = '0x372189bc32d617b120cd8efa7cbbd7017a344c7b'; // SaucerSwap V2 CLXY/WHBAR 0.3%
const FEE = 3000;
const CLXY = { id: '0.0.5365', decimals: 6 };
const WHBAR = { token: '0.0.15058', contract: '0.0.15057' };
const ROUTER = '0.0.1414040'; // SaucerSwap V2 SwapRouter, testnet
const BUY_CLXY = 15_000n; // 0.015 CLXY
const WRAP_TINYBAR = 200_000_000n; // 2 HBAR -> WHBAR
const BUDGET_TINYBAR = BigInt(Math.round(Number(process.env.BUDGET_HBAR ?? 10) * 1e8));

const WHBAR_ABI = new ethers.Interface(['function deposit() payable']);
const ROUTER_ABI = new ethers.Interface([
  'function exactOutputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountIn)',
  'function refundETH() payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);

const BRIEFS: PresetBriefs = {
  default: 'Use at most $0.25 of inventory. Let customers buy or sell the same $0.10 worth of our token at no more than 1% worse than our reference price.',
  smallBudget: 'Use at most $0.05 of inventory. Let customers buy or sell the same $0.10 worth of our token at no more than 1% worse than our reference price.',
  belowFee: 'Use at most $0.25 of inventory. Let customers buy or sell the same $0.10 worth of our token at no more than 0.2% worse than our reference price.',
  bigger: 'Use at most $1 of inventory. Let customers buy or sell the same $0.30 worth of our token at no more than 1% worse than our reference price.',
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

  const txs: TxRecord[] = [];
  const spent = async () => start - (await hbarBalance(op));
  const send = async (label: string, contract: string, data: string, value: bigint, fallbackGas: number) => {
    const gas = await estimateGas(op, contract, data, value, fallbackGas);
    console.log(`  ${label}: value ${hbar(value)}, gas limit ${gas.toLocaleString('en-US')} (about ${hbar(BigInt(Math.round(gas * 0.8 * 184)))} in gas)`);
    if (dry) return;
    if ((await spent()) + value > BUDGET_TINYBAR) throw new Error(`Stopping: ${label} would take total spend past the budget.`);
    const t = await executeContract(op, label, contract, data, gas, value);
    console.log(`    ${t.status} ${t.hashscan}`);
    txs.push(must(t));
  };
  const clxyEvm = idToEvm(CLXY.id);
  const whbarEvm = idToEvm(WHBAR.token);

  // 1. CLXY inventory, bought in this pool (the only one that sells it for HBAR) before its price is read.
  if ((await holding(op, CLXY.id)) < BUY_CLXY) {
    const outFirst = ethers.solidityPacked(['address', 'uint24', 'address'], [clxyEvm, FEE, whbarEvm]);
    const q = QUOTER_ABI.decodeFunctionResult(
      'quoteExactOutput',
      await mirrorCall(MIRROR_TESTNET, idToEvm(SAUCERSWAP_TESTNET.quoter), QUOTER_ABI.encodeFunctionData('quoteExactOutput', [outFirst, BUY_CLXY])),
    );
    const maxIn = (BigInt(q[0]) * 103n) / 100n + 1n; // WHBAR has 8 decimals, so WHBAR units are tinybar
    const swap = ROUTER_ABI.encodeFunctionData('exactOutputSingle', [
      { tokenIn: whbarEvm, tokenOut: clxyEvm, fee: FEE, recipient: op.evm, deadline: Math.floor(Date.now() / 1000) + 600, amountOut: BUY_CLXY, amountInMaximum: maxIn, sqrtPriceLimitX96: 0 },
    ]);
    console.log(`  quote: ${(Number(BUY_CLXY) / 1e6).toFixed(3)} CLXY costs ${hbar(BigInt(q[0]))}`);
    await send('buy CLXY with HBAR', ROUTER, ROUTER_ABI.encodeFunctionData('multicall', [[swap, ROUTER_ABI.encodeFunctionData('refundETH')]]), maxIn, 1_500_000);
  }

  // 2. WHBAR inventory.
  if ((await holding(op, WHBAR.token)) < WRAP_TINYBAR) await send('wrap HBAR into WHBAR', WHBAR.contract, WHBAR_ABI.encodeFunctionData('deposit'), WRAP_TINYBAR, 1_200_000);

  // 3. The market config: HBAR at the Hedera network exchange rate, CLXY at the pool price, both read now.
  const info = await mirrorGet<any>(MIRROR_TESTNET, `/api/v1/contracts/${POOL}`);
  const s = await readPool(mirrorCaller(MIRROR_TESTNET), POOL, 2);
  const rate = (await mirrorGet<any>(MIRROR_TESTNET, '/api/v1/network/exchangerate')).current_rate;
  const hbarUsd = Number((rate.cent_equivalent / rate.hbar_equivalent / 100).toPrecision(6));
  const whbarPerClxy = (1.0001 ** s.tick * 10 ** CLXY.decimals) / 1e8; // CLXY is token0
  const clxyUsd = Number((whbarPerClxy * hbarUsd).toPrecision(6));
  const m: MarketConfig = {
    network: 'testnet',
    mirrorUrl: MIRROR_TESTNET,
    hashscanUrl: HASHSCAN_TESTNET,
    referenceLabel: `Existing SaucerSwap V2 testnet pool; CLXY stands in for the issuer's token. Reference: 1 HBAR = $${hbarUsd} (Hedera network exchange rate) and 1 CLXY = ${whbarPerClxy.toFixed(4)} HBAR = $${clxyUsd} (the pool price when this market was configured).`,
    pool: { id: info.contract_id, evm: POOL, feePips: FEE },
    base: { id: CLXY.id, evm: clxyEvm, symbol: 'CLXY', decimals: CLXY.decimals, refUsd: clxyUsd },
    quote: { id: WHBAR.token, evm: whbarEvm, symbol: 'WHBAR', decimals: 8, refUsd: hbarUsd },
    contracts: SAUCERSWAP_TESTNET,
    briefs: BRIEFS,
  };
  console.log(`pool ${m.pool.id}: 1 CLXY = ${whbarPerClxy.toFixed(4)} HBAR = $${clxyUsd}, active liquidity ${s.liquidity}`);

  // 4. One allowance transaction for both tokens.
  console.log(`  approve the position manager for CLXY and WHBAR (one transaction)`);
  if (dry) return process.exit(0);
  const t = (await approveAll(op, m.contracts.positionManager, [[CLXY.id, 1_000_000n], [WHBAR.token, 1_000_000_000n]]))[0];
  console.log(`    ${t.status} ${t.hashscan}`);
  txs.push(must(t));

  m.setup = {
    createdAt: new Date().toISOString(),
    txIds: txs.map((x) => x.txId),
    note: `Inventory: ${(Number(BUY_CLXY) / 1e6).toFixed(3)} CLXY bought in this pool before the reference was read, and ${hbar(WRAP_TINYBAR)} wrapped to WHBAR. The pool was created by someone else; lean-lp only adds a position.`,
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
