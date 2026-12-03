# Challenge checklist: Every Second Counts

Each judging criterion and each line of the track brief, with the exact place to check it.

## Judging criteria

| criterion | what to check | where |
|---|---|---|
| **Execution**: it runs; reactive transactions and the callbacks they trigger are visible on-chain | Full loops on both chains: the order, the Lasna reaction (`OrderSeen`), the Lasna clearing (`BatchCleared`) and the settle callback, each linked. A judge can trigger new ones from the live app. | [PROOF.md](PROOF.md#full-loops), `pnpm proof:check`, {{LIVE_URL}}/app |
| **Integration**: the reactive contract does the real work | `GemelClearing` on Lasna is the exchange: it holds the only curve, the order book and the LP shares, and it clears every batch at one price, through `ClearingEngine`. It decides inventory moves and pays every fill, refund and LP payout by callback. The hooks take orders, hold custody and pay out only when the clearing contract calls back. | `contracts/src/clearing/GemelClearing.sol`, `contracts/src/clearing/ClearingEngine.sol`, `contracts/src/libraries/BatchMath.sol`; a `BatchCleared` transaction in [PROOF.md](PROOF.md#full-loops) |
| **Usefulness**: a real user problem | Fragmented pools of one pair drift apart, and LPs pay for every gap that arbitrage closes. The gap is measured on real mainnet swaps. Gemel was replayed against two plain pools on the same tape, for trader cost and LP P&L, with the results that go against it stated too. | README "[The numbers](README.md#the-numbers)" (`real-gap`, `real-gap-max`, `replay-table` blocks); the live control slice below |
| **Craft**: readable code, a working demo, followable docs | The Foundry suite (unit, fuzz, invariants, an in-process loop of both chains and the clearing contract, gas worst cases), the SDK and CLI, a zero-key on-chain verifier, a five-button live demo, and docs where every number is rendered from a results file. | `contracts/test`, `pnpm test`, `pnpm verify:onchain`, {{LIVE_URL}}/app, [JUDGES.md](JUDGES.md), [CLAIMS.md](CLAIMS.md), the `safety` block below |

## What the track brief asks for

| line from the brief | where it is met |
|---|---|
| "working prototype on Unichain Sepolia, Base Sepolia, or both" | **Both.** One `GemelHook` on each chain, cleared together by one reactive contract on Lasna: [PROOF.md](PROOF.md#contracts). Live orders on both: [PROOF.md](PROOF.md#full-loops). |
| "Latency numbers measured across the full loop, showing why the idea needs Reactive Omni" | Full-loop latency per path, from origin block to settle block on live orders: [docs/latency.md](docs/latency.md). Why the block time matters, as the LP loss of longer batches: the `omni-ab` block in the README's "[Why it needs Reactive Omni](README.md#why-it-needs-reactive-omni)". |

## The track's ideas, and how Gemel answers them

| idea in the brief | Gemel |
|---|---|
| "Arbitrage on price gaps between pools" | Turned around: with one curve on both chains, the gap cannot open, so there is nothing to arbitrage between Gemel's two pools. |
| "Liquidity that moves to wherever it's needed" | After every batch the clearing contract checks custody per chain and moves gETH by teleport and USDC over CCTP v2 to the chain that runs short. One LP deposit backs both chains. |
| "Vaults that rebalance as conditions shift" | Custody rebalances toward each chain's recent payout demand whenever a chain falls under its watermark. |
| "Withdrawal queues that settle the moment they can" | LP exits queue on Lasna and are valued and paid in the first reaction where no settlement is open. |

## Submission requirements

| requirement | where |
|---|---|
| Public open-source repository | {{REPO_URL}} ([MIT](LICENSE)) |
| Deployed contract addresses | [PROOF.md](PROOF.md#contracts) |
| Transaction hashes showing the full loop, origin event to callback | [PROOF.md](PROOF.md#full-loops) |
| Demo video | {{VIDEO_URL}} |
| Runs on Reactive Lasna with Base Sepolia and Unichain Sepolia | [PROOF.md](PROOF.md#contracts) |

## Live measurements referenced above

The control slice: the same swap on two plain pools, measured live.

<!-- gemel:control-slice -->
_not measured yet_
<!-- /gemel:control-slice -->

The safety scoreboard: test counts and live negative controls.

<!-- gemel:safety -->
Foundry: 257 of 257 tests pass across 17 suites (0 failed); 10000 fuzz runs per test, invariants 256 runs of depth 64.

Live controls on the deployed pools, 10 transactions:

| result | control | chains |
|---|---|---|
| ✓ | a resting limit order cannot be reclaimed before its reclaim time | Base |
| ✓ | a resting limit that cannot be met is refunded with its input intact | Unichain |
| ✓ | an exact-output swap is refused by the hook | Base and Unichain |
| ✓ | a swap with no order data is refused by the hook | Base and Unichain |
| ✓ | an order below the minimum size is refused by the hook | Base and Unichain |
| ✓ | an order whose payout address is the USDC token itself is refused | Base and Unichain |

Order scoreboard: 311 placed, 305 filled, 4 refunded, 0 reclaimed, 0 skipped; 0 stuck orders, 0 stuck callbacks, 0 failed clearings, over 199 batches. Counts every order since deployment on both hooks (not only the controls). 2 of 311 orders are neither filled, refunded nor reclaimed: 2 of them were resting limit orders (0 open) at the time of this read, and a resting limit is refunded by the next clearing after its deadline, so it stays in this gap until another order arrives.
<!-- /gemel:safety -->

A block that reads _not measured yet_ has no committed result behind it. Until it has one, the Usefulness row rests on the replay and the real-gap measurement, and the Craft row on the test suite as it runs with `forge test`.
