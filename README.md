# lean-lp

A liquidity agent for SaucerSwap V2 on Hedera: it turns an issuer's one-sentence market-quality target into the
smallest LP position that meets it, proves the result with on-chain quotes, or refuses with a reason.

> Use at most $10,000 of inventory. Let customers buy or sell the same $500 worth of our token at no more than 1%
> worse than our reference price.

The agent checks whether the pool already meets the brief. If not, it finds the cheapest concentrated-liquidity
position that does, deposits it, and re-quotes to prove it. If the brief cannot be met within the budget, it says
how much it would take and spends nothing.

## The test

* The trade quantity is fixed once from the reference price: `Q = notional / reference`.
* **Buy:** QuoterV2 `quoteExactOutput(Q)` must cost at most `notional × (1 + tolerance)`.
* **Sell:** QuoterV2 `quoteExactInput(Q)` must return at least `notional × (1 − tolerance)`.
* Pool fees are inside the quotes. Hedera gas and the SaucerSwap position fee (HBAR) are excluded and listed
  separately. A quote that reverts, fills only partly, or cannot be fetched is a fail.

## Outcomes

| Verdict | When | Spends |
| - | - | - |
| `improved` | the market failed; a position within budget was minted and the on-chain re-quote passes | yes |
| `compliant` | both quotes already pass | no |
| `refused` | the fee alone exceeds the tolerance, the pool price is outside the band, the cheapest fix exceeds the budget, or the wallet holds too little | no |
| `planned` | a dry run that would deposit | no |
| `deposit-did-not-fix` | a deposit was made but the re-quote still fails (reported, not hidden) | yes |
| `inconclusive` | the pool or a quote could not be read | no |

## How the agent decides

1. Parse the brief (plain English or fields) into budget, trade size and tolerance.
2. Read the pool (price, active liquidity, every initialized tick near the price) and take both QuoterV2 quotes.
3. Refuse on structure: the pool fee alone uses the tolerance, or the pool price is outside the tolerance band
   around the reference (that needs a trade, not depth).
4. Rebuild the pool in an exact bigint port of the Uniswap V3 swap math and confirm it reproduces both QuoterV2
   quotes to the smallest unit. A mismatch aborts the run.
5. Search tick ranges (symmetric sweep, then asymmetric refinement) for the cheapest position that passes both
   tests with a 5 bps margin, valuing inventory at the reference.
6. Over budget or short of inventory: refuse and say how much it would take.
7. Otherwise re-read the pool, mint through `multicall(mint, refundETH)` on the SaucerSwap V2 position manager, wait
   for the mirror node, and re-quote. The on-chain re-quote decides the verdict, not the model.

Every run is saved to `evidence/<id>.json`. The web page shows the recorded runs, re-checks each transaction against
the public mirror node, and offers a live read-only re-quote and a dry-run planner.

## Run it

Requires Node 20.9+ (`.nvmrc` says 22).

```bash
npm install
```

```bash
npm run dev
```

Open http://localhost:3000. With a market config present, the live check and dry-run planner need no key: they only
read the public mirror node.

### On Hedera testnet

1. Get a testnet account at [portal.hedera.com](https://portal.hedera.com).
2. Copy `.env.example` to `.env.local` and fill in `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY`. The file is
   git-ignored and only read on the server.
3. Set up a market, one of:
   * `npm run setup:budget` uses an existing SaucerSwap V2 pool (CLXY/WHBAR, 0.30%) with CLXY standing in for the
     issuer's token. Inventory and setup fit in about 10 HBAR; `-- --dry` estimates without sending anything.
   * `npm run setup` creates two fixture tokens (DEPTH and tUSD) and a fresh 0.15% pool with a thin starting market.
     Hedera's token and pool creation fees make this a few hundred HBAR.
4. Record the four scenarios in order (over-budget refusal, deposit, compliant re-run, structural refusal):

```bash
npm run demo
```

Single runs: `npm run agent -- "<brief>"` is a dry run; add `--execute` to spend, `--save` to keep a dry run's
evidence.

### On a local anvil chain

No Hedera account needed. This deploys the Uniswap V3 contracts SaucerSwap V2 forked (factory, position manager,
QuoterV2, with the 0.15% / spacing 30 fee tier) and the DEPTH/tUSD fixture market on
[anvil](https://book.getfoundry.sh/anvil/), then runs the real agent against it, deposits included. Anvil cannot run
Hedera's token service, so the pool and quote math are the same but the chain is not.

```bash
npm run anvil
```

In a second terminal:

```bash
npm run setup:local
```

```bash
npm run demo:local
```

```bash
npm run dev:local
```

Open http://localhost:3300. The signer is anvil's public dev account 0 (`LOCAL_PRIVATE_KEY` overrides it), and every
local write refuses to run unless the chain id is 31337. `dev:local` turns execution on with the admin token
`local-anvil` (override with `ADMIN_TOKEN`).

## Deploy

Any Node host works, for example Vercel:

1. Commit `config/market.testnet.json` and `evidence/*.json`; the page serves exactly these files.
2. Import the repository (framework preset: Next.js) and set **no** environment variables. The page then serves the
   recorded evidence, live re-quotes and dry runs, and `/operator` reports that execution is disabled.
3. Only for a private, authorized deployment: set `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY`,
   `EXECUTE_ENABLED=true` and a long random `ADMIN_TOKEN`.

## Safety

* Keys live only in server environment variables, never in the browser bundle or the repository.
* The only spending path is `POST /api/execute`, which requires `EXECUTE_ENABLED=true`, an operator key on the
  server and the `ADMIN_TOKEN` bearer (constant-time compared). One execution runs at a time.
* Public endpoints (`/api/plan`, `/api/tx`) are read-only and rate limited per IP and overall.
* Dry runs are labeled "simulation, not executed" and carry no transactions.

## Tests

```bash
npm test
```

```bash
npm run validate-sim
```

`validate-sim` compares the local swap model with QuoterV2 on a live testnet pool across sizes and both directions;
it must print `ALL MATCH`.

## Layout

| Path | Role |
| - | - |
| `src/lib/clmm/` | exact port of TickMath, SqrtPriceMath, SwapMath and the swap loop |
| `src/lib/hedera/` | mirror-node reads, QuoterV2 quotes, SDK writes (tokens, pool, approvals, mint) |
| `src/lib/local/` | anvil signer and EVM writes for local mode |
| `src/lib/agent/` | brief parser, solver, agent loop, evidence |
| `scripts/` | market setup, scenario runner, single-brief CLI, simulator check |
| `contracts/` | the 6-decimal fixture ERC20 used on anvil |
| `app/` | evidence page, operator page, API routes |

SaucerSwap V2 testnet contracts: factory `0.0.1197038`, position manager `0.0.1308184`, QuoterV2 `0.0.1390002`,
LP NFT `0.0.1310436`.
