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
| Orders fill in the median times the README's opening gives on Base and on Unichain, over the testnet orders it counts. | README, JUDGES | `VERIFIED-LIVE` | `results/latency.json`, [docs/latency.md](docs/latency.md) | `pnpm bench:latency` (funded `GEMEL_BENCH_KEY`), then `pnpm render` |
| Full-loop latency per path: p50 and p95 from origin block to settle block, with any single slow batch named. A trader's own client sees the fill later, by the time its RPC takes to report it. | README | `VERIFIED-LIVE` | [docs/latency.md](docs/latency.md), [PROOF.md](PROOF.md#full-loops), `results/latency.json` (`client`) | as above |
| An order clears one Lasna block after Reactive sees it. | README | `VERIFIED-LIVE` | `results/latency.json` (`lasna`), [docs/latency.md](docs/latency.md) | as above |
| Every order the latency run sent is accounted for: filled, refunded, reclaimed, stuck, pending or never placed. | docs/latency.md, PROOF.md | `VERIFIED-LIVE` | `results/latency.json` (`outcomes`, `others`) | `pnpm render` |
| One batch pays orders on both chains at one price. | README, docs/architecture.md | `VERIFIED-LIVE` | [PROOF.md](PROOF.md#full-loops): the netted rows share one Lasna clearing; cross-chain pairs and bursts in [docs/latency.md](docs/latency.md) | `pnpm proof:check` |
| Each chain a batch pays records that batch's price, the price the clearing contract logged. That price re-derives from the batch's orders and the reserves before it, and every fill equals the pricing formula at it. | README, JUDGES | `VERIFIED-LIVE` | `apps/bench/src/verify-onchain.ts` | `pnpm verify:onchain` |
| Reactive transactions and the callbacks they trigger are on-chain for every path: order, reaction, clearing, settle. | PROOF.md | `VERIFIED-LIVE` | [PROOF.md](PROOF.md#full-loops) | `pnpm proof:check` |
| The contracts are deployed at the listed addresses on Lasna, Base Sepolia and Unichain Sepolia. | README, PROOF.md | `VERIFIED-LIVE` | [PROOF.md](PROOF.md#contracts), `contracts/deployments/*.json`, `contracts/deployments/txs-final.json` | `pnpm proof:check` |
| An LP deposits on either chain, and shares are kept once, on Reactive. | README | `VERIFIED-LIVE` | `results/lp.json`, [PROOF.md](PROOF.md#lp-deposit-and-exit) | `pnpm proof:check` |
| An LP who deposited on one chain withdraws on the other. The withdrawal is valued on Lasna and paid by callback on the chain it was asked on. | README, docs/architecture.md | `VERIFIED-LIVE` | `results/lp.json`, [PROOF.md](PROOF.md#lp-deposit-and-exit) | `pnpm --filter @gemel/bench exec tsx src/lp.ts` (funded `GEMEL_BENCH_KEY`); `pnpm proof:check` |
| When the asked chain holds too little, the rest of a withdrawal is paid on the other chain, to the same address. | docs/architecture.md, docs/security.md | `REPRODUCIBLE` (tests) | `test_withdraw_otherChain_paidWhereTheInventoryIs`, `test_withdraw_smallLegFromTheOtherChain` (`contracts/test/GemelClearing.ops.t.sol`) | `cd contracts && forge test` |
| Inventory moves between chains with no keeper or relayer of ours: gETH by teleport, Circle's testnet USDC over CCTP v2 with Circle's Forwarding Service. Each takes seconds from burn to landing. | README, docs/architecture.md | `VERIFIED-LIVE` | `results/moves.json`, [PROOF.md](PROOF.md#inventory-moves) | `pnpm --filter @gemel/bench exec tsx src/moves.ts` (funded `GEMEL_BENCH_KEY` and `GEMEL_DEPLOYER_KEY`); `pnpm proof:check` |
| No server, keeper or relayer of ours sits in the loop. Every hop is a hook event, a Reactive reaction or a Reactive callback. | README, docs/architecture.md | `VERIFIED-LIVE` | [PROOF.md](PROOF.md#full-loops): each loop is four on-chain transactions; [docs/architecture.md](docs/architecture.md) | `pnpm proof:check` |
| Every order costs the clearing contract Reactive gas, at the per-order rate the README gives. | README | `VERIFIED-LIVE` | `results/latency.json` (`lreact`): its balance before the latency run and after it | `pnpm bench:latency` |
| The pool is small: the reserves the README gives, read when the inventory-move run started. | README | `VERIFIED-LIVE` | `results/moves.json` (`policy.before`) | `pnpm gemel status` reads the reserves now |
| Refused and refunded transactions behave as designed (negative controls). | PROOF.md | `VERIFIED-LIVE` | `results/safety.json`, [PROOF.md](PROOF.md#negative-controls) | `pnpm --filter @gemel/bench exec tsx src/safety.ts` (funded `GEMEL_BENCH_KEY`); `pnpm proof:check` |
| An expired resting limit order is refunded by the first clearing after its deadline, not on a timer: resting orders don't keep Reactive's Cron running. | README | `VERIFIED-LIVE` | the refunded limit order in [PROOF.md](PROOF.md#negative-controls); the order scoreboard in the README's [Proof](README.md#proof) | `pnpm proof:check` |
| Real Base and Unichain WETH/USDC pools drift apart: the average gap and the widest second in the README. | README | `REPRODUCIBLE` from real mainnet swaps | `results/real-gap.json`, `data/tape-*.json` and its `.meta.json` | `pnpm --filter @gemel/bench exec tsx src/realGap.ts` (from the committed tape); `pnpm fetch:data` refetches it |
| At the same fee, Gemel cost traders less than two plain pools split like the real ones, from netting volume inside batches. | README | `REPRODUCIBLE` | `results/replay.json`, `results/raw/replay-ledger*.json` | `pnpm replay` |
| On fees alone, today's real pools at their 0.05% tier are cheaper for traders than Gemel at 0.30%. Gemel at 0.05% is modeled, not replayed, and labelled so. | README | `REPRODUCIBLE` (Gemel at 0.05%: `MODELED`) | `results/replay.json` (`scenarios`) | `pnpm replay` |
| Gemel LPs earned slightly less than the control's in the replay. | README | `REPRODUCIBLE` | `results/replay.json` (`lp`) | `pnpm replay` |
| Best case: one trader's equal-size opposite cross-chain orders net inside Gemel at the mid, with no price impact and no fee, while the same trades on two plain v4 pools holding the same total depth cost about 312 bps and open a gap. It needs opposite flow arriving together, and the pairs that did not clear together are excluded; on replayed real flow almost nothing nets. | README, PROOF.md | `VERIFIED-LIVE` (best case: offsetting flow) | `results/control-slice.json`, [PROOF.md](PROOF.md#plain-pools-side-by-side), `contracts/deployments/control/*.json` | `pnpm proof:check`; the run itself is `apps/bench/src/control/slice.ts` (funded `GEMEL_BENCH_KEY`) |
| With one curve there is no cross-chain gap to arbitrage. At real depth the replay measured cross-chain arbitrage between the two control pools near zero. | README | `REPRODUCIBLE`, by construction | `results/replay.json` (`gap.gemelStructural`, `lp.controlArbLossBpsOfTvl`); `contracts/src/libraries/BatchMath.sol` | `pnpm replay` |
| Longer batches cost LPs more: the batch-interval LP loss in the README. Before Omni, Reactive ran ~7 s blocks, per the organisers' [buildathon page](https://dorahacks.io/hackathon/reactive-omni-buildathon/detail). | README | `MODELED` | `results/omni-ab.json`, `apps/bench/src/model/lvr.ts` | `pnpm --filter @gemel/bench exec tsx src/model/lvr.ts` |
| A whole batch clears inside one Reactive reaction: the worst clearing the tests build and the worst live batch, both under the 900,000-gas cap. | README, docs/architecture.md | `REPRODUCIBLE` (tests); live figure `VERIFIED-LIVE` | `results/gas.json`, `contracts/test/Gas.t.sol`, [the batch-18 reaction](https://lasna.reactscan.net/tx/0x8de33e629ed8f323fc896cab1dd3911a5d0510a169310989b51d0dfcd7fbc6b6) | `pnpm --filter @gemel/bench exec tsx src/gas.ts` |
| Limits hold, no payout exceeds custody, every order ends exactly once, teleports conserve gETH supply, and every reaction stays inside Reactive's gas cap. | docs/security.md | `REPRODUCIBLE` (tests) | `contracts/test`, `results/raw/forge-tests.json`, [docs/security.md](docs/security.md) | `cd contracts && forge test` |
| The SDK's clearing math matches the contracts'. | docs/architecture.md | `REPRODUCIBLE` (tests) | `packages/sdk/test/fixtures/batchmath-vectors.json`, written by `contracts/test/vectors` | `pnpm test` |

## NOT-CLAIMED

- **Beating a polling keeper on raw latency.** A keeper that polls one chain and acts on it is faster. Gemel's claim is the full loop across two chains at one price.
- **Same-block fills.** Fills land ~2–4 s after the order. A plain pool fills in the same block.
- **Composability within the swap transaction.** The hook is async: the swap transaction carries no output, and only exact-input swaps are accepted.
- **A live plain-pool control in the app.** The side-by-side is recorded, not repeatable from the demo: the app's plain-pool button stays disabled.
- **Gemel's saving on ordinary flow.** The recorded side-by-side is the best case, offsetting flow that arrives together. On replayed real flow the same-fee edge is under 1 bps.
- **Mainnet or real-value trading.** Testnet only: Reactive Lasna, Base Sepolia, Unichain Sepolia. gETH is a test token, and the USDC is Circle's testnet USDC.
- **Protection from a sequencer that delays or censors an order into a later batch.** Batching removes ordering games inside a batch only.
- **Full protection from price impact inside a batch.** Someone who joins your batch and sells in the next can take part of your price impact. Your `minOut` caps it.
- **Concentrated liquidity.** The curve is x·y=k.
- **Multiple pairs.** gETH/USDC only.
- **Partial fills.** An order fills in full or is refunded.
- **An external audit.** Our own review is in [docs/security.md](docs/security.md).
- **Decentralised administration.** Each contract has one owner key and no timelock.
- **A live A/B of batch intervals.** The comparison of longer batches is modeled on real prices. No second deployment with longer batches ran live.
- **Lower trader cost than today's real pools.** At their 0.05% fee tier they are cheaper on fees alone.
- **Higher LP returns than plain pools.** In the replay, Gemel LPs earned slightly less.
- **Instant inventory moves.** Moves take seconds from burn to landing: see [PROOF.md](PROOF.md#inventory-moves).
- **Timed refunds of expired limit orders.** An expired resting limit order is refunded by the first clearing after its deadline, which waits for another order to arrive. Resting orders alone don't keep Reactive's Cron running.
