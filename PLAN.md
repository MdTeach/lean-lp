# lean-lp: implementation plan

## What the brief asks, restated as one test

Given a reference price `P_ref` for the issuer token and a brief
`(budget B, notional N, tolerance t)`:

* fix the quantity once: `Q = N / P_ref` (in token units, rounded down to the token's decimals)
* **buy test**: SaucerSwap V2 QuoterV2 `quoteExactOutput(Q)` must cost `<= N * (1 + t)` in the quote token
* **sell test**: QuoterV2 `quoteExactInput(Q)` must return `>= N * (1 - t)`
* pool fees are inside the quote; Hedera network fees (gas, the HBAR mint fee) are excluded and shown separately
* a quote that reverts, under-fills, or cannot be fetched is a **fail**, never a pass

For the default brief `B = $10,000, N = $500, t = 1%` that is `buy <= $505`, `sell >= $495`.

## Iteration on the idea (what changed from the first sketch, and why)

1. **Own fixture market instead of a borrowed pool.** Existing testnet pools have arbitrary prices with no
   independent USD reference. The setup script creates two HTS tokens, `DEPTH` (the issuer token) and
   `tUSD` (a fixture dollar), and one SaucerSwap V2 pool `DEPTH/tUSD` at the 0.15% fee tier. Reference prices
   are a labeled testnet fixture: `DEPTH = $0.25`, `tUSD = $1.00`. Quotes in tUSD then read directly as dollars.
2. **All three outcomes on the same pool, in sequence.** (a) The thin seeded market fails, the agent deposits,
   the market passes. (b) The same brief re-run afterwards finds the market compliant and spends nothing.
   (c) A brief with too small a budget is refused, and a brief whose tolerance is below the pool fee is refused
   on structure alone. One pool, one deposit, three honest decisions.
3. **Model, then verify on chain.** The agent searches positions with an exact local port of the Uniswap V3
   swap math (SaucerSwap V2 is a V3 fork), but no decision rests on the model alone: the "before" and "after"
   numbers are QuoterV2 calls, and the simulator is cross-checked against QuoterV2 on the live pool before its
   plan is trusted. A mismatch aborts the run.
4. **Mispricing guard.** Liquidity cannot fix a pool whose spot price is already outside the tolerance band
   around the reference (only a trade can). The agent detects that and refuses rather than burning budget.
5. **Smallest sufficient position.** The search picks the tick range and liquidity with the lowest inventory
   cost (valued at the reference) that passes both tests with a small safety margin (5 bps of notional), so the
   on-chain verification is not lost to rounding or tick spacing.
6. **Evidence you can check, not just read.** Every run is saved as a JSON evidence file. A confirmed deposit
   carries its Hedera transaction id; the page re-fetches that transaction from the public mirror node in the
   visitor's session and shows its status. Dry runs are labeled "simulation, not executed" and never show a
   receipt.
7. **No public spending path.** Execution happens through a CLI, or through an API route that needs both a
   server-side operator key and an `ADMIN_TOKEN`. The public deployment is read-only: recorded evidence, live
   re-quotes, and dry-run planning.

## Agent loop

1. Parse the brief (plain English or form fields) into `{budgetUsd, notionalUsd, toleranceBps}`.
2. Observe: read pool state (slot0, active liquidity, initialized ticks) and take both QuoterV2 quotes.
3. Decide:
   * both pass: **compliant**, no deposit
   * fee tier >= tolerance: **refuse** (structurally infeasible)
   * spot outside the band: **refuse** (mispriced, needs a trade, out of scope)
   * else search positions; cheapest passing cost > budget, or wallet inventory short: **refuse** with the minimum needed
   * else **deposit** the chosen position
4. Act: associate tokens and the LP NFT if needed, grant allowances to the position manager, call
   `multicall(mint, refundETH)` with the HBAR mint fee.
5. Verify: wait for the mirror node to reflect the new liquidity, re-quote both directions, record pass or fail
   honestly, save evidence.

## Components

| Path | Role |
| - | - |
| `src/lib/clmm/` | exact bigint port of TickMath, SqrtPriceMath, SwapMath, the swap loop, position amounts |
| `src/lib/hedera/` | mirror-node reads, QuoterV2 quotes, pool snapshot, SDK writes (create tokens, pool, mint) |
| `src/lib/agent/` | brief parser, solver, run orchestrator, evidence types |
| `scripts/` | `setup-testnet` (fixture tokens + pool + thin seed), `agent` (run a brief), `validate-sim` |
| `app/` | Next.js UI: public evidence page, live check, dry-run planner, token-gated operator page |
| `evidence/` | recorded runs (committed, replayed by the hosted page) |

## Done when

* simulator matches QuoterV2 to the smallest unit on a live testnet pool, both directions
* unit tests cover parser, math, solver, and the three decision branches
* `npm run dev` serves the full page on localhost; read-only features work with no key
* with a testnet operator key: setup, deposit, compliant re-run and refusal produce four evidence files with
  real HashScan links, all verified live by the page
