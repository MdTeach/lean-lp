import { ethers } from 'ethers';
import type { Executor } from './agent/agent';
import type { MarketConfig } from './config';
import { hederaExecutor, operatorFromEnv, withEvm } from './hedera/executor';
import { localExecutor, localWallet } from './local/evm';

/** The signer for the configured market, or null when none is available. A local signer only ever talks to anvil. */
export async function executorFor(m: MarketConfig): Promise<Executor | null> {
  if (m.network === 'local') {
    const chainId = await new ethers.JsonRpcProvider(m.rpcUrl, undefined, { staticNetwork: true })
      .send('eth_chainId', [])
      .catch(() => null);
    if (chainId !== '0x7a69') throw new Error(`${m.rpcUrl} is not a local anvil chain (chain id ${chainId ?? 'unreachable'})`);
    return localExecutor(localWallet(m.rpcUrl!), m);
  }
  const op = operatorFromEnv(m.mirrorUrl, m.hashscanUrl);
  return op ? hederaExecutor(await withEvm(op), m) : null;
}

export const hasHederaKey = () => !!process.env.HEDERA_OPERATOR_ID && !!process.env.HEDERA_OPERATOR_KEY;
