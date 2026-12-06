import { MIRROR_TESTNET, loadMarket } from '@/lib/config';
import { localTxStatus } from '@/lib/local/evm';
import { txStatus } from '@/lib/hedera/mirror';
import { json, rateLimited } from '@/lib/server';

export const dynamic = 'force-dynamic';

/** Server-side fallback for receipt checks when the browser cannot reach the mirror node directly. */
export async function GET(req: Request) {
  if (rateLimited(req, 60)) return json({ error: 'Too many requests.' }, 429);
  const id = new URL(req.url).searchParams.get('id') ?? '';
  const m = loadMarket();
  if (m?.network === 'local' && /^0x[0-9a-fA-F]{64}$/.test(id)) return json(await localTxStatus(m.rpcUrl!, id));
  if (!/^0\.0\.\d+[-@]\d+[-.]\d+$/.test(id)) return json({ error: 'bad transaction id' }, 400);
  return json(await txStatus(MIRROR_TESTNET, id));
}
