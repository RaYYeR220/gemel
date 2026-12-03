# Full-loop latency

Rendered from `results/latency.json` (generated 2026-12-03T11:08:17.609Z, code 56d2bcb) by `apps/bench/src/latency/cli.ts`. Do not edit by hand.

**219 complete fills** out of 220 orders sent on the `main` deployment (batch every 1 Lasna block), between 2026-12-03T10:27:28Z and 2026-12-03T10:39:49Z.

220 of the 230 planned orders were sent. The runner sends no further group once the clearing contract holds under 4 lREACT; it held 3.2085 lREACT at the end.

## Method

Every sample is one live order on the testnet deployment: a market swap through the Universal Router into the Gemel hook on Base Sepolia or Unichain Sepolia, recorded by the clearing contract on Reactive Lasna (OrderSeen), cleared in a batch (BatchCleared) and paid by a settlement on its own chain. Latency is the settle block's timestamp minus the origin block's timestamp, both on the order's own chain: Base blocks carry timestampMs (200 ms blocks), Unichain blocks whole seconds (1 s resolution). Lasna timestamps never enter a number; the Reactive legs are counted in Lasna blocks. Only complete fills are samples: refunded, reclaimed, stuck, pending and incompletely traced orders, and swaps that never placed an order, are counted and listed separately. The path comes from the batch that paid the order, not from how it was sent: netted means the same clearing also paid the other chain. Orders were sent as solo orders alternating chains, as Base/Unichain pairs of opposite sides timed so both origin blocks seal together (Unichain 50 ms after a second boundary, Base 700 ms later), and as bursts on both chains with the same timing; sides alternate everywhere so the trader recirculates inventory. Every order is a market order protected by a minimum fill under its own quote. There is no inventory-drain phase: the moves reported are the ones the clearing contract made on its own during the run. The pilot orders that sized the run are not among the samples. Percentiles are nearest rank; p99 is given from 100 samples up. Client time is the local clock from handing the signed swap to the RPC until polling the hook (every 500 ms) saw it paid, so it includes the RPC round trips and up to one polling interval.

## Fill latency by path

Origin block to settle block on the order’s own chain. Settle blocks are counted on that chain; the Reactive leg is counted in Lasna blocks, `OrderSeen` to the `BatchCleared` that paid the order.

| path | n | p50 | p95 | p99 | min | max | resolution | settle blocks p50 / p95 | Lasna blocks seen→cleared p50 / p95 |
|---|---|---|---|---|---|---|---|---|---|
| Base, batch of Base orders only | 62 | 2.40 s | 2.80 s | – | 1.60 s | 3.00 s | 200 ms | 12 / 14 | 1 / 1 |
| Base, batch netted with Unichain | 47 | 2.60 s | 7.20 s | – | 1.80 s | 7.20 s | 200 ms | 13 / 36 | 1 / 1 |
| Unichain, batch of Unichain orders only | 63 | 3.00 s | 4.00 s | – | 3.00 s | 4.00 s | 1000 ms | 3 / 4 | 1 / 1 |
| Unichain, batch netted with Base | 47 | 4.00 s | 5.00 s | – | 3.00 s | 5.00 s | 1000 ms | 4 / 5 | 1 / 1 |

Percentiles are nearest rank. With 47–63 samples per path, p95 is the ⌈0.95·n⌉-th sample, so only 2–3 samples lie above it: one slow batch moves it. p99 is left out below 100 samples.

- Base, batch netted with Unichain: p95 7.20 s is one batch (batch 177, the Base half of burst C-0): 5 orders, #123–#127, paid 36 Base blocks after their origin block (7.20 s). Without that batch: p95 2.80 s (n 42).
- Unichain, batch netted with Base: p95 5.00 s is one batch (batch 177, the Unichain half of burst C-0): 5 orders, #114–#118, paid 5 Unichain blocks after their origin block (5.00 s). Without that batch: p95 4.00 s (n 42).

One Lasna block over this run: median interval 1 s, mean 1.092 s, from the header timestamps of Lasna blocks 9847369–9848045 (676 intervals; whole-second timestamps, read for this interval only, never for a latency).


## By how the orders were sent

| sent as | chain | n | p50 | p95 | max |
|---|---|---|---|---|---|
| solo, one order every few seconds | base | 59 | 2.40 s | 2.80 s | 3.00 s |
| solo, one order every few seconds | unichain | 60 | 3.00 s | 4.00 s | 4.00 s |
| cross-chain pair, timed to co-arrive | base | 30 | 2.40 s | 2.80 s | 3.00 s |
| cross-chain pair, timed to co-arrive | unichain | 30 | 3.00 s | 4.00 s | 4.00 s |
| burst on both chains | base | 20 | 2.80 s | 7.20 s | 7.20 s |
| burst on both chains | unichain | 20 | 4.00 s | 5.00 s | 5.00 s |

