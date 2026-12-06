import type { DemoBriefs } from './agent/brief';
import fs from 'node:fs';
import path from 'node:path';

export interface TokenConfig {
  id: string; // Hedera id (0.0.123) on testnet, the 0x address on a local chain
  evm: string; // 0x address
  symbol: string;
  decimals: number;
  /** USD value of one whole token used for budgets and the reference quantity. */
  refUsd: number;
}

export interface MarketConfig {
  /** testnet: Hedera testnet via the mirror node. local: an anvil chain running Uniswap V3 (scripts/setup-local.ts). */
  network: 'testnet' | 'local';
  mirrorUrl: string;
  /** JSON-RPC endpoint, local network only. */
  rpcUrl?: string;
  /** Explorer base for transaction links; empty on a local chain. */
  hashscanUrl: string;
  /** Explains where refUsd comes from; shown next to every number that depends on it. */
  referenceLabel: string;
  pool: { id: string; evm: string; feePips: number };
  base: TokenConfig; // the issuer token
  quote: TokenConfig; // the token customers pay with
  contracts: { factory: string; positionManager: string; quoter: string; lpNft: string };
  setup?: { createdAt: string; txIds: string[]; note: string };
  /** Demo briefs sized for this market; the $10,000 / $500 defaults when absent. */
  briefs?: DemoBriefs;
}

/** SaucerSwap V2 testnet deployment ids from docs.saucerswap.finance/developers/contracts. */
export const SAUCERSWAP_TESTNET = {
  factory: '0.0.1197038',
  positionManager: '0.0.1308184',
  quoter: '0.0.1390002',
  lpNft: '0.0.1310436',
};

export const MIRROR_TESTNET = 'https://testnet.mirrornode.hedera.com';
export const HASHSCAN_TESTNET = 'https://hashscan.io/testnet';

export const ROOT = process.cwd();
/** MARKET_CONFIG lets QA point the app at another pool without touching the committed config. */
export const MARKET_FILE = process.env.MARKET_CONFIG ? path.resolve(process.env.MARKET_CONFIG) : path.join(ROOT, 'config', 'market.testnet.json');
export const EVIDENCE_DIR = process.env.EVIDENCE_DIR ? path.resolve(process.env.EVIDENCE_DIR) : path.join(ROOT, 'evidence');

export function loadMarket(): MarketConfig | null {
  if (!fs.existsSync(MARKET_FILE)) return null;
  return JSON.parse(fs.readFileSync(MARKET_FILE, 'utf8')) as MarketConfig;
}

export const idToEvm = (id: string) => '0x' + BigInt(id.split('.')[2]).toString(16).padStart(40, '0');
export const evmToId = (evm: string) => `0.0.${BigInt(evm)}`;
/** EVM address for a Hedera id or an address that is already EVM. */
export const toEvm = (idOrAddr: string) => (idOrAddr.startsWith('0x') ? idOrAddr : idToEvm(idOrAddr));
