// Creates the testnet fixture market: DEPTH (issuer token) and tUSD (fixture dollar), one SaucerSwap V2
// DEPTH/tUSD 0.15% pool initialized at the $0.25 reference, and a thin seed position so the market starts
// out failing the default brief. Resumable: progress is kept in config/setup-state.json.
//
// Usage: HEDERA_OPERATOR_ID=0.0.x HEDERA_OPERATOR_KEY=... npm run setup
import fs from 'node:fs';
import path from 'node:path';
import { getAmountsForLiquidity, getLiquidityForAmounts, getSqrtRatioAtTick } from '../src/lib/clmm/math';
import { DepositError } from '../src/lib/agent/agent';
import { sqrtPriceForBasePrice } from '../src/lib/agent/units';
import type { TxRecord } from '../src/lib/agent/evidence';
import { HASHSCAN_TESTNET, MARKET_FILE, MIRROR_TESTNET, ROOT, SAUCERSWAP_TESTNET, idToEvm, type MarketConfig } from '../src/lib/config';
import { NPM_ABI, createFungible, ensureAssociated, must, executeContract, mintPosition, operatorFromEnv, withEvm } from '../src/lib/hedera/executor';
import { FACTORY_ABI, factoryFeesTinycent, mirrorCall, mirrorCaller, mirrorGet, readPool, tinycentToTinybar } from '../src/lib/hedera/mirror';
import './env';

const STATE_FILE = path.join(ROOT, 'config', 'setup-state.json');
const FEE = 1500; // 0.15% tier, tick spacing 30
const REF = { DEPTH: 0.25, tUSD: 1 };
const SEED_USD_EACH_SIDE = 1500;
const SEED_WIDTH_PCT = 50;

type State = { depth?: string; tusd?: string; pool?: string; seeded?: boolean; txs: TxRecord[] };
const load = (): State => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : { txs: [] });
const save = (s: State) => {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2) + '\n');
};