Cross-chain pairs: 30 sent, 30 with both orders filled, 27 seen by the clearing contract in the same Lasna block, 27 cleared in one batch at one price. Seen in different Lasna blocks: B-4, B-6, B-22.

| burst | sent | filled | batches | of them netted across chains |
|---|---|---|---|---|
| C-0 | 10 | 10 | 1 | 1 |
| C-1 | 10 | 10 | 1 | 1 |
| C-2 | 10 | 10 | 1 | 1 |
| C-3 | 10 | 10 | 1 | 1 |

## Outcomes

Filled 219, refunded 0, reclaimed 0, stuck 0, still pending 0; incompletely traced 0. Not placed: 0 reverted, 1 refused by the RPC, 0 not signed. None of these is a latency sample.

| order | chain | outcome | origin tx | settle tx | note |
|---|---|---|---|---|---|
| A-92 | base | send-failed | – | – | TimeoutError: The request took too long to respond. |

## Client wall clock

From handing the signed swap to the RPC to seeing the fill by polling the hook every 500 ms: p50 5.33 s, p95 8.10 s (212 fills). Base 3.01 s / 7.69 s, Unichain 6.48 s / 14.18 s (p50 / p95): each chain's public read endpoint adds its own delay. 7 fills (7 on Unichain) were still served as pending by the public read endpoint when the watch (120 s) gave up; they were traced again after the run, count as samples, and have no client time.

## Inventory moves in the window

gETH teleports landed: 0 (p50 –); USDC moves over CCTP landed: 0 (p50 –). Burn block to landing block.

## Reactive cost

The clearing contract spent 0.0728 lREACT per order over 219 orders (balance before the run and once idle after it).

## Example loops

