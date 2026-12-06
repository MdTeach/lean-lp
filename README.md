# lean-lp

A web app and agent that turn a token issuer's liquidity target into a verified SaucerSwap V2 position on Hedera
testnet. Built for ETHGlobal Agentic Markets (Hedera, Smartest DeFi Agent).

> Use at most $10,000 of inventory. Let customers buy or sell the same $500 worth of our token at no more than 1%
> worse than our reference price.

The agent checks whether the pool already meets that. If not, it finds the cheapest concentrated-liquidity position
that does, deposits it, and re-quotes to prove it. If the brief cannot be met within the budget, it says why and
spends nothing.

## The test

* Quantity is fixed once from the reference price: `Q = $500 / $0.25 = 2,000 DEPTH`.
* **Buy:** SaucerSwap V2 QuoterV2 `quoteExactOutput(Q)` must cost at most $505 in tUSD.
* **Sell:** QuoterV2 `quoteExactInput(Q)` must return at least $495 in tUSD.
* Pool fees are inside the quotes. Hedera gas and the SaucerSwap position fee (HBAR) are **excluded** and listed
  separately. A quote that reverts, fills only partly, or cannot be fetched is a **fail**.
* Reference prices are a **labeled testnet fixture**: 1 DEPTH = $0.25 and 1 tUSD = $1.00. Both tokens are created by
  the setup script; tUSD is not a real stablecoin.

## Outcomes

| Verdict | When | Spends |
| - | - | - |
| `improved` | market failed; a position within budget was minted and the on-chain re-quote passes | yes |
| `compliant` | both quotes already pass | no |
| `refused` | fee alone exceeds the tolerance, pool price is outside the band, cheapest fix exceeds the budget, or the wallet holds too little | no |
| `planned` | dry run that would deposit | no |
| `deposit-did-not-fix` | deposit made but the re-quote still fails (reported, not hidden) | yes |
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

Every run is saved to `evidence/<id>.json`. The public page shows the recorded runs, re-checks each transaction
against the public mirror node from the visitor's browser, and offers a live read-only re-quote and a dry-run planner.

## Run it on localhost

Requires Node 20.9+ (`.nvmrc` says 22).

```bash
npm install
```

```bash
npm run dev
```

Open http://localhost:3000. Without a configured market the page explains how to set one up. With
`config/market.testnet.json` present (committed after setup), the live check and dry-run planner work with **no key
at all**: they only read the public mirror node.

## Run the whole flow on a local anvil chain

No Hedera account needed. This deploys the Uniswap V3 contracts SaucerSwap V2 forked (factory, position manager,
QuoterV2, with the 0.15% / spacing 30 fee tier enabled) and the same thin DEPTH/tUSD fixture market on
[anvil](https://book.getfoundry.sh/anvil/), then runs the real agent against it, deposits included. It is not a fork of
Hedera: anvil cannot run Hedera's token service, so the pool and quote math are the same but the chain is not.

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

Open http://localhost:3300. `setup:local` writes `config/market.local.json` (git-ignored) and clears
`evidence/local`; `demo:local` records the same four runs as the testnet demo (over budget refused, deposit fixes it,
already compliant, tolerance below fee refused). `npm run agent:local -- --execute "<brief>"` runs one brief.

The signer is anvil's public dev account 0 (`LOCAL_PRIVATE_KEY` overrides it), and every local write refuses to run
unless the chain id is 31337. `dev:local` turns execution on with the admin token `local-anvil` (override with
`ADMIN_TOKEN`), so the operator page works too. `npm run anvil` saves chain state to `.anvil/state.json`; if you
delete it or start a fresh anvil, run `setup:local` again.

## Create the testnet market and record the evidence

1. Get a Hedera **testnet** account at [portal.hedera.com](https://portal.hedera.com) (free, comes with test HBAR).
   About 150 HBAR covers setup and the demo.
2. Copy `.env.example` to `.env.local` and fill in `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY`. The file is
   git-ignored and only read on the server.
3. Create the fixture tokens, the DEPTH/tUSD 0.15% pool and the thin starting market:

```bash
npm run setup
```

4. Record the four outcomes in order (over-budget refusal on the thin market, deposit, compliant re-run, structural
   refusal):

```bash
npm run demo
```

5. Commit `config/market.testnet.json` and `evidence/*.json`. The hosted page replays exactly these files.

Single runs: `npm run agent -- "<brief>"` is a dry run; add `--execute` to spend, `--save` to keep a dry run's
evidence.

## Deploy

Any Node host works; Vercel is the shortest path:

1. Import the repository in Vercel (framework preset: Next.js).
2. Set **no** environment variables for the public deployment. The page then serves the committed evidence, live
   re-quotes and dry runs, and `/operator` reports that execution is disabled.
3. Optional, for a private authorized deployment only: set `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY`,
   `EXECUTE_ENABLED=true` and a long random `ADMIN_TOKEN`. New evidence from `/operator` is returned as JSON to
   commit, since serverless file systems are read-only.

## Safety

* Keys live only in server environment variables, never in the browser bundle or the repository.
* The only spending path is `POST /api/execute`, which requires `EXECUTE_ENABLED=true`, an operator key on the
  server and the `ADMIN_TOKEN` bearer (constant-time compared). One execution runs at a time.
* Public endpoints (`/api/plan`, `/api/tx`) are read-only and rate limited per IP.
* Dry runs are labeled "simulation, not executed" and carry no transactions. Recorded transactions are re-verified
  live against the mirror node on every page view.

## Tests

```bash
npm test
```

```bash
npm run validate-sim
```

`validate-sim` compares the local swap model with QuoterV2 on a live testnet pool across sizes and both
directions; it must print `ALL MATCH`.

## Layout

| Path | Role |
| - | - |
| `src/lib/clmm/` | exact port of TickMath, SqrtPriceMath, SwapMath and the swap loop |
| `src/lib/hedera/` | mirror-node (or JSON-RPC) reads and QuoterV2 quotes; SDK writes (tokens, pool, mint) |
| `src/lib/local/` | anvil signer and EVM writes (approve, mint) for local mode |
| `src/lib/agent/` | brief parser, solver, agent loop, evidence |
| `scripts/` | `setup-testnet`, `setup-local`, `demo`, `agent`, `validate-sim` |
| `contracts/` | the 6-decimal fixture ERC20 used on anvil |
| `app/` | public evidence page, operator page, API routes |
| `config/`, `evidence/` | the testnet market and recorded runs |

SaucerSwap V2 testnet contracts used: factory `0.0.1197038`, position manager `0.0.1308184`, QuoterV2
`0.0.1390002`, LP NFT `0.0.1310436` (from the SaucerSwap docs).

Out of scope: mainnet, continuous rebalancing, custom exchanges, x402.