async function main() {
  const base = operatorFromEnv(MIRROR_TESTNET, HASHSCAN_TESTNET);
  if (!base) throw new Error('Set HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY (testnet) in .env.local first.');
  const op = await withEvm(base);
  const acct = await mirrorGet<any>(MIRROR_TESTNET, `/api/v1/accounts/${op.accountId}`);
  console.log(`operator ${op.accountId} (${op.evm}), balance ${(acct.balance.balance / 1e8).toFixed(2)} HBAR`);
  const st = load();
  const step = (t: TxRecord | TxRecord[]) => {
    for (const x of [t].flat()) {
      console.log(`  ${x.label}: ${x.status} ${x.hashscan}`);
      st.txs.push(x);
    }
    save(st);
    [t].flat().forEach(must);
  };

  if (!st.depth) {
    const r = await createFungible(op, 'Depth Demo Token (testnet fixture)', 'DEPTH', 6, 100_000_000);
    st.depth = r.tokenId;
    step(r.tx);
  }
  if (!st.tusd) {
    const r = await createFungible(op, 'Test USD (testnet fixture, $1 by definition)', 'tUSD', 6, 10_000_000);
    st.tusd = r.tokenId;
    step(r.tx);
  }
  const m: MarketConfig = {
    network: 'testnet',
    mirrorUrl: MIRROR_TESTNET,
    hashscanUrl: HASHSCAN_TESTNET,
    referenceLabel: 'Testnet fixture: 1 DEPTH = $0.25 and 1 tUSD = $1.00, fixed by this project, not a market price.',
    pool: { id: '', evm: '', feePips: FEE },
    base: { id: st.depth, evm: idToEvm(st.depth), symbol: 'DEPTH', decimals: 6, refUsd: REF.DEPTH },
    quote: { id: st.tusd, evm: idToEvm(st.tusd), symbol: 'tUSD', decimals: 6, refUsd: REF.tUSD },
    contracts: SAUCERSWAP_TESTNET,
  };
  const baseIsToken0 = m.base.evm < m.quote.evm;
  const [t0, t1] = baseIsToken0 ? [m.base, m.quote] : [m.quote, m.base];
  const sqrtP = sqrtPriceForBasePrice(REF.DEPTH / REF.tUSD, baseIsToken0, m.base, m.quote);

  step(await ensureAssociated(op, [m.contracts.lpNft]));

  const factory = idToEvm(m.contracts.factory);
  const getPool = async () =>
    String(FACTORY_ABI.decodeFunctionResult('getPool', await mirrorCall(MIRROR_TESTNET, factory, FACTORY_ABI.encodeFunctionData('getPool', [t0.evm, t1.evm, FEE])))[0]);
  if (!st.pool) {
    let poolEvm = await getPool();
    if (/^0x0+$/.test(poolEvm)) {
      const { poolCreateFee } = await factoryFeesTinycent(m);
      const tinybar = await tinycentToTinybar(MIRROR_TESTNET, poolCreateFee);
      console.log(`creating pool, fee ${(Number(tinybar) / 1e8).toFixed(2)} HBAR`);
      const create = NPM_ABI.encodeFunctionData('createAndInitializePoolIfNecessary', [t0.evm, t1.evm, FEE, sqrtP]);
      const data = NPM_ABI.encodeFunctionData('multicall', [[create, NPM_ABI.encodeFunctionData('refundETH')]]);
      const tx = await executeContract(op, 'create + initialize SaucerSwap V2 pool', m.contracts.positionManager, data, 7_000_000, tinybar + tinybar / 5n + 1n);
      step(tx);
      for (let i = 0; i < 20 && /^0x0+$/.test(poolEvm); i++) {
        await new Promise((r) => setTimeout(r, 2000));
        poolEvm = await getPool();
      }
    }
    if (/^0x0+$/.test(poolEvm)) throw new Error('Pool not visible on the mirror node yet; re-run `npm run setup` in a minute.');
    st.pool = poolEvm;
    save(st);
  }
  const poolInfo = await mirrorGet<any>(MIRROR_TESTNET, `/api/v1/contracts/${st.pool}`);
  m.pool = { id: poolInfo.contract_id, evm: st.pool!.toLowerCase(), feePips: FEE };
  console.log(`pool ${m.pool.id} (${m.pool.evm})`);

  if (!st.seeded) {
    const s = await readPool(mirrorCaller(MIRROR_TESTNET), m.pool.evm);
    const w = Math.round(Math.log(1 + SEED_WIDTH_PCT / 100) / Math.log(1.0001));
    const tl = Math.floor((s.tick - w) / s.tickSpacing) * s.tickSpacing;
    const tu = Math.ceil((s.tick + w) / s.tickSpacing) * s.tickSpacing;
    const baseAmt = BigInt(Math.round((SEED_USD_EACH_SIDE / REF.DEPTH) * 1e6));
    const quoteAmt = BigInt(Math.round((SEED_USD_EACH_SIDE / REF.tUSD) * 1e6));
    const [a0, a1] = baseIsToken0 ? [baseAmt, quoteAmt] : [quoteAmt, baseAmt];
    const L = getLiquidityForAmounts(s.sqrtPriceX96, getSqrtRatioAtTick(tl), getSqrtRatioAtTick(tu), a0, a1);
    const used = getAmountsForLiquidity(s.sqrtPriceX96, s.tick, tl, tu, L);
    console.log(`seeding thin market: ticks [${tl}, ${tu}), L=${L}`);
    const r = await mintPosition(op, m, {
      tickLower: tl,
      tickUpper: tu,
      amount0Desired: a0,
      amount1Desired: a1,
      amount0Min: (used.amount0 * 98n) / 100n,
      amount1Min: (used.amount1 * 98n) / 100n,
    }, 'seed thin starting market').catch((e) => {
      if (e instanceof DepositError) step(e.txs);
      throw e;
    });
    step(r.txs);
    st.seeded = true;
    save(st);
  }

  m.setup = {
    createdAt: new Date().toISOString(),
    txIds: st.txs.map((t) => t.txId),
    note: `Seeded by the setup script with about $${SEED_USD_EACH_SIDE} per side across +-${SEED_WIDTH_PCT}% so the market starts out failing the default brief.`,
  };
  fs.writeFileSync(MARKET_FILE, JSON.stringify(m, null, 2) + '\n');
  console.log(`wrote ${path.relative(ROOT, MARKET_FILE)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
