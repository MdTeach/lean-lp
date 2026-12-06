// Cross-checks the local swap simulator against SaucerSwap V2 QuoterV2 on a live testnet pool.
// Usage: tsx scripts/validate-sim.ts [poolEvm] (defaults to the testnet SAUCE/WHBAR 0.30% pool, or the configured market)
import { ethers } from 'ethers';
import { simulateSwap } from '../src/lib/clmm/pool';
import { MIRROR_TESTNET, SAUCERSWAP_TESTNET, idToEvm, loadMarket } from '../src/lib/config';
import { QUOTER_ABI, mirrorCall, mirrorCaller, readPool } from '../src/lib/hedera/mirror';

const DEFAULT_POOL = '0x37814eDc1ae88cf27c0C346648721FB04e7E0AE7';

async function main() {
  const market = loadMarket();
  const poolEvm = process.argv[2] ?? market?.pool.evm ?? DEFAULT_POOL;
  const quoter = idToEvm(SAUCERSWAP_TESTNET.quoter);
  const s = await readPool(mirrorCaller(MIRROR_TESTNET), poolEvm);
  console.log(`pool ${poolEvm} tick=${s.tick} L=${s.liquidity} fee=${s.feePips} spacing=${s.tickSpacing} ticks=${s.ticks.size}`);

  let mismatches = 0;
  const amounts = [1n, 1_000n, 100_000n, 10_000_000n, 1_000_000_000n, 50_000_000_000n];
  for (const zeroForOne of [true, false]) {
    const [tin, tout] = zeroForOne ? [s.token0, s.token1] : [s.token1, s.token0];
    for (const a of amounts) {
      const inPath = ethers.solidityPacked(['address', 'uint24', 'address'], [tin, s.feePips, tout]);
      const outPath = ethers.solidityPacked(['address', 'uint24', 'address'], [tout, s.feePips, tin]);
      const simIn = simulateSwap(s, zeroForOne, a);
      const simOut = simulateSwap(s, zeroForOne, -a);
      const q = async (fn: string, p: string) => {
        try {
          return BigInt(QUOTER_ABI.decodeFunctionResult(fn, await mirrorCall(MIRROR_TESTNET, quoter, QUOTER_ABI.encodeFunctionData(fn, [p, a])))[0]);
        } catch {
          return null;
        }
      };
      const [qIn, qOut] = await Promise.all([q('quoteExactInput', inPath), q('quoteExactOutput', outPath)]);
      const expIn = simIn.filled ? simIn.amountOut : null;
      const expOut = simOut.filled ? simOut.amountIn : null;
      const okIn = qIn === expIn || (qIn !== null && expIn !== null && qIn === expIn);
      const okOut = qOut === expOut;
      if (!okIn || !okOut) mismatches++;
      console.log(
        `${zeroForOne ? '0->1' : '1->0'} amt=${a}  exactIn sim=${expIn} quoter=${qIn} ${okIn ? 'OK' : 'MISMATCH'}  exactOut sim=${expOut} quoter=${qOut} ${okOut ? 'OK' : 'MISMATCH'}`,
      );
    }
  }
  console.log(mismatches === 0 ? 'ALL MATCH' : `${mismatches} MISMATCHES`);
  process.exit(mismatches === 0 ? 0 : 1);
}
main();
