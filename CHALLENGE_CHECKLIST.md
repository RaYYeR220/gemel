# Challenge checklist: Every Second Counts

Each judging criterion and each line of the track brief, with the exact place to check it.

## Judging criteria

| criterion | what to check | where |
|---|---|---|
| **Execution**: it runs; reactive transactions and the callbacks they trigger are visible on-chain | Full loops on both chains: the order, the Lasna reaction (`OrderSeen`), the Lasna clearing (`BatchCleared`) and the settle callback, each linked. Inventory moves and an LP round trip, each a chain of reactions and callbacks. Negative controls that revert or refund. A judge can trigger new orders from the live app. | [PROOF.md](PROOF.md), `pnpm proof:check`, {{LIVE_URL}}/app |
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
| "Liquidity that moves to wherever it's needed" | After every batch the clearing contract checks custody per chain and moves gETH by teleport and USDC over CCTP v2 to the chain that runs short, with no keeper. Both lanes ran live on the current deployment: the `proof-moves` block below and in [PROOF.md](PROOF.md#inventory-moves). One LP deposit backs both chains. |
| "Vaults that rebalance as conditions shift" | Custody rebalances toward each chain's recent payout demand whenever a chain falls under its watermark: the same live moves. |
| "Withdrawal queues that settle the moment they can" | LP exits queue on Lasna and are valued and paid in the first reaction where no settlement is open. Live: an LP deposited on Base and withdrew every share on Unichain. See the `proof-lp` block below and [PROOF.md](PROOF.md#lp-deposit-and-exit). |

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

Inventory that moved between the chains on its own, burn to landing:

<!-- gemel:proof-moves -->
| move | direction | amount | burn tx | Lasna plan tx | landing tx | burn to landing | trigger to landing (upper bound) | CCTP fee |
|---|---|---|---|---|---|---|---|---|
| gETH teleport | Base → Unichain | 0.004988 gETH | [0x9a3bff53…](https://sepolia.basescan.org/tx/0x9a3bff53bfeb54b4699eae43091f5237d6ffc0d049bacd39166ca7e699f36d2d) | [0xb4f72c44…](https://lasna.reactscan.net/tx/0xb4f72c44b45ff724f80381934fdb5690b68bebb256ce25279d4c18cc35e71be8) | [0xef2c5822…](https://sepolia.uniscan.xyz/tx/0xef2c58220151f5efe6155d1b5ffdc36f659b83b7198ac1151c003a1c4e13642a) | 6.60 s | 7.00 s | – |
| USDC over CCTP v2 | Unichain → Base | 8.579986 USDC | [0x722fdfef…](https://sepolia.uniscan.xyz/tx/0x722fdfef70781758f82339b211d78d61739e5707288cb615a2ce7329e6b4aa81) | [0x35211739…](https://lasna.reactscan.net/tx/0x35211739af4aa7ee8d6cf9fb53c02cf1d88de0d4bf40153c43f9567b2bdcfb3d) | [0x9f9de8c3…](https://sepolia.basescan.org/tx/0x9f9de8c347b39dd4c44a2d5c5078a087ff086a48125a4aa3a5b3483b86056451) | 8.00 s | 10.80 s | 0.071715 USDC |

the triggering batch is the latest batch with an order on the receiving chain cleared before the move was planned; trigger to landing counts from that batch's settlement on the receiving chain, so it is an upper bound on trigger to landing (the crossing may have come in an earlier batch). burn to landing is the directly observed figure.

burn to landing spans two chains' block clocks (Base blocks carry 200 ms time, Unichain 1 s), so it carries each side's resolution (its block-time resolution) and any clock offset between the chains.
<!-- /gemel:proof-moves -->

An LP round trip across the chains, from deposit to payout:

<!-- gemel:proof-lp -->
| step | chain | transaction | detail |
|---|---|---|---|
| deposit | Base | [0x224b6a1a…](https://sepolia.basescan.org/tx/0x224b6a1aa80adaa4558acd78db9699b5aab05dc47c47cce482aec2822b62053e) | 1.7 USDC and 0.001025 gETH |
| shares minted | Lasna | [0xf07d4fe0…](https://lasna.reactscan.net/tx/0xf07d4fe0f5deabbb95570fc3f90092a52187da1d947163df7c88333495c843ef) | 9.90 s after the deposit was handed to the RPC (local clock, polled every 500 ms) |
| withdraw request | Unichain | [0x19a345af…](https://sepolia.uniscan.xyz/tx/0x19a345af02eb8f5bad389bc9e47926e9b04bd39526c25f4a9be4751e1c3a3164) | all shares |
| valued, shares burned | Lasna | [0x8828c6bd…](https://lasna.reactscan.net/tx/0x8828c6bd1ffb8d2f3fd11c2bee3f13822f5016f3efa534fc9009dd1307a67984) | Lasna block 9853565 |
| payout (paid) | Unichain | [0x728dc37f…](https://sepolia.uniscan.xyz/tx/0x728dc37f967eb68f10a80b17cb4aa672b00cd6856c66a58bdd2be3a1fd36b371) | 3.00 s after the request; 1.699999 USDC and 0.001025 gETH |
<!-- /gemel:proof-lp -->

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

A block that reads _not measured yet_ has no committed result behind it. Until the control slice has one, the Usefulness row rests on the replay and the real-gap measurement.
