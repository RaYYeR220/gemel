# Claims

Every public statement Gemel makes, with how strong its evidence is, where that evidence lives and how to reproduce it. The numbers themselves are rendered from `results/*.json` by `pnpm render` into the README and the other docs. This page holds the claims, not the numbers.

**Tiers**
- `VERIFIED-LIVE`: measured on the live testnet deployment. Every transaction behind it is public, and `pnpm proof:check` or `pnpm verify:onchain` re-reads it with no key.
- `REPRODUCIBLE`: computed by a committed script from committed inputs (real mainnet data, the contracts, the test suite). Rerunning it gives the same result.
- `MODELED`: a model on real data, not a measurement of Gemel running.
- `NOT-CLAIMED`: things we do not claim, listed [at the end](#not-claimed).

## Claims

| claim | where | tier | evidence | reproduce |
|---|---|---|---|---|
| Orders fill in the median times the tagline gives on Base and on Unichain, over the live orders it counts. | README, JUDGES | `VERIFIED-LIVE` | `results/latency.json`, [docs/latency.md](docs/latency.md) | `pnpm bench:latency` (funded `GEMEL_BENCH_KEY`), then `pnpm render` |
| Full-loop latency per path: p50 and p95 from origin block to settle block, with any single slow batch named. | README | `VERIFIED-LIVE` | [docs/latency.md](docs/latency.md), [PROOF.md](PROOF.md#full-loops) | as above |
| Every order the latency run sent is accounted for: filled, refunded, reclaimed, stuck, pending or never placed. | docs/latency.md | `VERIFIED-LIVE` | `results/latency.json` (`outcomes`, `others`) | `pnpm render` |
| One batch pays orders on both chains at one price. | README, docs/architecture.md | `VERIFIED-LIVE` | [PROOF.md](PROOF.md#full-loops): the netted rows share one Lasna clearing; cross-chain pairs and bursts in [docs/latency.md](docs/latency.md) | `pnpm proof:check` |
| Both hooks record the same price for a batch. That price re-derives from the batch's orders and the reserves before it, and every fill equals the pricing formula at it. | README, JUDGES | `VERIFIED-LIVE` | `apps/bench/src/verify-onchain.ts` | `pnpm verify:onchain` |
| Reactive transactions and the callbacks they trigger are on-chain for every path: order, reaction, clearing, settle. | PROOF.md | `VERIFIED-LIVE` | [PROOF.md](PROOF.md#full-loops) | `pnpm proof:check` |
| The contracts are deployed at the listed addresses on Lasna, Base Sepolia and Unichain Sepolia. | README, PROOF.md | `VERIFIED-LIVE` | [PROOF.md](PROOF.md#contracts), `contracts/deployments/*.json`, `contracts/deployments/txs-final.json` | `pnpm proof:check` |
| An LP deposits on either chain, and shares are kept once, on Reactive. | README | `VERIFIED-LIVE` | `results/lp.json`; the `proof-lp` block below and in [PROOF.md](PROOF.md#lp-deposit-and-exit) | `pnpm proof:check` |
| An LP who deposited on one chain withdraws on the other. The withdrawal is valued on Lasna and paid by callback on the chain it was asked on. | README, docs/architecture.md | `VERIFIED-LIVE` | `results/lp.json`; the `proof-lp` block below | `pnpm --filter @gemel/bench exec tsx src/lp.ts` (funded `GEMEL_BENCH_KEY`); `pnpm proof:check` |
| When the asked chain holds too little, the rest of a withdrawal is paid on the other chain, to the same address. | docs/architecture.md, docs/security.md | `REPRODUCIBLE` (tests) | `test_withdraw_otherChain_paidWhereTheInventoryIs`, `test_withdraw_smallLegFromTheOtherChain` (`contracts/test/GemelClearing.ops.t.sol`) | `cd contracts && forge test` |
| Inventory moves between chains with no keeper or relayer of ours: gETH by teleport, Circle USDC over CCTP v2 with Circle's Forwarding Service. | README, docs/architecture.md | `VERIFIED-LIVE` | `results/moves.json`; the `proof-moves` block below and in [PROOF.md](PROOF.md#inventory-moves) | `pnpm --filter @gemel/bench exec tsx src/moves.ts` (funded `GEMEL_BENCH_KEY` and `GEMEL_DEPLOYER_KEY`); `pnpm proof:check` |
| No server, keeper or relayer of ours sits in the loop. Every hop is a hook event, a Reactive reaction or a Reactive callback. | README, docs/architecture.md | `VERIFIED-LIVE` | [PROOF.md](PROOF.md#full-loops): each loop is four on-chain transactions; [docs/architecture.md](docs/architecture.md) | `pnpm proof:check` |
| Real Base and Unichain WETH/USDC pools drift apart: the average gap and the widest second in the README. | README | `REPRODUCIBLE` from real mainnet swaps | `results/real-gap.json`, `data/tape-*.json` and its `.meta.json` | `pnpm --filter @gemel/bench exec tsx src/realGap.ts` (from the committed tape); `pnpm fetch:data` refetches it |
| At the same fee, Gemel cost traders less than two plain pools split like the real ones, from netting volume inside batches. | README | `REPRODUCIBLE` | `results/replay.json`, `results/raw/replay-ledger*.json` | `pnpm replay` |
| On fees alone, today's real pools at their 0.05% tier are cheaper for traders than Gemel at 0.30%. Gemel at 0.05% is modeled, not replayed, and labelled so. | README | `REPRODUCIBLE` (Gemel at 0.05%: `MODELED`) | `results/replay.json` (`scenarios`) | `pnpm replay` |
| Gemel LPs earned slightly less than the control's in the replay. | README | `REPRODUCIBLE` | `results/replay.json` (`lp`) | `pnpm replay` |
| Inside Gemel the cross-chain price gap is zero after every batch: there is one curve and one price per batch. | README | `REPRODUCIBLE`, by construction | `results/replay.json` (`gap.gemelStructural`); `contracts/src/libraries/BatchMath.sol` | `pnpm replay`; `pnpm verify:onchain` |
| Longer batches cost LPs more: the batch-interval LP loss in "Why it needs Reactive Omni". | README | `MODELED` | `results/omni-ab.json`, `apps/bench/src/model/lvr.ts` | `pnpm --filter @gemel/bench exec tsx src/model/lvr.ts` |
| The same swap on two plain pools opens a gap that arbitrage closes at their LPs' cost (the control slice). | README, JUDGES | `VERIFIED-LIVE` once measured; see the `control-slice` block below | `results/control-slice.json` | `pnpm render` |
| Refused and refunded transactions behave as designed (negative controls). | PROOF.md | `VERIFIED-LIVE` | `results/safety.json`; the `safety` block below, each transaction in [PROOF.md](PROOF.md#negative-controls) | `pnpm --filter @gemel/bench exec tsx src/safety.ts` (funded `GEMEL_BENCH_KEY`); `pnpm proof:check` |
| An expired resting limit order is refunded by the first clearing after its deadline, not on a timer: resting orders don't keep Reactive's Cron running. | README | `VERIFIED-LIVE` | the refunded limit order in [PROOF.md](PROOF.md#negative-controls); the order scoreboard in the `safety` block below | `pnpm proof:check` |
| Limits hold, no payout exceeds custody, every order ends exactly once, teleports conserve gETH supply, and every reaction stays inside Reactive's gas cap. | docs/security.md | `REPRODUCIBLE` (tests) | `contracts/test`, `results/raw/forge-tests.json`, [docs/security.md](docs/security.md) | `cd contracts && forge test` |
| The SDK's clearing math matches the contracts'. | docs/architecture.md | `REPRODUCIBLE` (tests) | `packages/sdk/test/fixtures/batchmath-vectors.json`, written by `contracts/test/vectors` | `pnpm test` |

The live measurements this page points to.

The control slice:

<!-- gemel:control-slice -->
_not measured yet_
<!-- /gemel:control-slice -->

Inventory moves on the current deployment:

<!-- gemel:proof-moves -->
| move | direction | amount | burn tx | Lasna plan tx | landing tx | burn to landing | trigger to landing (upper bound) | CCTP fee |
|---|---|---|---|---|---|---|---|---|
| gETH teleport | Base → Unichain | 0.004988 gETH | [0x9a3bff53…](https://sepolia.basescan.org/tx/0x9a3bff53bfeb54b4699eae43091f5237d6ffc0d049bacd39166ca7e699f36d2d) | [0xb4f72c44…](https://lasna.reactscan.net/tx/0xb4f72c44b45ff724f80381934fdb5690b68bebb256ce25279d4c18cc35e71be8) | [0xef2c5822…](https://sepolia.uniscan.xyz/tx/0xef2c58220151f5efe6155d1b5ffdc36f659b83b7198ac1151c003a1c4e13642a) | 6.60 s | 7.00 s | – |
| USDC over CCTP v2 | Unichain → Base | 8.579986 USDC | [0x722fdfef…](https://sepolia.uniscan.xyz/tx/0x722fdfef70781758f82339b211d78d61739e5707288cb615a2ce7329e6b4aa81) | [0x35211739…](https://lasna.reactscan.net/tx/0x35211739af4aa7ee8d6cf9fb53c02cf1d88de0d4bf40153c43f9567b2bdcfb3d) | [0x9f9de8c3…](https://sepolia.basescan.org/tx/0x9f9de8c347b39dd4c44a2d5c5078a087ff086a48125a4aa3a5b3483b86056451) | 8.00 s | 10.80 s | 0.071715 USDC |

the triggering batch is the latest batch with an order on the receiving chain cleared before the move was planned; trigger to landing counts from that batch's settlement on the receiving chain, so it is an upper bound on trigger to landing (the crossing may have come in an earlier batch). burn to landing is the directly observed figure.

burn to landing spans two chains' block clocks (Base blocks carry 200 ms time, Unichain 1 s), so it carries each side's resolution (its block-time resolution) and any clock offset between the chains.
<!-- /gemel:proof-moves -->

The LP round trip on the current deployment:

<!-- gemel:proof-lp -->
| step | chain | transaction | detail |
|---|---|---|---|
| deposit | Base | [0x224b6a1a…](https://sepolia.basescan.org/tx/0x224b6a1aa80adaa4558acd78db9699b5aab05dc47c47cce482aec2822b62053e) | 1.7 USDC and 0.001025 gETH |
| shares minted | Lasna | [0xf07d4fe0…](https://lasna.reactscan.net/tx/0xf07d4fe0f5deabbb95570fc3f90092a52187da1d947163df7c88333495c843ef) | 9.90 s after the deposit was handed to the RPC (local clock, polled every 500 ms) |
| withdraw request | Unichain | [0x19a345af…](https://sepolia.uniscan.xyz/tx/0x19a345af02eb8f5bad389bc9e47926e9b04bd39526c25f4a9be4751e1c3a3164) | all shares |
| valued, shares burned | Lasna | [0x8828c6bd…](https://lasna.reactscan.net/tx/0x8828c6bd1ffb8d2f3fd11c2bee3f13822f5016f3efa534fc9009dd1307a67984) | Lasna block 9853565 |
| payout (paid) | Unichain | [0x728dc37f…](https://sepolia.uniscan.xyz/tx/0x728dc37f967eb68f10a80b17cb4aa672b00cd6856c66a58bdd2be3a1fd36b371) | 3.00 s after the request; 1.699999 USDC and 0.001025 gETH |
<!-- /gemel:proof-lp -->

Tests, live negative controls and every order since deployment:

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

A block that reads _not measured yet_ has no committed result behind it, and no claim rests on it.

## NOT-CLAIMED

- **Beating a polling keeper on raw latency.** A keeper that polls one chain and acts on it is faster. Gemel's claim is the full loop across two chains at one price.
- **Same-block fills.** Fills land ~2–4 s after the order. A plain pool fills in the same block.
- **Mainnet or real-value trading.** Testnet only: Reactive Lasna, Base Sepolia, Unichain Sepolia. gETH is a test token.
- **Protection from a sequencer that delays or censors an order into a later batch.** Batching removes ordering games inside a batch only.
- **Concentrated liquidity.** The curve is x·y=k.
- **Multiple pairs.** gETH/USDC only.
- **Partial fills.** An order fills in full or is refunded.
- **An external audit.** Our own review is in [docs/security.md](docs/security.md).
- **A live A/B of batch intervals.** The comparison of longer batches is modeled on real prices. No second deployment with longer batches ran live.
- **Lower trader cost than today's real pools.** At their 0.05% fee tier they are cheaper on fees alone.
- **Higher LP returns than plain pools.** In the replay, Gemel LPs earned slightly less.
- **Instant inventory moves.** A gETH teleport or a USDC move over CCTP takes 6–8 s from burn to landing.
- **Timed refunds of expired limit orders.** An expired resting limit order is refunded by the first clearing after its deadline, which waits for another order to arrive. Resting orders alone don't keep Reactive's Cron running.
