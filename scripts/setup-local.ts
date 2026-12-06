// Builds the same fixture market on a local anvil chain: DEPTH and tUSD (6-decimal ERC20s), the Uniswap V3
// contracts SaucerSwap V2 forked (factory, position manager, QuoterV2), one DEPTH/tUSD 0.15% pool at the $0.25
// reference, and the same thin seed position as the testnet setup. Writes config/market.local.json.
//
// Usage: npm run anvil   (in another terminal)   then   npm run setup:local
import './env';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ethers } from 'ethers';
import { getAmountsForLiquidity, getLiquidityForAmounts, getSqrtRatioAtTick } from '../src/lib/clmm/math';
import { DepositError } from '../src/lib/agent/agent';
import { sqrtPriceForBasePrice } from '../src/lib/agent/units';
import { ROOT, type MarketConfig } from '../src/lib/config';
import { readPool, rpcCaller } from '../src/lib/hedera/mirror';
import { NPM_ABI, localMint, localWallet, must, send } from '../src/lib/local/evm';

const require = createRequire(import.meta.url);
const RPC = process.env.LOCAL_RPC_URL ?? 'http://127.0.0.1:8545';
const OUT = path.join(ROOT, 'config', 'market.local.json');
const EVIDENCE = path.join(ROOT, 'evidence', 'local');
const FEE = 1500; // 0.15%, tick spacing 30, as on the SaucerSwap testnet pool
const REF = { DEPTH: 0.25, tUSD: 1 };
const SEED_USD_EACH_SIDE = 1500;
const SEED_WIDTH_PCT = 50;
const POOL_INIT_CODE_HASH = '0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54';

const artifact = (p: string) => require(p) as { abi: any[]; bytecode: string };

