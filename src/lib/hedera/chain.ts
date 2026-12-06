import type { ChainReader } from '../agent/agent';
import type { MarketConfig } from '../config';
import { callerFor, quoteBuy, quoteSell, readPool } from './mirror';

/** Read-only ChainReader: mirror node on testnet, JSON-RPC on a local chain. No key needed. */
export const mirrorChain = (m: MarketConfig): ChainReader => ({
  readPool: () => readPool(callerFor(m), m.pool.evm),
  quoteBuy: (q) => quoteBuy(m, q),
  quoteSell: (q) => quoteSell(m, q),
});
