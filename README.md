# Gemel

<!-- gemel:tagline -->
One Uniswap v4 pool on Base and Unichain, cleared by one reactive contract. A swap on either chain is batched with the other chain's orders in the next Reactive block, priced once, and paid on its own chain by callback: median 2.4 s on Base, 3 s on Unichain, over 219 testnet orders. No keeper, relayer or server of ours.
<!-- /gemel:tagline -->

<!-- gemel:why-omni -->
**Why Reactive Omni:** the batch *is* the Reactive block. On ~1 s blocks an order clears one Lasna block after Reactive sees it. On the ~7 s blocks Reactive ran before Omni ([buildathon page](https://dorahacks.io/hackathon/reactive-omni-buildathon/detail)), every fill would wait ≥ 6 s longer, and, simulated on real 1-second ETH prices, LPs lose 1.79× as much to arbitrage.
<!-- /gemel:why-omni -->

<!-- gemel:real-gap-max -->
At 21:45:12 UTC on 2 December 2026, ETH traded at $1,656.34 on Unichain while Base paid $1,654.60: a 10.50 bps gap between two pools of the same pair, the widest second in 3 hours of real mainnet swaps ([the swap behind it](https://basescan.org/tx/0xa03430909270a526cd55c9e16821dbb73d43ea08190d1c8379bfc9b0a4ff50fe)).
<!-- /gemel:real-gap-max -->

<!-- gemel:real-gap -->
Today's real Base and Unichain WETH/USDC pools averaged 0.83 bps apart over 3 hours (2026-12-02 19:00 UTC to 2026-12-02 22:00 UTC).
<!-- /gemel:real-gap -->

A gap wider than the pools' fees is a free trade for an arbitrageur, paid for by the LPs of the pool it is taken from. Gemel keeps one curve for both chains, so there is no second pool for such a gap to open against.

## What you get

**Traders**
- **One price for both chains.** One curve on Reactive prices both chains. A batch clears waiting orders from both at one uniform price, and each chain it pays records that price.
- **Both chains' depth behind every trade.** One x·y=k curve backs the pool on both chains.
- **No race inside a batch.** Being first in a batch buys nothing, so priority fees win nothing. Someone who joins your batch and sells in the next can still take part of your price impact. Your `minOut` caps it.

**LPs**
- **Deposit once, on either chain, and back trading on both.** Shares are kept once, on Reactive. Withdraw on either chain.
- **No cross-chain gap to arbitrage.** One curve leaves no second pool to rebalance against. At real depth the replay measured this near zero. Arbitrage against outside markets remains, and fast batches keep it small.

**Inventory that moves itself.** When a chain runs short, the clearing contract moves inventory there: gETH by burn-and-mint teleport, and Circle's testnet USDC over CCTP v2, with Circle's Forwarding Service minting on the other side. No keeper or relayer of ours is involved.

## The numbers

### Full-loop latency, live on both chains

<!-- gemel:latency-headline -->
- Base, batch of Base orders only: p50 2.40 s, p95 2.80 s (n 62, 200 ms resolution)
- Base, batch netted with Unichain: p50 2.60 s, p95 7.20 s (a single batch of 5 orders; 2.80 s without it) (n 47, 200 ms resolution)
- Unichain, batch of Unichain orders only: p50 3.00 s, p95 4.00 s (n 63, 1000 ms resolution)
- Unichain, batch netted with Base: p50 4.00 s, p95 5.00 s (a single batch of 5 orders; 4.00 s without it) (n 47, 1000 ms resolution)

1 Lasna block from seen to cleared.
<!-- /gemel:latency-headline -->

Each figure runs from the order's block to its settle block, on the order's own chain. What a trader's own client saw:

<!-- gemel:latency-client -->
Client wall clock, from handing the signed swap to the RPC to seeing the fill (polling every 500 ms over public endpoints): Base p50 3.01 s, p95 7.69 s (n 109); Unichain p50 6.48 s, p95 14.18 s (n 103).
<!-- /gemel:latency-client -->

Method, tails and every sample: [docs/latency.md](docs/latency.md).

### Cost to traders and LPs, replayed on real swaps

<!-- gemel:replay-table -->
Same 0.30% fee, replayed on the contracts against each venue's own start-of-second price: Gemel cost traders 29.63 bps vs 30.31 bps for two pools split 85/15 like the real ones, 0.68 bps cheaper (first-swap depth; 0.81 at median depth), from netting 2.1% of volume inside batches.

On fees alone, today's 0.05% Base and Unichain pools are ~24.36 bps cheaper than Gemel at 0.30%. Gemel at 0.05% (modeled, not replayed) is 5.12 vs 5.27 bps.

Gemel LPs earned slightly less than the control's: 0.116 vs 0.119 bps vs hold over the 3 hours.
<!-- /gemel:replay-table -->

### Same trades on two plain pools, recorded live

<!-- gemel:control-slice -->
In a live side-by-side on Base and Unichain Sepolia, 5 pairs of equal-size opposite cross-chain orders (one trader, 0.3 USDC each way) netted inside Gemel at the mid with no price impact and no fee, while the same trades on two plain Uniswap v4 pools holding the same total depth (about 10 USDC each, so each trade moved its pool about 3%) cost about 312 bps and opened a gap of about 1,190 bps until an arbitrageur closed it. This is Gemel's best case, since it needs opposite flow arriving together (4 of 9 attempted pairs did not clear together and are excluded); on replayed real flow only about 2% of volume nets, and Gemel's edge over equally split pools at the same fee is under 1 bps.

- The run aimed for 8 kept pairs and kept 5: it stopped when its lREACT budget ran out. 5 pairs show the effect; they are not a distribution.
- Plain-pool LPs lost about 0.0166 USDC per pair to the arbitrage step (7.9 bps of the two pools' combined quote-side reserves). That counts the arbitrage step only, before the fees the pools earned on the trader's swaps, and Gemel's own equivalent is zero only because these pairs netted. It is not a comparison of LP returns.
- The pairs are not independent: the pools were never reset between them, and the plain pools' cost drifted from 311.72 to 312.27 bps from the first kept pair to the last. 2 pilot pairs ran on the same pools before the recorded run and are left out.
- One discarded pair (pair 8) was dropped at run time before both orders had been seen filled; a later trace shows both filled in one batch at 0 bps. It stays out as recorded, the conservative choice.

The two plain pools, no hook, 0.30% fee, each holding half of Gemel's reserves at deploy time:

| plain pool on | pool id | PoolManager |
|---|---|---|
| Base | `0x7c7b49e4cd4f372fa2ede1545f99698fe4791936df42d76c37fb9df6edd9dc83` <!-- pool id --> | [`0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408`](https://sepolia.basescan.org/address/0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408) |
| Unichain | `0xf43bd42bce10c8c2acb466a2b0c26e0df376049d4cffdcb26f5c5ea7c6beb6ce` <!-- pool id --> | [`0x00B036B58a818B1BC34d502D3fE730Db729e62AC`](https://sepolia.uniscan.xyz/address/0x00B036B58a818B1BC34d502D3fE730Db729e62AC) |

One recorded pair (pair 2): Gemel orders on Base [0xdc542702…](https://sepolia.basescan.org/tx/0xdc54270295ac08f06d4b0fc502a7d4d1b38f044b9fdbbfc20e184820d6990ed8) → [0xf094405a…](https://sepolia.basescan.org/tx/0xf094405acd8f2b296523aa4d360c8dd2665f829d4287475c0acdc9a9d2ff0e05) and on Unichain [0x95d84636…](https://sepolia.uniscan.xyz/tx/0x95d84636511b4a4d5b6c79d3b652ea83ae49c0cf67bd493a84ef693854003684) → [0x5e6bb014…](https://sepolia.uniscan.xyz/tx/0x5e6bb014876f896c16cfc0bce6a6a955c5eaa06404aa3f7c4d515cd37c55b63f); the same trades on the plain pools [0x5244d771…](https://sepolia.basescan.org/tx/0x5244d7719d0777640d418d28a994c57251f1a3361950ca642c3594cff0de271f) and [0x19825fb0…](https://sepolia.uniscan.xyz/tx/0x19825fb0402db94afe78904255b5ab1de83b476f3fe7d60c00eebd1ac27438c9); the arbitrage [0x09bc0ea1…](https://sepolia.uniscan.xyz/tx/0x09bc0ea188ec2d7355cd8b98a6b5cb4dd31512b61b0d49c8c062f9f81b19675c), [0x3d687a5e…](https://sepolia.basescan.org/tx/0x3d687a5ee46522131c6d27f25d02859ce634bc5498a290aab7e81c53736d34b0). Every kept pair is listed in [PROOF.md](PROOF.md#plain-pools-side-by-side).
<!-- /gemel:control-slice -->

Method, caveats and every transaction: [PROOF.md](PROOF.md#plain-pools-side-by-side). It was recorded once; the app does not send it again.

The replay runs the contracts at the deployed commit in Foundry over a tape of real Base and Unichain mainnet WETH/USDC swaps, scaled down. The control is two plain pools with the same total depth. What is real and what is scaled is in [MOCKS.md](MOCKS.md), and the evidence tier of each claim is in [CLAIMS.md](CLAIMS.md).

## How it works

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

1. A trader swaps into the Gemel pool on Base Sepolia or Unichain Sepolia. The hook is an async v4 hook: it takes the input as ERC-6909 claims, runs no AMM math and emits `OrderPlaced`.
2. `GemelClearing` on Reactive Lasna reacts to every `OrderPlaced` from both hooks and queues the order.
3. On the next Lasna block it clears the waiting orders from both chains at one price against one x·y=k curve. The curve takes a 0.30% fee on the part of the batch that trades against it (`FEE_PIPS = 3000`), and every order's `minOut` holds.
4. It pays each fill on the order's own chain with a settle callback. The hook pays from custody.
5. After each batch it checks custody per chain. If a chain is short, it moves inventory there: gETH by teleport, USDC over CCTP v2.

**One clearing per reaction.** Reactive caps a reaction's gas, so a whole batch has to clear inside one. A clearing takes at most 10 queued orders plus 4 resting ones, and the Gas tests build the heaviest versions of that.

<!-- gemel:gas -->
The worst clearing measured in tests uses 747,432 gas and the worst live batch so far (14 orders) used 621,409 of Reactive's 900,000-gas cap ([reaction](https://lasna.reactscan.net/tx/0x8de33e629ed8f323fc896cab1dd3911a5d0510a169310989b51d0dfcd7fbc6b6)).

- Clearing with debts and stale queue entries (tests): 747,432 gas
- Heaviest LP or inventory job (tests): 314,945 gas
- Heaviest reaction of a busy loop (tests): 482,295 gas
- Resend of four settlements (tests): 375,128 gas
- Base settle callback, 12 items (live, batch 18): 531,339 gas ([tx](https://sepolia.basescan.org/tx/0x1c95db6476225ed036d1362362209ef3969cc77c405836cc632a9c361748b39a))
- Unichain settle callback, 2 items (live, batch 18): 201,091 gas ([tx](https://sepolia.uniscan.xyz/tx/0xe55d77a8186de416979861452c5a03eff63d3c95dd7b06121a35844e56ecbbb8))
<!-- /gemel:gas -->

Every arrow ran live on the current deployment. [docs/architecture.md](docs/architecture.md) links the transactions for each step. The one exception is the clearing contract's reaction to Circle's mint, which `results/moves.json` records as the USDC the hook absorbed rather than as a transaction.

## Try it

### In the browser: https://gemel-lilac.vercel.app/app

Four buttons send real testnet orders from a server-side demo signer. You need no wallet and no faucet, and every transaction, order id and address links to its explorer. A fifth button, the plain-pool control, stays disabled: the demo signer has no path to send on the plain pools. It points to the plain-pool side-by-side recorded live, above.

| button | what it sends | what you see |
|---|---|---|
| **Swap on Base** | one small buy on Base | four linked transactions (the order, its Lasna reaction, its Lasna clearing and its settle) and the batch price Base records |
| **Swap on Unichain** | the same on Unichain | the same loop on Unichain |
| **Burst across both chains** | orders on both chains, timed to reach Reactive together | orders from both chains cleared together at one price that both chains record, with how much crossed inside the batch and how much the curve took |
| **Empty Base's gETH** | a Base buy sized to take Base under its inventory watermark | the fill, then the clearing contract moving gETH from Unichain to Base on its own |
| **Same swap on the plain pools** (disabled) | nothing: the plain-pool comparison is recorded, not live | a note linking the recorded side-by-side above |

### From a terminal, with no keys

```sh
git clone https://github.com/RaYYeR220/gemel gemel && cd gemel
pnpm i
pnpm verify:onchain
```

`verify:onchain` reads the committed deployment through public RPCs only. It checks that:
- every contract has code;
- each hook takes callbacks only from this clearing contract;
- the latest batch's price re-derives from its orders and the reserves before it;
- every fill equals the pricing formula at that price;
- each hook's recorded price matches the clearing contract's for that batch;
- nothing is owed to Reactive or to a callback proxy.

A check it cannot run is reported as skipped, never passed.

### The CLI

```sh
pnpm gemel status                    # the pool, the clearing contract and each chain's last batch and custody
pnpm gemel quote buy 1               # what 1 USDC buys at the current reserves
pnpm gemel trace --chain base 37     # one order's full loop, with links
pnpm gemel watch                     # batches as they clear
pnpm gemel swap buy 0.2 --chain base # signs with GEMEL_TRADER_KEY
```

Reads need no key. Writes (`swap`, `lp`, `reclaim`) sign with `GEMEL_TRADER_KEY`. That account needs testnet ETH for gas and Circle testnet USDC from [faucet.circle.com](https://faucet.circle.com).

## Proof

<!-- gemel:proof-addresses -->
| network | contract | address |
|---|---|---|
| Lasna | GemelClearing | [`0xe0009D871A554a3B170250BD05209E4dA2aB1089`](https://lasna.reactscan.net/address/0xe0009D871A554a3B170250BD05209E4dA2aB1089) |
| Lasna | Engine | [`0xdddC63D0dAe349F99d95d123085b279142d32a9A`](https://lasna.reactscan.net/address/0xdddC63D0dAe349F99d95d123085b279142d32a9A) |
| Lasna | Operations | [`0x9606f89E3D2147Ea26114856A629105bd38D233f`](https://lasna.reactscan.net/address/0x9606f89E3D2147Ea26114856A629105bd38D233f) |
| Lasna | LpOps | [`0x25234FAc9f0057c21E963eab77E05e33aa589E81`](https://lasna.reactscan.net/address/0x25234FAc9f0057c21E963eab77E05e33aa589E81) |
| Base | GemelHook | [`0xf99E6D4348E0029550Ad48De4A625A33cAf06888`](https://sepolia.basescan.org/address/0xf99E6D4348E0029550Ad48De4A625A33cAf06888) |
| Base | gETH | [`0xD31d8a6775359359B06d1E17cA3a603F671Ae11F`](https://sepolia.basescan.org/address/0xD31d8a6775359359B06d1E17cA3a603F671Ae11F) |
| Unichain | GemelHook | [`0xB2679f9C9E63043024e69B3CE914ba0CDf772888`](https://sepolia.uniscan.xyz/address/0xB2679f9C9E63043024e69B3CE914ba0CDf772888) |
| Unichain | gETH | [`0xcD4f979D02f22B1e207d0da8C25D377E85Bbb47b`](https://sepolia.uniscan.xyz/address/0xcD4f979D02f22B1e207d0da8C25D377E85Bbb47b) |
<!-- /gemel:proof-addresses -->

Inventory that moved between the chains on its own, burn to landing:

<!-- gemel:proof-moves -->
| move | direction | amount | burn tx | Lasna plan tx | landing tx | burn to landing | trigger to landing (upper bound) | CCTP fee |
|---|---|---|---|---|---|---|---|---|
| gETH teleport | Base → Unichain | 0.004988 gETH | [0x9a3bff53…](https://sepolia.basescan.org/tx/0x9a3bff53bfeb54b4699eae43091f5237d6ffc0d049bacd39166ca7e699f36d2d) | [0xb4f72c44…](https://lasna.reactscan.net/tx/0xb4f72c44b45ff724f80381934fdb5690b68bebb256ce25279d4c18cc35e71be8) | [0xef2c5822…](https://sepolia.uniscan.xyz/tx/0xef2c58220151f5efe6155d1b5ffdc36f659b83b7198ac1151c003a1c4e13642a) | 6.60 s | 7.00 s | – |
| USDC over CCTP v2 | Unichain → Base | 8.579986 USDC | [0x722fdfef…](https://sepolia.uniscan.xyz/tx/0x722fdfef70781758f82339b211d78d61739e5707288cb615a2ce7329e6b4aa81) | [0x35211739…](https://lasna.reactscan.net/tx/0x35211739af4aa7ee8d6cf9fb53c02cf1d88de0d4bf40153c43f9567b2bdcfb3d) | [0x9f9de8c3…](https://sepolia.basescan.org/tx/0x9f9de8c347b39dd4c44a2d5c5078a087ff086a48125a4aa3a5b3483b86056451) | 8.00 s | 10.80 s | 0.071715 USDC |

Trigger to landing counts from the last batch that paid the receiving chain before the move was planned, so it is an upper bound. Burn to landing is observed directly across two block clocks (Base 200 ms, Unichain 1 s).
<!-- /gemel:proof-moves -->

An LP round trip across the chains: deposit on one, every share withdrawn on the other:

<!-- gemel:proof-lp -->
| step | chain | transaction | detail |
|---|---|---|---|
| deposit | Base | [0x224b6a1a…](https://sepolia.basescan.org/tx/0x224b6a1aa80adaa4558acd78db9699b5aab05dc47c47cce482aec2822b62053e) | 1.7 USDC and 0.001025 gETH |
| shares minted | Lasna | [0xf07d4fe0…](https://lasna.reactscan.net/tx/0xf07d4fe0f5deabbb95570fc3f90092a52187da1d947163df7c88333495c843ef) | 9.90 s after the deposit was handed to the RPC (local clock, polled every 500 ms) |
| withdraw request | Unichain | [0x19a345af…](https://sepolia.uniscan.xyz/tx/0x19a345af02eb8f5bad389bc9e47926e9b04bd39526c25f4a9be4751e1c3a3164) | all shares |
| valued, shares burned | Lasna | [0x8828c6bd…](https://lasna.reactscan.net/tx/0x8828c6bd1ffb8d2f3fd11c2bee3f13822f5016f3efa534fc9009dd1307a67984) | Lasna block 9853565 |
| payout (paid) | Unichain | [0x728dc37f…](https://sepolia.uniscan.xyz/tx/0x728dc37f967eb68f10a80b17cb4aa672b00cd6856c66a58bdd2be3a1fd36b371) | 3.00 s after the request; 1.699999 USDC and 0.001025 gETH |
<!-- /gemel:proof-lp -->

[PROOF.md](PROOF.md) lists full loops with their transactions: the order, the Lasna reaction, the Lasna clearing and the settle. It also has the inventory moves, the LP round trip and the negative controls. `pnpm proof:check` re-reads every receipt and every address from public RPCs.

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

Every order since deployment on both hooks: 311 placed, 305 filled, 4 refunded, 0 reclaimed, 0 skipped; 0 stuck orders, 0 stuck callbacks, 0 failed clearings, over 199 batches. The other 2 were resting limit orders at the time of this read; the first clearing after a limit's deadline refunds it.
<!-- /gemel:safety -->

Security model, admin powers and review findings: [docs/security.md](docs/security.md).

## Why it needs Reactive Omni

Gemel's batch interval is the Reactive block time. A batch closes on the next Lasna block after its orders arrive (`batchBlocks = 1`, `ClearingState.sol`). The loop in the track brief is the product itself:

> Every loop runs from an event, through Reactive, to a callback, and every second in it counts.

Here the event is a swap on Base or Unichain. Reactive clears it together with every other order of that block, and the callback pays it on its own chain. A longer block makes two things worse. Each fill waits longer. Each batch also prices against a curve that stood still while the market moved, and arbitrage turns that into LP loss:

<!-- gemel:omni-ab -->
Batching every 7 s instead of every 1 s raises LP loss to arbitrage 1.79× ($8.66 → $15.52 per $1M per day; simulated on real 1-second ETH prices; the closed-form model (Milionis et al. 2023) says 2.56×).
<!-- /gemel:omni-ab -->

This comparison is modeled on real prices, not measured live. [CLAIMS.md](CLAIMS.md) gives its tier and the command that reproduces it.

## Run it locally

You need Node 20 (`.nvmrc`), pnpm and [Foundry](https://getfoundry.sh). The contracts' dependencies are git submodules.

```sh
git clone --recurse-submodules https://github.com/RaYYeR220/gemel gemel && cd gemel
pnpm i
(cd contracts && forge test)   # unit, fuzz, invariant, end-to-end loop, gas worst cases
pnpm test                      # SDK and bench
pnpm render                    # rewrite every number in these docs from results/*.json
pnpm proof:check               # every transaction and address in PROOF.md, on public RPCs
```

To reproduce the results: `pnpm fetch:data` re-fetches the mainnet tape and the reference prices, and `pnpm replay` replays them through the contracts. `pnpm bench:latency` sends a live latency run, which needs a funded `GEMEL_BENCH_KEY`. Copy `.env.example` for the defaults.

| variable | used by | what it is |
|---|---|---|
| `GEMEL_RPC_LASNA`, `GEMEL_RPC_BASE`, `GEMEL_RPC_UNICHAIN` | everything | where logs, views and receipts are read (`GEMEL_RPC_<CHAIN>`) |
| `GEMEL_RPC_BASE_SEND`, `GEMEL_RPC_UNICHAIN_SEND` | CLI, bench, web | where transactions are sent (`GEMEL_RPC_<CHAIN>_SEND`) |
| `GEMEL_TRADER_KEY` | CLI | signs swaps, LP requests and reclaims |
| `GEMEL_BENCH_KEY` | bench | the trader of latency runs and the route check |
| `GEMEL_DEPLOYER_KEY` | `contracts/script/deploy.mjs` | deploys, configures and seeds |
| `GEMEL_DEMO_KEY` | web | the server-side demo signer |
| `DEMO_DAILY_CAP` | web | demo orders across all visitors per UTC day |
| `DEMO_IP_PER_MIN`, `DEMO_IP_PER_DAY` | web | demo clicks per visitor |
| `DEMO_RC_FLOOR_LREACT` | web | the clearing contract's lREACT balance below which the demo sends nothing |
| `DEMO_DRAIN_MAX_USDC` | web | the largest buy "Empty Base's gETH" may send |

Keys are read from the environment only. Export them from your own key store and never commit them.

## Limits

- **A polling keeper is faster at raw latency.** Gemel does not claim to beat one. It runs the full loop across two chains at one price, with no off-chain process.
- **Fills land ~2–4 s after the order.** A plain pool fills in the same block.
- **The swap transaction has no output.** The hook is async: a swap hands over its input and records an order, and the output arrives by callback seconds later. Another contract cannot use the output in the same transaction, and only exact-input swaps are accepted.
- **An expired limit order is refunded at the next clearing, not on a timer.** Resting orders don't keep Reactive's Cron running, so the refund comes with the first clearing after the deadline, once another order arrives.
- **If Reactive stalls, inputs are not stuck.** A trader can reclaim an unfilled order's input on the hook 7 minutes after placing it (`RECLAIM_DELAY = 300` plus `RECLAIM_GRACE = 120` seconds in `GemelHook.sol`), or that long after a later limit deadline.
- **Fees and LP returns.** Gemel charges 0.30%, Uniswap's standard tier (`FEE_PIPS = 3000`), and only on the curve residual: volume that nets inside a batch pays none. The real Base and Unichain WETH/USDC pools charge 0.05%, so on fees alone they are cheaper for traders today. In the replay, Gemel LPs earned slightly less than the control (numbers above).
- **A sequencer can still delay or censor an order into a later batch.** Batching removes ordering games inside a batch, not across batches.
- **One pair, x·y=k, whole fills.** gETH/USDC only, no concentrated liquidity, no partial fills: an order fills in full or is refunded.
- **One owner key per contract, no timelock.** Every admin power is listed in [docs/security.md](docs/security.md#admin-powers).
- **No external audit.** Our own review and its fixes are in [docs/security.md](docs/security.md).
- **The batch-interval comparison is a model.** It was not run live as a second deployment with longer batches.
- **Testnet only.** Reactive Lasna, Base Sepolia and Unichain Sepolia. gETH is our test token. The USDC is Circle's testnet USDC.

<!-- gemel:limits-measured -->
- **Inventory moves take seconds.** Burn to landing took 6.60 s for a gETH teleport and 8.00 s for a USDC move over CCTP (one move each, [PROOF.md](PROOF.md#inventory-moves)). An order that waits for inventory waits that long.
- **A small testnet pool.** The curve held 20.99 USDC and 0.012138 gETH, about $42 at its own price, when the inventory-move run started, so demo trades move the price visibly.
- **Every order costs Reactive gas.** The clearing contract spent ≈0.073 lREACT per order over 219 orders of the latency run. If its balance runs out, nothing new is processed until it is topped up.
<!-- /gemel:limits-measured -->

What is real and what is a test stand-in: [MOCKS.md](MOCKS.md). What we do not claim: [CLAIMS.md](CLAIMS.md#not-claimed).

## Video

https://youtu.be/8F6ViHEl-Cw

## License

[MIT](LICENSE)