function compileFixtureToken() {
  const solc = require('solc');
  const input = {
    language: 'Solidity',
    sources: { 'FixtureToken.sol': { content: fs.readFileSync(path.join(ROOT, 'contracts', 'FixtureToken.sol'), 'utf8') } },
    settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } },
  };
  const findImports = (p: string) => ({ contents: fs.readFileSync(require.resolve(p), 'utf8') });
  const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));
  const errors = (out.errors ?? []).filter((e: any) => e.severity === 'error');
  if (errors.length) throw new Error(errors.map((e: any) => e.formattedMessage).join('\n'));
  const c = out.contracts['FixtureToken.sol'].FixtureToken;
  return { abi: c.abi, bytecode: '0x' + c.evm.bytecode.object };
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true });
  const net = await provider.getNetwork().catch(() => null);
  if (!net) throw new Error(`No chain at ${RPC}. Start one with \`npm run anvil\`.`);
  if (net.chainId !== 31337n) throw new Error(`Refusing: ${RPC} is chain ${net.chainId}, not a local anvil chain (31337).`);
  const signer = localWallet(RPC);
  const me = await signer.getAddress();
  console.log(`anvil at ${RPC}, deployer ${me}`);

  const pool = artifact('@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json');
  if (ethers.keccak256(pool.bytecode) !== POOL_INIT_CODE_HASH) throw new Error('UniswapV3Pool bytecode does not match the periphery init code hash');

  const deploy = async (name: string, a: { abi: any[]; bytecode: string }, args: unknown[]) => {
    const c = await new ethers.ContractFactory(a.abi, a.bytecode, signer).deploy(...args);
    await c.waitForDeployment();
    const addr = (await c.getAddress()).toLowerCase();
    console.log(`  ${name.padEnd(28)} ${addr}`);
    return { addr, contract: c as ethers.Contract };
  };

  const token = compileFixtureToken();
  const depth = await deploy('DEPTH (fixture, 6 dp)', token, ['Depth Demo Token (local fixture)', 'DEPTH', 6, 100_000_000n * 10n ** 6n]);
  const tusd = await deploy('tUSD (fixture, 6 dp)', token, ['Test USD (local fixture, $1 by definition)', 'tUSD', 6, 10_000_000n * 10n ** 6n]);
  const factory = await deploy('UniswapV3Factory', artifact('@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json'), []);
  must(await send(signer, 'enable 0.15% fee tier (spacing 30)', { to: factory.addr, data: factory.contract.interface.encodeFunctionData('enableFeeAmount', [FEE, 30]) }));
  // WETH9 is only used for native-ETH payments, which this app never makes; the descriptor only renders tokenURI.
  const npm = await deploy('NonfungiblePositionManager', artifact('@uniswap/v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json'), [factory.addr, tusd.addr, ethers.ZeroAddress]);
  const quoter = await deploy('QuoterV2', artifact('@uniswap/v3-periphery/artifacts/contracts/lens/QuoterV2.sol/QuoterV2.json'), [factory.addr, tusd.addr]);

  const m: MarketConfig = {
    network: 'local',
    mirrorUrl: '',
    rpcUrl: RPC,
    hashscanUrl: '',
    referenceLabel: 'Local anvil fixture: 1 DEPTH = $0.25 and 1 tUSD = $1.00, fixed by this project. Uniswap V3 contracts (the code SaucerSwap V2 forked), not Hedera.',
    pool: { id: '', evm: '', feePips: FEE },
    base: { id: depth.addr, evm: depth.addr, symbol: 'DEPTH', decimals: 6, refUsd: REF.DEPTH },
    quote: { id: tusd.addr, evm: tusd.addr, symbol: 'tUSD', decimals: 6, refUsd: REF.tUSD },
    contracts: { factory: factory.addr, positionManager: npm.addr, quoter: quoter.addr, lpNft: npm.addr },
  };
  const baseIsToken0 = m.base.evm < m.quote.evm;
  const [t0, t1] = baseIsToken0 ? [m.base, m.quote] : [m.quote, m.base];
  const sqrtP = sqrtPriceForBasePrice(REF.DEPTH / REF.tUSD, baseIsToken0, m.base, m.quote);
  const txs = [must(await send(signer, 'create + initialize DEPTH/tUSD pool', { to: npm.addr, data: NPM_ABI.encodeFunctionData('createAndInitializePoolIfNecessary', [t0.evm, t1.evm, FEE, sqrtP]) }))];
  const poolAddr = String(await factory.contract.getPool(t0.evm, t1.evm, FEE)).toLowerCase();
  m.pool = { id: poolAddr, evm: poolAddr, feePips: FEE };
  console.log(`  ${'pool DEPTH/tUSD 0.15%'.padEnd(28)} ${poolAddr}`);

  const s = await readPool(rpcCaller(RPC), poolAddr);
  const w = Math.round(Math.log(1 + SEED_WIDTH_PCT / 100) / Math.log(1.0001));
  const tl = Math.floor((s.tick - w) / s.tickSpacing) * s.tickSpacing;
  const tu = Math.ceil((s.tick + w) / s.tickSpacing) * s.tickSpacing;
  const baseAmt = BigInt(Math.round((SEED_USD_EACH_SIDE / REF.DEPTH) * 1e6));
  const quoteAmt = BigInt(Math.round((SEED_USD_EACH_SIDE / REF.tUSD) * 1e6));
  const [a0, a1] = baseIsToken0 ? [baseAmt, quoteAmt] : [quoteAmt, baseAmt];
  const L = getLiquidityForAmounts(s.sqrtPriceX96, getSqrtRatioAtTick(tl), getSqrtRatioAtTick(tu), a0, a1);
  const used = getAmountsForLiquidity(s.sqrtPriceX96, s.tick, tl, tu, L);
  const seed = await localMint(signer, m, { tickLower: tl, tickUpper: tu, amount0Desired: a0, amount1Desired: a1, amount0Min: (used.amount0 * 98n) / 100n, amount1Min: (used.amount1 * 98n) / 100n }, 'seed thin starting market').catch((e) => {
    if (e instanceof DepositError) console.error(e.txs);
    throw e;
  });
  txs.push(...seed.txs);
  console.log(`  seeded thin market: ticks [${tl}, ${tu}), ~$${SEED_USD_EACH_SIDE} per side`);

  m.setup = {
    createdAt: new Date().toISOString(),
    txIds: txs.map((t) => t.txId),
    note: `Seeded with about $${SEED_USD_EACH_SIDE} per side across +-${SEED_WIDTH_PCT}% so the market starts out failing the default brief.`,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(m, null, 2) + '\n');
  // Evidence from an earlier anvil chain points at transactions that no longer exist.
  fs.rmSync(EVIDENCE, { recursive: true, force: true });
  console.log(`wrote ${path.relative(ROOT, OUT)}; cleared ${path.relative(ROOT, EVIDENCE)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