| path | order | origin tx | Lasna clearing tx | settle tx | latency |
|---|---|---|---|---|---|
| base-solo | 37 | [0xbc9c7f9f…](https://sepolia.basescan.org/tx/0xbc9c7f9fa7e31bdcb3c3ad12c7bfedf325592eb8681bde720597acd395d67dc1) | [0xcc5674e8…](https://lasna.reactscan.net/tx/0xcc5674e82869f9e3a2ecbfcedd707279ac93cf7e0fdc42b76b1ecca8eb1cbfee) | [0x1f179341…](https://sepolia.basescan.org/tx/0x1f1793411521de2908e741973541e6e3227f8bd7dba1dce0b99fa12766073bb8) | 2.40 s |
| base-solo | 43 | [0x54f21ece…](https://sepolia.basescan.org/tx/0x54f21eced2cf73467e0683b3d1f4be00002d2968316597421fcfde30d35a6a56) | [0xb50c9701…](https://lasna.reactscan.net/tx/0xb50c9701f7c12f87765c7079bc4c8d6c024fce81fba2cac06fdd85bdf09030f6) | [0x7d0fbc2d…](https://sepolia.basescan.org/tx/0x7d0fbc2d1d822319011f757f9cf80330b2ee471a03382e64e57a413e6ebde511) | 2.40 s |
| base-solo | 47 | [0x382a5a9b…](https://sepolia.basescan.org/tx/0x382a5a9b3a535cc35522ed5ad8f198d7feaf0ffeecb5dcb6a84d711c2d9a0a5b) | [0xfe44b086…](https://lasna.reactscan.net/tx/0xfe44b0863be65b1e85f231067cc6b319a0f7448a9ce7544fd7e9b0c195dcc14b) | [0x5f3f6aad…](https://sepolia.basescan.org/tx/0x5f3f6aad98b606494120aa33ab34c0a11b0ff7a2933ea6d942799392dd7e56ff) | 2.40 s |
| base-netted | 95 | [0x005ad3ed…](https://sepolia.basescan.org/tx/0x005ad3ed5bdae34b62e53bf66e3705d0e3d0dd23d97c8cd3038f695cb0d055bf) | [0x99ad95b9…](https://lasna.reactscan.net/tx/0x99ad95b914dd2095e425ec3eec9dff9afc122851ffd5acde960b81138875c5e7) | [0xca95d01a…](https://sepolia.basescan.org/tx/0xca95d01a505aa21b52a003b5c9f8fc1f671a59a175d3608f79aea51d5d07e734) | 2.60 s |
| base-netted | 98 | [0x1f048447…](https://sepolia.basescan.org/tx/0x1f04844770cbac1850a369929c09e2add338ecdf4a8285498effa79b7bf2fcab) | [0xfc3c9deb…](https://lasna.reactscan.net/tx/0xfc3c9deba75c238b59c25374c69e6bdfba3b5a3c3a2cd9681506ba57d561a728) | [0x2396dcd6…](https://sepolia.basescan.org/tx/0x2396dcd6cbf6a6701a37a4cb0c6b95b6d38625d23588f9d1935854e0fc298a72) | 2.60 s |
| base-netted | 100 | [0xada11230…](https://sepolia.basescan.org/tx/0xada112309ced3fe67b9bd50095a776289382f2343e88590c01cfa48b8db1f5af) | [0x66dfd04b…](https://lasna.reactscan.net/tx/0x66dfd04b856bc57cc5c23697569eadd30d931ddd526fd76d33e71cfb5a218e8f) | [0x259c5f20…](https://sepolia.basescan.org/tx/0x259c5f2074d9467b85cb75cfe7e432ff53971c299b9e8fdc18b9e03cef10bbf1) | 2.60 s |
| unichain-solo | 24 | [0x32b5eeb4…](https://sepolia.uniscan.xyz/tx/0x32b5eeb424700a13fe331609e8fe6b46af39d7c1c4b8fde290ef0f4965594df4) | [0x9921d93c…](https://lasna.reactscan.net/tx/0x9921d93c61d5e276e080565e9b43b916b52d6a92bf7053dc9cd0fdcc493e6be9) | [0xe518d09f…](https://sepolia.uniscan.xyz/tx/0xe518d09f4298cdba3a33afc9732f093352013982a4b14b6d3eee87a4a4da267e) | 3.00 s |
| unichain-solo | 25 | [0xaf99b658…](https://sepolia.uniscan.xyz/tx/0xaf99b65846eff777b4ae70ec8767428c05ca92226b9e44c919bce78a4a649ce9) | [0x7b5cf76e…](https://lasna.reactscan.net/tx/0x7b5cf76e9f087da499d5f23189b0a5e88779c3eb0234d002948e463ee50465c9) | [0xf0ea16a2…](https://sepolia.uniscan.xyz/tx/0xf0ea16a290162a005ce5537c863a4f100016b29961c3888ff97c363edcefde00) | 3.00 s |
| unichain-solo | 26 | [0x2e2eb5ae…](https://sepolia.uniscan.xyz/tx/0x2e2eb5ae0f74a59b22497df3633058dd635d662fe0199ef74f5c1eef7dd5c655) | [0x5994ca3a…](https://lasna.reactscan.net/tx/0x5994ca3ab9af8feadc105fcf5804a2b2ef368f8a93e42b802f8937012752d1f5) | [0x4c06831c…](https://sepolia.uniscan.xyz/tx/0x4c06831cf6ac02a4af2a1c216e6986f3703477da5382d46a763f1ec5579e0a6d) | 3.00 s |
| unichain-netted | 86 | [0x6b680c82…](https://sepolia.uniscan.xyz/tx/0x6b680c82f869939b43f8e831e730ed0934c0950a8a53424dd1e93372410616bc) | [0x99ad95b9…](https://lasna.reactscan.net/tx/0x99ad95b914dd2095e425ec3eec9dff9afc122851ffd5acde960b81138875c5e7) | [0x1f31c6b6…](https://sepolia.uniscan.xyz/tx/0x1f31c6b6444e89f6343bb3ef163054291536787a46b6d1fa8647b1669f91cd43) | 4.00 s |
| unichain-netted | 89 | [0x081f8932…](https://sepolia.uniscan.xyz/tx/0x081f893272ef6dd16083286fb80002257824010de7f7397b6be1da6ca49d6cf0) | [0xfc3c9deb…](https://lasna.reactscan.net/tx/0xfc3c9deba75c238b59c25374c69e6bdfba3b5a3c3a2cd9681506ba57d561a728) | [0x36ffce44…](https://sepolia.uniscan.xyz/tx/0x36ffce442cb786c1e693c056ea611b1908e3112a3ea6661c453d520bcb77ca39) | 4.00 s |
| unichain-netted | 91 | [0xa0dff33e…](https://sepolia.uniscan.xyz/tx/0xa0dff33ee5cfaf9a5b60080444d5e9c44454a1ddeed1ef12e253b9243e8f769d) | [0x66dfd04b…](https://lasna.reactscan.net/tx/0x66dfd04b856bc57cc5c23697569eadd30d931ddd526fd76d33e71cfb5a218e8f) | [0x2601bea3…](https://sepolia.uniscan.xyz/tx/0x2601bea3cfb883a5fbee2f80dfea3ed13a90da2846ef6860af952c4d82335632) | 4.00 s |

## Reading these numbers

A keeper that polls one chain and acts on it is faster on raw latency. Gemel does not claim to beat it: what it measures is the full loop across two chains, where orders placed on Base and on Unichain clear in one batch at one price and are paid on their own chains, with no off-chain process. On legacy Reactive, with blocks about 7 s apart, every batch interval would add at least 6 s to the loop measured here.

- Polling keeper: 0.78 s (Kairos, Reactive Omni buildathon (dorahacks.io/buidl/51561): a polling keeper, measured by another team with a different method, not on this setup).
- Legacy Reactive block interval: about 7 s.

Every sample, with its four transactions and block numbers, is in `results/latency.json` under `samples`.
