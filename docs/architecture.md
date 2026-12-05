# Architecture

Gemel is one pool on two chains. The pool's entry points are two Uniswap v4 hooks, one on Base Sepolia and one on Unichain Sepolia. Its book, its curve and its LP shares live in one reactive contract on Reactive Lasna. Every hop between them is an event that Reactive picks up or a callback that Reactive delivers. No server, keeper or relayer of ours sits in the loop.

```mermaid
flowchart LR
  subgraph BASE["Base Sepolia"]
    TB(["trader / LP"])
    HB["GemelHook<br/>v4 async hook<br/>custody: ERC-6909 claims"]
  end
  subgraph LASNA["Reactive Lasna (Reactive Omni)"]
    RC["GemelClearing + ClearingEngine<br/>one x·y=k curve · LP shares<br/>order book · custody mirror"]
  end
  subgraph UNI["Unichain Sepolia"]
    HU["GemelHook<br/>same contract"]
    TU(["trader / LP"])
  end
  CCTP[["Circle CCTP v2<br/>Forwarding Service"]]

  TB -- "1 swap" --> HB
  TU -- "1 swap" --> HU
  HB -- "2 OrderPlaced" --> RC
  HU -- "2 OrderPlaced" --> RC
  RC -- "3 BatchCleared: one price" --> RC
  RC -- "4 settle" --> HB
  RC -- "4 settle" --> HU
  TB -- "5 deposit" --> HB
  HB -- "5 LiquidityDeposited" --> RC
  RC -- "6 LP payout" --> HU
  RC -- "7 teleportOut: burn gETH" --> HB
  RC -- "7 teleportIn: mint gETH" --> HU
  HB -- "8 burn USDC" --> CCTP
  CCTP -- "8 forwarded mint" --> HU
  CCTP -- "8 MintAndWithdraw" --> RC
```

Every arrow ran live on the current deployment. The transactions are below; the LP round trip (steps 5 and 6) and the inventory moves (steps 7 and 8) are footnoted under the list. The one arrow without its own transaction link is the clearing contract's reaction to Circle's mint (step 8), which `results/moves.json` records as the USDC the hook absorbed. The flows drawn from Base to Unichain run the same way in the other direction.

## The paths and their transactions

