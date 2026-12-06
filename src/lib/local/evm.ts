// Local-chain backend: an anvil node running the Uniswap V3 contracts that SaucerSwap V2 forked.
// Same pool, swap and quoter math as SaucerSwap V2; no HBAR fees, plain ERC20s instead of HTS tokens.
import { ethers } from 'ethers';
import { DepositError, type Executor, type MintOrder, type MintReceipt } from '../agent/agent';
import type { TxRecord } from '../agent/evidence';
import type { MarketConfig } from '../config';

/** anvil's default mnemonic (public, prefunded on every local anvil chain, worthless anywhere else). */
export const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const anvilDevKey = () => ethers.HDNodeWallet.fromPhrase(ANVIL_MNEMONIC, undefined, "m/44'/60'/0'/0/0").privateKey;

export const ERC20_ABI = new ethers.Interface([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address, address) view returns (uint256)',
  'function approve(address, uint256) returns (bool)',
]);

export const NPM_ABI = new ethers.Interface([
  'function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) payable returns (address pool)',
]);

export function localWallet(rpcUrl: string, key = process.env.LOCAL_PRIVATE_KEY || anvilDevKey()) {
  const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true, cacheTimeout: -1 });
  return new ethers.NonceManager(new ethers.Wallet(key, provider));
}

/** Sends a transaction and records it with its receipt status; never throws after the transaction is sent. */
export async function send(signer: ethers.Signer, label: string, tx: ethers.TransactionRequest): Promise<TxRecord> {
  const resp = await signer.sendTransaction({ gasLimit: 6_000_000n, ...tx });
  let status = 'UNKNOWN';
  try {
    const r = await resp.wait();
    status = r?.status === 1 ? 'SUCCESS' : 'REVERTED';
  } catch (e: any) {
    status = e?.receipt?.status === 0 ? 'REVERTED' : `RECEIPT UNREADABLE (${e?.shortMessage ?? e?.message})`;
  }
  return { label, txId: resp.hash, hashscan: '', status };
}

export const must = (t: TxRecord) => {
  if (t.status !== 'SUCCESS') throw new Error(`${t.label} failed: ${t.status} (${t.txId})`);
  return t;
};

async function ensureApproval(signer: ethers.Signer, token: string, spender: string, amount: bigint): Promise<TxRecord[]> {
  const owner = await signer.getAddress();
  const c = new ethers.Contract(token, ERC20_ABI, signer);
  if ((await c.allowance(owner, spender)) >= amount) return [];
  return [await send(signer, `approve ${spender} to spend ${token}`, { to: token, data: ERC20_ABI.encodeFunctionData('approve', [spender, amount * 4n]) })];
}

export async function localMint(signer: ethers.Signer, m: MarketConfig, o: MintOrder, label: string): Promise<MintReceipt> {
  const baseIsToken0 = m.base.evm.toLowerCase() < m.quote.evm.toLowerCase();
  const [t0, t1] = baseIsToken0 ? [m.base, m.quote] : [m.quote, m.base];
  const npm = m.contracts.positionManager;
  const txs: TxRecord[] = [];
  const keep = (rs: TxRecord[]) => (txs.push(...rs), rs.forEach(must));
  try {
    keep(await ensureApproval(signer, t0.evm, npm, o.amount0Desired));
    keep(await ensureApproval(signer, t1.evm, npm, o.amount1Desired));
    const data = NPM_ABI.encodeFunctionData('mint', [
      {
        token0: t0.evm,
        token1: t1.evm,
        fee: m.pool.feePips,
        tickLower: o.tickLower,
        tickUpper: o.tickUpper,
        amount0Desired: o.amount0Desired,
        amount1Desired: o.amount1Desired,
        amount0Min: o.amount0Min,
        amount1Min: o.amount1Min,
        recipient: await signer.getAddress(),
        deadline: Math.floor(Date.now() / 1000) + 3600,
      },
    ]);
    keep([await send(signer, label, { to: npm, data })]);
    return { txs, mintFeeHbar: '' };
  } catch (e) {
    throw new DepositError((e as Error).message, txs);
  }
}

export function localExecutor(signer: ethers.Signer, m: MarketConfig): Executor {
  return {
    async balances() {
      const who = await signer.getAddress();
      const bal = (t: string) => new ethers.Contract(t, ERC20_ABI, signer.provider).balanceOf(who) as Promise<bigint>;
      const [base, quote] = await Promise.all([bal(m.base.evm), bal(m.quote.evm)]);
      return { base, quote };
    },
    deposit: (o) => localMint(signer, m, o, 'agent deposit (mint position)'),
  };
}

export async function localTxStatus(rpcUrl: string, hash: string) {
  const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
  const r = await provider.getTransactionReceipt(hash).catch(() => null);
  if (!r) return { found: false };
  return { found: true, result: r.status === 1 ? 'SUCCESS' : 'REVERTED', block: r.blockNumber };
}
