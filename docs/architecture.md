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
  RC -. "6 LP payout" .-> HU
  RC -. "7 teleportOut: burn gETH" .-> HB
  RC -. "7 teleportIn: mint gETH" .-> HU
  HB -. "8 burn USDC" .-> CCTP
  CCTP -. "8 forwarded mint" .-> HU
  CCTP -. "8 MintAndWithdraw" .-> RC
```

Solid arrows ran live on the current deployment; the transactions are below. Dotted arrows are built and covered by the test suite; the note on each says where they last ran live. The flows drawn from Base to Unichain run the same way in the other direction.

## The paths and their transactions

1. **Swap → order.** A trader swaps exact-input into the Gemel pool through Uniswap's Universal Router. The hook builds on OpenZeppelin's `BaseAsyncSwap`. It takes the input as ERC-6909 claims in the PoolManager, skips the AMM, records the order and emits `OrderPlaced`. Base order #37 [0xbc9c7f9f…](https://sepolia.basescan.org/tx/0xbc9c7f9fa7e31bdcb3c3ad12c7bfedf325592eb8681bde720597acd395d67dc1), Unichain order #24 [0x32b5eeb4…](https://sepolia.uniscan.xyz/tx/0x32b5eeb424700a13fe331609e8fe6b46af39d7c1c4b8fde290ef0f4965594df4).
2. **`OrderPlaced` → reaction.** `GemelClearing` subscribes to both hooks. Its `react()` queues each order and emits `OrderSeen`. For #37: [0xfc4ff2c4…](https://lasna.reactscan.net/tx/0xfc4ff2c48ce6492abeeb6206fa06d51af420a4c213d6984896ac931099bdb385). For #24: [0x62171149…](https://lasna.reactscan.net/tx/0x621711492d73a87f9adfac3e93b94a448ff9fac444271a60c7d66172b5e5dc12).
3. **`BatchCleared`.** On the next Reactive block, `ClearingEngine` clears every waiting order from both chains at one uniform price against one x·y=k curve. It honours each order's `minOut`, checks custody per chain and emits `BatchCleared`. #37's batch: [0xcc5674e8…](https://lasna.reactscan.net/tx/0xcc5674e82869f9e3a2ecbfcedd707279ac93cf7e0fdc42b76b1ecca8eb1cbfee). #24's batch: [0x9921d93c…](https://lasna.reactscan.net/tx/0x9921d93c61d5e276e080565e9b43b916b52d6a92bf7053dc9cd0fdcc493e6be9). One batch that paid orders on both chains at one price: [0x99ad95b9…](https://lasna.reactscan.net/tx/0x99ad95b914dd2095e425ec3eec9dff9afc122851ffd5acde960b81138875c5e7).
4. **Settle callback.** Reactive delivers `settle` to each chain that has fills or refunds, through that chain's callback proxy. The hook pays from custody and records the batch price. #37 on Base: [0x1f179341…](https://sepolia.basescan.org/tx/0x1f1793411521de2908e741973541e6e3227f8bd7dba1dce0b99fa12766073bb8). #24 on Unichain: [0xe518d09f…](https://sepolia.uniscan.xyz/tx/0xe518d09f4298cdba3a33afc9732f093352013982a4b14b6d3eee87a4a4da267e). The cross-chain batch above paid Base order #95 in [0xca95d01a…](https://sepolia.basescan.org/tx/0xca95d01a505aa21b52a003b5c9f8fc1f671a59a175d3608f79aea51d5d07e734) and Unichain order #86 in [0x1f31c6b6…](https://sepolia.uniscan.xyz/tx/0x1f31c6b6444e89f6343bb3ef163054291536787a46b6d1fa8647b1669f91cd43).
5. **LP deposit.** An LP deposits gETH and USDC into either hook. The clearing contract mints shares once the deposit matures. Base deposit [0xb767c1eb…](https://sepolia.basescan.org/tx/0xb767c1eb34cd045570d7a9b93408034ecc1dba5df94e1dbd81e74c069ba660dc) → shares minted on Lasna [0x68eb88b2…](https://lasna.reactscan.net/tx/0x68eb88b2b9cf51da7f14e2c0d7bc317eb5f29b8fc59ee6470e01b126610c44a1). Unichain deposit [0x4278d572…](https://sepolia.uniscan.xyz/tx/0x4278d5720d7cc04a0290802982636da34fbe2458469db08bf560c3b4fbf01bd8) → [0x486b9b6f…](https://lasna.reactscan.net/tx/0x486b9b6fbbb2cdd35a657414e5c803481ac2abbc80024ffae7543a8fdd9428d5).
6. **LP exit** *(dotted)*. Built and tested; exercised on the previous deployment (commit `da17bb1`). A withdraw request on either chain is valued on Lasna and paid on that chain, with any remainder paid on the other one. Request on Unichain [0x8d879dad…](https://sepolia.uniscan.xyz/tx/0x8d879dad56e86a03e9bd9480b98f04faf3c7f7dfce6b543117cc86e5600ea74f) → valued on Lasna [0x919f91d6…](https://lasna.reactscan.net/tx/0x919f91d6a4add1327d1b8698e4cd31833cc9f4d514ac9800a0d715c91db0eaff) → paid on Unichain [0xa382fadc…](https://sepolia.uniscan.xyz/tx/0xa382fadcfc1c65f0b3d9205e7e00757b9f0e69f39e39cad23f1a25cbca33ea5e) and on Base [0xbe25a169…](https://sepolia.basescan.org/tx/0xbe25a1699c0def57f871f6c53a9cbc7d73d05d552b1ba8ada173a13199976dd1).
7. **gETH teleport** *(dotted)*. Built and tested; exercised on an earlier deployment (commit `84f8cb3`). After a batch, the clearing contract finds a chain under its watermark and asks the richer hook to burn gETH. Once it sees `TeleportedOut`, it asks the other hook to mint the same amount. Planned on Lasna [0xd4f3c128…](https://lasna.reactscan.net/tx/0xd4f3c128870e61d22ade9f0a147aa076f78d5df5cd7484d8c47fc41bbf814f18), `teleportOut` on Base [0xed7d7916…](https://sepolia.basescan.org/tx/0xed7d7916c8cb37fc2e0b9da705fdef1e15f6782a831fb562ea0e822c98279007), `teleportIn` on Unichain [0x28773d66…](https://sepolia.uniscan.xyz/tx/0x28773d66d8ea295d03f03e86cebad02c8a7f20127b5703d4fa6c5a3b8fe7d74d).
8. **USDC over CCTP v2** *(dotted)*. Built and tested; exercised on an earlier deployment (commit `84f8cb3`). The source hook burns custody USDC with `depositForBurnWithHook` (Fast finality, Circle's forwarding hook data), with the other hook as mint recipient. Circle's Forwarding Service mints on the destination. The clearing contract sees TokenMessengerV2's `MintAndWithdraw` into that hook and calls `absorbUsdc`. No relayer of ours runs. Planned on Lasna [0xf5a833cb…](https://lasna.reactscan.net/tx/0xf5a833cb071d882b5d6da9554a8cc5dd43da5aecf1046c6788839eadedf26d80), burn on Base [0xffa8a445…](https://sepolia.basescan.org/tx/0xffa8a445d31a1e0deab31bcb60e7dccfd79bcb34bc452ac0b67ad35610b2be0e), forwarded mint on Unichain [0x84811e54…](https://sepolia.uniscan.xyz/tx/0x84811e5437c8e5b157469321aa20cb5876e88560dedb461df85f30be14738137), Lasna reaction [0xf8ebb843…](https://lasna.reactscan.net/tx/0xf8ebb843b0509a335796e0615017397162c8211b96c99a7528627277a5216e34), `absorbUsdc` on Unichain [0x4a47307d…](https://sepolia.uniscan.xyz/tx/0x4a47307d7a355420bee22f81d72031f50fa93d421b206fc57c0c977bd87a97ee).

Not drawn, built and tested locally: `reclaim` (a trader takes the input back once `max(placedAt + RECLAIM_DELAY, deadline) + RECLAIM_GRACE` has passed, `RECLAIM_DELAY = 300` and `RECLAIM_GRACE = 120` seconds in `GemelHook.sol`), and the reversal of a fill a hook refuses (`FillSkipped`, undone at the batch price). See `contracts/test/e2e/Loop.t.sol` (`test_lostSettlement_reclaimAndReverse`) and `contracts/test/GemelClearing.clear.t.sol` (`test_fillSkipped_reversesAtBatchPrice`). The live negative controls are in [PROOF.md](../PROOF.md#negative-controls).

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

## Real vs stub

| part | live deployment | local tests |
|---|---|---|
| Uniswap v4 PoolManager | the official testnet PoolManager on each chain | v4 core's own `PoolManager`, deployed in each test |
| Swap route | Uniswap's Universal Router (`V4_SWAP`: `SWAP_EXACT_IN_SINGLE`, `SETTLE_ALL`) on both chains, recorded in `results/raw/swap-route.json` | v4 core's `PoolSwapTest` router |
| Reactive Network | Lasna: system contract, Cron, callback proxies on Base Sepolia and Unichain Sepolia | `MockSystem`, `MockCallbackProxy` (`contracts/test/utils`) |
| USDC | Circle's testnet USDC on both chains | `MockUSDC` |
| CCTP v2 | Circle's TokenMessengerV2 and Forwarding Service | `MockTokenMessenger` |
| gETH | `GemelToken`, our test token | the same contract |
| Control pools | two plain v4 pools without a hook, for the live comparison; `pnpm verify:onchain` reports whether they are deployed | `contracts/test/replay/ControlMarket.sol` in the replay |

See [MOCKS.md](../MOCKS.md) for what is real and what is a test stand-in across the project.
