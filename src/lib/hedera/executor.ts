import {
  AccountAllowanceApproveTransaction,
  AccountId,
  Client,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  PrivateKey,
  TokenAssociateTransaction,
  TokenCreateTransaction,
  TokenId,
  TokenSupplyType,
  type TransactionResponse,
} from '@hashgraph/sdk';
import { ethers } from 'ethers';
import { DepositError, type Executor, type MintOrder, type MintReceipt } from '../agent/agent';
import type { TxRecord } from '../agent/evidence';
import { idToEvm, type MarketConfig } from '../config';
import { factoryFeesTinycent, mirrorGet, tinycentToTinybar } from './mirror';

export const NPM_ABI = new ethers.Interface([
  'function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) payable returns (uint256 tokenSN, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) payable returns (address pool)',
  'function refundETH() payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);

export interface Operator {
  client: Client;
  accountId: AccountId;
  key: PrivateKey;
  evm: string;
  mirrorUrl: string;
  hashscanUrl: string;
}

/** Server-side only. Returns null when no operator is configured, which keeps the app read-only. */
export function operatorFromEnv(mirrorUrl: string, hashscanUrl: string): Omit<Operator, 'evm'> | null {
  const id = process.env.HEDERA_OPERATOR_ID;
  const raw = process.env.HEDERA_OPERATOR_KEY;
  if (!id || !raw) return null;
  const k = raw.replace(/^0x/, '');
  const key = k.startsWith('30')
    ? PrivateKey.fromStringDer(k)
    : process.env.HEDERA_KEY_TYPE?.toLowerCase() === 'ed25519'
      ? PrivateKey.fromStringED25519(k)
      : PrivateKey.fromStringECDSA(k);
  const accountId = AccountId.fromString(id);
  const client = Client.forTestnet().setOperator(accountId, key);
  client.setDefaultMaxTransactionFee(new Hbar(50));
  return { client, accountId, key, mirrorUrl, hashscanUrl };
}

export async function withEvm(op: Omit<Operator, 'evm'>): Promise<Operator> {
  const a = await mirrorGet<any>(op.mirrorUrl, `/api/v1/accounts/${op.accountId}`);
  return { ...op, evm: a.evm_address ?? idToEvm(op.accountId.toString()) };
}

const mirrorTxId = (sdkId: string) => sdkId.replace('@', '-').replace(/\.(\d+)$/, '-$1');

/**
 * Records a submitted transaction without throwing: a failed or unreadable receipt still yields a record, and the
 * mirror node's result (consensus, authoritative) overrides the receipt status when available.
 */
export async function record(op: Operator, label: string, resp: TransactionResponse): Promise<TxRecord> {
  const txId = resp.transactionId.toString();
  let status: string;
  try {
    status = (await resp.getReceipt(op.client)).status.toString();
  } catch (e: any) {
    status = e?.status?.toString?.() ?? `RECEIPT UNREADABLE (${e?.message ?? e})`;
  }
  let consensusTimestamp: string | undefined;
  for (let i = 0; i < 20 && !consensusTimestamp; i++) {
    try {
      const t = (await mirrorGet<any>(op.mirrorUrl, `/api/v1/transactions/${mirrorTxId(txId)}`)).transactions?.[0];
      consensusTimestamp = t?.consensus_timestamp;
      if (t?.result) status = t.result;
    } catch {
      /* not indexed yet */
    }
    if (!consensusTimestamp) await new Promise((r) => setTimeout(r, 1500));
  }
  return { label, txId, status, consensusTimestamp, hashscan: `${op.hashscanUrl}/transaction/${consensusTimestamp ?? mirrorTxId(txId)}` };
}

export const must = (t: TxRecord) => {
  if (t.status !== 'SUCCESS') throw new Error(`${t.label} failed: ${t.status} (${t.hashscan})`);
  return t;
};

/** Balance per token, or null when the account is not associated with it. One query per token, so no paging. */
async function holding(op: Operator, tokenId: string): Promise<bigint | null> {
  const r = await mirrorGet<any>(op.mirrorUrl, `/api/v1/accounts/${op.accountId}/tokens?token.id=${tokenId}`);
  const t = r.tokens?.[0];
  return t ? BigInt(t.balance) : null;
}

export async function balances(op: Operator, tokenIds: string[]): Promise<Map<string, bigint>> {
  return new Map(await Promise.all(tokenIds.map(async (t) => [t, (await holding(op, t)) ?? 0n] as [string, bigint])));
}

export async function ensureAssociated(op: Operator, tokenIds: string[]): Promise<TxRecord[]> {
  const missing: string[] = [];
  for (const t of tokenIds) if ((await holding(op, t)) === null) missing.push(t);
  if (!missing.length) return [];
  const tx = await new TokenAssociateTransaction()
    .setAccountId(op.accountId)
    .setTokenIds(missing.map((t) => TokenId.fromString(t)))
    .execute(op.client);
  return [await record(op, `associate ${missing.join(', ')}`, tx)];
}

/** One HTS allowance transaction for several tokens to one spender (one fee instead of one per token). */
export async function approveAll(op: Operator, spenderId: string, amounts: [string, bigint][]): Promise<TxRecord[]> {
  if (!amounts.length) return [];
  const tx = new AccountAllowanceApproveTransaction();
  for (const [tokenId, amount] of amounts) tx.approveTokenAllowance(TokenId.fromString(tokenId), op.accountId, ContractId.fromString(spenderId), amount);
  return [await record(op, `allow ${spenderId} to spend ${amounts.map(([t]) => t).join(', ')}`, await tx.execute(op.client))];
}

/**
 * Gas for a contract call from the operator, simulated by the mirror node, with 20% headroom. Hedera charges at least
 * 80% of the gas limit, so a tight limit is most of the saving on a small account. Falls back to `fallback` when the
 * mirror node cannot estimate.
 */
export async function estimateGas(op: Operator, contractId: string, data: string, valueTinybar: bigint, fallback: number): Promise<number> {
  try {
    const r = await fetch(op.mirrorUrl + '/api/v1/contracts/call', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ block: 'latest', data, from: op.evm, to: idToEvm(contractId), value: Number(valueTinybar), estimate: true }),
    });
    const j: any = await r.json();
    if (!r.ok || typeof j.result !== 'string') return fallback;
    return Math.min(15_000_000, Math.ceil(Number(BigInt(j.result)) * 1.2));
  } catch {
    return fallback;
  }
}

