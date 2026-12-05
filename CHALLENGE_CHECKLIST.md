# Challenge checklist: Every Second Counts

Each judging criterion and each line of the track brief, with the exact place to check it.

## Judging criteria

| criterion | what to check | where |
|---|---|---|
| **Execution**: it runs; reactive transactions and the callbacks they trigger are visible on-chain | Full loops on both chains: the order, the Lasna reaction (`OrderSeen`), the Lasna clearing (`BatchCleared`) and the settle callback, each linked. Inventory moves and an LP round trip, each a chain of reactions and callbacks. Negative controls that revert or refund. A judge can trigger new orders from the live app. | [PROOF.md](PROOF.md), `pnpm proof:check`, https://gemel-lilac.vercel.app/app |
| **Integration**: the reactive contract does the real work | `GemelClearing` on Lasna is the exchange: it holds the only curve, the order book and the LP shares, and it clears every batch at one price, through `ClearingEngine`. It decides inventory moves and pays every fill, refund and LP payout by callback. The hooks take orders, hold custody and pay out only when the clearing contract calls back. | `contracts/src/clearing/GemelClearing.sol`, `contracts/src/clearing/ClearingEngine.sol`, `contracts/src/libraries/BatchMath.sol`; a `BatchCleared` transaction in [PROOF.md](PROOF.md#full-loops) |
| **Usefulness**: a real user problem | Fragmented pools of one pair drift apart, and LPs pay for every gap that arbitrage closes. The gap is measured on real mainnet swaps. Gemel was replayed against two plain pools on the same tape, for trader cost and LP P&L, with the results that go against it stated too. A recorded live side-by-side on two plain v4 pools shows the best case (offsetting flow); the replay shows the typical one. | README "[The numbers](README.md#the-numbers)" and its opening; [PROOF.md](PROOF.md#plain-pools-side-by-side) |
| **Craft**: readable code, a working demo, followable docs | The Foundry suite (unit, fuzz, invariants, an in-process loop of both chains and the clearing contract, gas worst cases), the SDK and CLI, a zero-key on-chain verifier, a live demo, and docs where every number is rendered from a results file. | `contracts/test`, `pnpm test`, `pnpm verify:onchain`, https://gemel-lilac.vercel.app/app, [JUDGES.md](JUDGES.md), [CLAIMS.md](CLAIMS.md); test counts in the README's [Proof](README.md#proof) |

## What the track brief asks for

| line from the brief | where it is met |
|---|---|
| "working prototype on Unichain Sepolia, Base Sepolia, or both" | **Both.** One `GemelHook` on each chain, cleared together by one reactive contract on Lasna: [PROOF.md](PROOF.md#contracts). Live orders on both: [PROOF.md](PROOF.md#full-loops). |
| "Latency numbers measured across the full loop, showing why the idea needs Reactive Omni" | Full-loop latency per path, from origin block to settle block on live orders: [docs/latency.md](docs/latency.md). Why the block time matters: the README's opening, and the LP loss of longer batches in "[Why it needs Reactive Omni](README.md#why-it-needs-reactive-omni)". |

## The track's ideas, and how Gemel answers them

| idea in the brief | Gemel |
|---|---|
| "Arbitrage on price gaps between pools" | Turned around: with one curve on both chains, the gap cannot open, so there is nothing to arbitrage between Gemel's two pools. |
| "Liquidity that moves to wherever it's needed" | After every batch the clearing contract checks custody per chain and moves gETH by teleport and USDC over CCTP v2 to the chain that runs short, with no keeper. Both lanes ran live on the current deployment: [PROOF.md](PROOF.md#inventory-moves). One LP deposit backs both chains. |
| "Vaults that rebalance as conditions shift" | Custody rebalances toward each chain's recent payout demand whenever a chain falls under its watermark: the same live moves, [PROOF.md](PROOF.md#inventory-moves). |
| "Withdrawal queues that settle the moment they can" | LP exits queue on Lasna and are valued and paid in the first reaction where no settlement is open. Live: an LP deposited on Base and withdrew every share on Unichain, [PROOF.md](PROOF.md#lp-deposit-and-exit). |

## Submission requirements

| requirement | where |
|---|---|
| Public open-source repository | https://github.com/RaYYeR220/gemel ([MIT](LICENSE)) |
| Deployed contract addresses | [PROOF.md](PROOF.md#contracts) |
| Transaction hashes showing the full loop, origin event to callback | [PROOF.md](PROOF.md#full-loops) |
| Demo video | https://youtu.be/8F6ViHEl-Cw |
| Runs on Reactive Lasna with Base Sepolia and Unichain Sepolia | [PROOF.md](PROOF.md#contracts) |