1. **Swap → order.** A trader swaps exact-input into the Gemel pool through Uniswap's Universal Router. The hook builds on OpenZeppelin's `BaseAsyncSwap`. It takes the input as ERC-6909 claims in the PoolManager, skips the AMM, records the order and emits `OrderPlaced`. Base order #37 [0xbc9c7f9f…](https://sepolia.basescan.org/tx/0xbc9c7f9fa7e31bdcb3c3ad12c7bfedf325592eb8681bde720597acd395d67dc1), Unichain order #24 [0x32b5eeb4…](https://sepolia.uniscan.xyz/tx/0x32b5eeb424700a13fe331609e8fe6b46af39d7c1c4b8fde290ef0f4965594df4).
2. **`OrderPlaced` → reaction.** `GemelClearing` subscribes to both hooks. Its `react()` queues each order and emits `OrderSeen`. For #37: [0xfc4ff2c4…](https://lasna.reactscan.net/tx/0xfc4ff2c48ce6492abeeb6206fa06d51af420a4c213d6984896ac931099bdb385). For #24: [0x62171149…](https://lasna.reactscan.net/tx/0x621711492d73a87f9adfac3e93b94a448ff9fac444271a60c7d66172b5e5dc12).
3. **`BatchCleared`.** On the next Reactive block, `ClearingEngine` clears the waiting orders from both chains (at most `MAX_OPEN_PER_CLEAR = 10` queued ones per clearing) at one uniform price against one x·y=k curve. It honours each order's `minOut`, checks custody per chain and emits `BatchCleared`. #37's batch: [0xcc5674e8…](https://lasna.reactscan.net/tx/0xcc5674e82869f9e3a2ecbfcedd707279ac93cf7e0fdc42b76b1ecca8eb1cbfee). #24's batch: [0x9921d93c…](https://lasna.reactscan.net/tx/0x9921d93c61d5e276e080565e9b43b916b52d6a92bf7053dc9cd0fdcc493e6be9). One batch that paid orders on both chains at one price: [0x99ad95b9…](https://lasna.reactscan.net/tx/0x99ad95b914dd2095e425ec3eec9dff9afc122851ffd5acde960b81138875c5e7).
4. **Settle callback.** Reactive delivers `settle` to each chain that has fills or refunds, through that chain's callback proxy. The hook pays from custody and records the batch price. #37 on Base: [0x1f179341…](https://sepolia.basescan.org/tx/0x1f1793411521de2908e741973541e6e3227f8bd7dba1dce0b99fa12766073bb8). #24 on Unichain: [0xe518d09f…](https://sepolia.uniscan.xyz/tx/0xe518d09f4298cdba3a33afc9732f093352013982a4b14b6d3eee87a4a4da267e). The cross-chain batch above paid Base order #95 in [0xca95d01a…](https://sepolia.basescan.org/tx/0xca95d01a505aa21b52a003b5c9f8fc1f671a59a175d3608f79aea51d5d07e734) and Unichain order #86 in [0x1f31c6b6…](https://sepolia.uniscan.xyz/tx/0x1f31c6b6444e89f6343bb3ef163054291536787a46b6d1fa8647b1669f91cd43).
5. **LP deposit.** An LP deposits gETH and USDC into either hook. The clearing contract mints shares once the deposit matures. Base deposit [0xb767c1eb…](https://sepolia.basescan.org/tx/0xb767c1eb34cd045570d7a9b93408034ecc1dba5df94e1dbd81e74c069ba660dc) → shares minted on Lasna [0x68eb88b2…](https://lasna.reactscan.net/tx/0x68eb88b2b9cf51da7f14e2c0d7bc317eb5f29b8fc59ee6470e01b126610c44a1). Unichain deposit [0x4278d572…](https://sepolia.uniscan.xyz/tx/0x4278d5720d7cc04a0290802982636da34fbe2458469db08bf560c3b4fbf01bd8) → [0x486b9b6f…](https://lasna.reactscan.net/tx/0x486b9b6fbbb2cdd35a657414e5c803481ac2abbc80024ffae7543a8fdd9428d5).
6. **LP exit.** A withdraw request on either chain is valued on Lasna once no settlement is open, and paid by a `payLp` callback on that chain. If that chain holds too little, the rest is paid on the other chain to the same address (`test_withdraw_otherChain_paidWhereTheInventoryIs` in `contracts/test/GemelClearing.ops.t.sol`). Live on the current deployment: an LP deposited on Base and withdrew every share on Unichain (footnote below).
7. **gETH teleport.** After a batch, the clearing contract finds a chain under its watermark and asks the richer hook to burn gETH. Once it sees `TeleportedOut`, it asks the other hook to mint the same amount. Live on the current deployment.
8. **USDC over CCTP v2.** The source hook burns custody USDC with `depositForBurnWithHook` (Fast finality, Circle's forwarding hook data), with the other hook as mint recipient. Circle's Forwarding Service mints on the destination. The clearing contract sees TokenMessengerV2's `MintAndWithdraw` into that hook and calls `absorbUsdc`. No relayer of ours runs. Live on the current deployment.

Footnote to steps 5 and 6, the LP round trip on the current deployment, from `results/lp.json`:

<!-- gemel:arch-lp-footnote -->
LP round trip, deposit on Base and withdrawal on Unichain: deposit [0x224b6a1a…](https://sepolia.basescan.org/tx/0x224b6a1aa80adaa4558acd78db9699b5aab05dc47c47cce482aec2822b62053e), shares minted on Lasna [0xf07d4fe0…](https://lasna.reactscan.net/tx/0xf07d4fe0f5deabbb95570fc3f90092a52187da1d947163df7c88333495c843ef), withdraw request [0x19a345af…](https://sepolia.uniscan.xyz/tx/0x19a345af02eb8f5bad389bc9e47926e9b04bd39526c25f4a9be4751e1c3a3164), valued on Lasna [0x8828c6bd…](https://lasna.reactscan.net/tx/0x8828c6bd1ffb8d2f3fd11c2bee3f13822f5016f3efa534fc9009dd1307a67984), paid on Unichain [0x728dc37f…](https://sepolia.uniscan.xyz/tx/0x728dc37f967eb68f10a80b17cb4aa672b00cd6856c66a58bdd2be3a1fd36b371); 3.00 s from request to payout.
<!-- /gemel:arch-lp-footnote -->

Footnotes to steps 7 and 8, the moves the clearing contract made on the current deployment, from `results/moves.json`:

<!-- gemel:arch-moves-footnotes -->
1. gETH teleport, Base → Unichain, 0.004988 gETH: planned on Lasna [0xb4f72c44…](https://lasna.reactscan.net/tx/0xb4f72c44b45ff724f80381934fdb5690b68bebb256ce25279d4c18cc35e71be8), `teleportOut` on Base [0x9a3bff53…](https://sepolia.basescan.org/tx/0x9a3bff53bfeb54b4699eae43091f5237d6ffc0d049bacd39166ca7e699f36d2d), `teleportIn` on Unichain [0xef2c5822…](https://sepolia.uniscan.xyz/tx/0xef2c58220151f5efe6155d1b5ffdc36f659b83b7198ac1151c003a1c4e13642a); 6.60 s from burn to landing.
2. USDC over CCTP v2, Unichain → Base, 8.579986 USDC: planned on Lasna [0x35211739…](https://lasna.reactscan.net/tx/0x35211739af4aa7ee8d6cf9fb53c02cf1d88de0d4bf40153c43f9567b2bdcfb3d), CCTP burn on Unichain [0x722fdfef…](https://sepolia.uniscan.xyz/tx/0x722fdfef70781758f82339b211d78d61739e5707288cb615a2ce7329e6b4aa81), forwarded mint on Base [0x9f9de8c3…](https://sepolia.basescan.org/tx/0x9f9de8c347b39dd4c44a2d5c5078a087ff086a48125a4aa3a5b3483b86056451); 8.00 s from burn to landing.
<!-- /gemel:arch-moves-footnotes -->

Not drawn, built and tested locally: `reclaim` (a trader takes the input back once `max(placedAt + RECLAIM_DELAY, deadline) + RECLAIM_GRACE` has passed, `RECLAIM_DELAY = 300` and `RECLAIM_GRACE = 120` seconds in `GemelHook.sol`; live, a reclaim before that time is refused), and the reversal of a fill a hook refuses (`FillSkipped`, undone at the batch price). See `contracts/test/e2e/Loop.t.sol` (`test_lostSettlement_reclaimAndReverse`) and `contracts/test/GemelClearing.clear.t.sol` (`test_fillSkipped_reversesAtBatchPrice`). The live negative controls are in [PROOF.md](../PROOF.md#negative-controls).

## Contracts

| contract | chain | what it does |
|---|---|---|
| `GemelHook` (`contracts/src/hook`) | Base Sepolia, Unichain Sepolia | Async v4 hook: exact-input swaps become orders; custody in ERC-6909 claims; pays fills, refunds, LP payouts; burns and mints gETH and burns USDC into CCTP when the clearing contract calls back. Accepts callbacks only from its chain's Reactive callback proxy on behalf of `GemelClearing`. |
| `GemelClearing` (`contracts/src/clearing`) | Reactive Lasna | The book of record for both chains: ingests every hook event, keeps the curve's reserves, LP shares and a custody mirror per chain, resends unacknowledged callbacks and reconciles refused items. |
| `ClearingEngine` | Reactive Lasna | The clearing and refund steps, run by `delegatecall` on `GemelClearing`'s storage. |
| `Operations`, `LpOps`, `Outbox`, `Book`, `Ledger` | Reactive Lasna | Libraries: inventory moves, LP deposits and exits, callback outbox, order book, reserves. |
| `BatchMath` (`contracts/src/libraries`) | Reactive Lasna | Uniform-price clearing against x·y=k with limit orders. The SDK carries a TypeScript port, checked against vectors the Solidity writes. |
| `GemelToken` (`contracts/src/token`) | Base Sepolia, Unichain Sepolia | gETH, the test base asset. Only the hook mints and burns it, plus a capped owner mint for seeding. |

Bounds that keep every reaction inside Reactive's gas cap: a clearing takes at most `MAX_OPEN_PER_CLEAR = 10` queued orders (`ClearingState.sol`) plus at most `MAX_RESTING = 4` resting limit orders (`Book.sol`). The curve's fee is `FEE_PIPS = 3000` (0.30%) on the part of a batch that trades against the curve. A market order waits at most `MARKET_MAX_WAIT = 30` seconds for a fill before it is refunded. A callback without an acknowledgement after `ACK_TIMEOUT_BLOCKS = 10` Lasna blocks is sent again, at most `MAX_RESENDS = 3` times (`Outbox.sol`).

<!-- gemel:gas -->
The worst clearing measured in tests uses 747,432 gas and the worst live batch so far (14 orders) used 621,409 of Reactive's 900,000-gas cap ([reaction](https://lasna.reactscan.net/tx/0x8de33e629ed8f323fc896cab1dd3911a5d0510a169310989b51d0dfcd7fbc6b6)).

- Clearing with debts and stale queue entries (tests): 747,432 gas
- Heaviest LP or inventory job (tests): 314,945 gas
- Heaviest reaction of a busy loop (tests): 482,295 gas
- Resend of four settlements (tests): 375,128 gas
- Base settle callback, 12 items (live, batch 18): 531,339 gas ([tx](https://sepolia.basescan.org/tx/0x1c95db6476225ed036d1362362209ef3969cc77c405836cc632a9c361748b39a))
- Unichain settle callback, 2 items (live, batch 18): 201,091 gas ([tx](https://sepolia.uniscan.xyz/tx/0xe55d77a8186de416979861452c5a03eff63d3c95dd7b06121a35844e56ecbbb8))
<!-- /gemel:gas -->

## Real vs stub

| part | live deployment | local tests |
|---|---|---|
| Uniswap v4 PoolManager | the official testnet PoolManager on each chain | v4 core's own `PoolManager`, deployed in each test |
| Swap route | Uniswap's Universal Router (`V4_SWAP`: `SWAP_EXACT_IN_SINGLE`, `SETTLE_ALL`) on both chains, recorded in `results/raw/swap-route.json` | v4 core's `PoolSwapTest` router |
| Reactive Network | Lasna: system contract, Cron, callback proxies on Base Sepolia and Unichain Sepolia | `MockSystem`, `MockCallbackProxy` (`contracts/test/utils`) |
| USDC | Circle's testnet USDC on both chains | `MockUSDC` |
| CCTP v2 | Circle's TokenMessengerV2 and Forwarding Service | `MockTokenMessenger` |
| gETH | `GemelToken`, our test token | the same contract |
| Control pools | two plain v4 pools without a hook, deployed on both chains (`contracts/deployments/control/`); one recorded side-by-side slice traded on them, see [PROOF.md](../PROOF.md#plain-pools-side-by-side) | `contracts/test/replay/ControlMarket.sol` in the replay, the typical-flow comparison the docs use |

See [MOCKS.md](../MOCKS.md) for what is real and what is a test stand-in across the project.