/** HTS allowance so the position manager can pull tokens during mint. */
export async function ensureAllowance(op: Operator, tokenId: string, spenderId: string, amount: bigint): Promise<TxRecord[]> {
  const r = await mirrorGet<any>(op.mirrorUrl, `/api/v1/accounts/${op.accountId}/allowances/tokens?token.id=${tokenId}&spender.id=${spenderId}`);
  const current = BigInt(r.allowances?.[0]?.amount ?? 0);
  if (current >= amount) return [];
  const approve = amount * 4n; // headroom so a later run does not need a second approval
  const tx = await new AccountAllowanceApproveTransaction()
    .approveTokenAllowance(TokenId.fromString(tokenId), op.accountId, ContractId.fromString(spenderId), approve)
    .execute(op.client);
  return [await record(op, `allow ${spenderId} to spend ${tokenId}`, tx)];
}

export async function executeContract(op: Operator, label: string, contractId: string, data: string, gas: number, payableTinybar = 0n) {
  const tx = new ContractExecuteTransaction()
    .setContractId(ContractId.fromString(contractId))
    .setGas(gas)
    .setFunctionParameters(ethers.getBytes(data));
  if (payableTinybar > 0n) tx.setPayableAmount(Hbar.fromTinybars(payableTinybar.toString()));
  return record(op, label, await tx.execute(op.client));
}

export async function createFungible(op: Operator, name: string, symbol: string, decimals: number, supplyWhole: number) {
  const tx = await new TokenCreateTransaction()
    .setTokenName(name)
    .setTokenSymbol(symbol)
    .setDecimals(decimals)
    .setInitialSupply(BigInt(supplyWhole) * 10n ** BigInt(decimals))
    .setTreasuryAccountId(op.accountId)
    .setSupplyType(TokenSupplyType.Infinite)
    .setAdminKey(op.key.publicKey)
    .setSupplyKey(op.key.publicKey)
    .execute(op.client);
  const rec = must(await record(op, `create token ${symbol}`, tx));
  const receipt = await tx.getReceipt(op.client);
  return { tokenId: receipt.tokenId!.toString(), tx: rec };
}

/** Mints a V2 position through multicall(mint, refundETH), paying the HBAR position fee with 20% headroom. */
export async function mintPosition(op: Operator, m: MarketConfig, o: MintOrder, label = 'mint liquidity position'): Promise<MintReceipt> {
  const baseIsToken0 = m.base.evm.toLowerCase() < m.quote.evm.toLowerCase();
  const [t0, t1] = baseIsToken0 ? [m.base, m.quote] : [m.quote, m.base];
  const txs: TxRecord[] = [];
  // Every sent transaction is kept before its status is checked, so a failure still reports it.
  const keep = (rs: TxRecord[]) => (txs.push(...rs), rs.forEach(must));
  try {
    // An account with unlimited automatic associations (every EVM-alias account) receives the tokens and LP NFT
    // without a separate association transaction.
    const acct = await mirrorGet<any>(op.mirrorUrl, `/api/v1/accounts/${op.accountId}`);
    if (acct.max_automatic_token_associations !== -1) keep(await ensureAssociated(op, [m.base.id, m.quote.id, m.contracts.lpNft]));
    keep(await ensureAllowance(op, t0.id, m.contracts.positionManager, o.amount0Desired));
    keep(await ensureAllowance(op, t1.id, m.contracts.positionManager, o.amount1Desired));

    const { mintFee } = await factoryFeesTinycent(m);
    const feeTinybar = await tinycentToTinybar(m.mirrorUrl, mintFee);
    const payable = feeTinybar + feeTinybar / 5n + 1n;
    const mint = NPM_ABI.encodeFunctionData('mint', [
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
        recipient: op.evm,
        deadline: Math.floor(Date.now() / 1000) + 600,
      },
    ]);
    const data = NPM_ABI.encodeFunctionData('multicall', [[mint, NPM_ABI.encodeFunctionData('refundETH')]]);
    // The mirror node cannot simulate the LP NFT mint (INVALID_NFT_ID), so this usually takes the fallback. Mints on
    // the SaucerSwap testnet manager use 0.7M to 1.5M gas; 1.5M has run out.
    const gas = await estimateGas(op, m.contracts.positionManager, data, payable, 2_200_000);
    const tx = await executeContract(op, label, m.contracts.positionManager, data, gas, payable);
    keep([tx]);
    return { txs, mintFeeHbar: (Number(feeTinybar) / 1e8).toFixed(4) };
  } catch (e) {
    throw new DepositError((e as Error).message, txs);
  }
}

export function hederaExecutor(op: Operator, m: MarketConfig): Executor {
  return {
    async balances() {
      const b = await balances(op, [m.base.id, m.quote.id]);
      return { base: b.get(m.base.id)!, quote: b.get(m.quote.id)! };
    },
    deposit: (o) => mintPosition(op, m, o, 'agent deposit (mint position)'),
  };
}
