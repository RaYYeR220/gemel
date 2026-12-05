# Proof

Everything on this page is on-chain and can be checked without a key:

```sh
pnpm i && pnpm proof:check
```

`proof:check` reads every transaction linked here from public RPCs and checks its status: success, or a revert where the link is marked as an expected one. It also checks that every linked address has code. The committed deployment record (`contracts/deployments/*.json`, `txs-final.json`) is checked the same way. Every transaction here was sent during the buildathon.

## Contracts

The live deployment, built from commit `0762492`:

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

`ClearingEngine` is created by `GemelClearing` and runs its clearing by `delegatecall`. `Operations` and `LpOps` are linked libraries. All eight contracts are source-verified on [Sourcify](https://sourcify.dev) (exact match, solc 0.8.37, optimizer 200 runs, evm `cancun`, built from the `contracts/` tree at `0762492` with the settings in `contracts/foundry.toml`; the Lasna libraries are linked by the addresses above). Lasna: [GemelClearing](https://repo.sourcify.dev/5318007/0xe0009D871A554a3B170250BD05209E4dA2aB1089), [ClearingEngine](https://repo.sourcify.dev/5318007/0xdddC63D0dAe349F99d95d123085b279142d32a9A), [Operations](https://repo.sourcify.dev/5318007/0x9606f89E3D2147Ea26114856A629105bd38D233f), [LpOps](https://repo.sourcify.dev/5318007/0x25234FAc9f0057c21E963eab77E05e33aa589E81). Base Sepolia: [GemelHook](https://repo.sourcify.dev/84532/0xf99E6D4348E0029550Ad48De4A625A33cAf06888), [gETH](https://repo.sourcify.dev/84532/0xD31d8a6775359359B06d1E17cA3a603F671Ae11F). Unichain Sepolia: [GemelHook](https://repo.sourcify.dev/1301/0xB2679f9C9E63043024e69B3CE914ba0CDf772888), [gETH](https://repo.sourcify.dev/1301/0xcD4f979D02f22B1e207d0da8C25D377E85Bbb47b). `ClearingEngine` is created inside the `GemelClearing` constructor, so Sourcify matches its runtime code only. The four L2 contracts also show their source on Blockscout ([Base Sepolia GemelHook](https://base-sepolia.blockscout.com/address/0xf99E6D4348E0029550Ad48De4A625A33cAf06888?tab=contract), [Unichain Sepolia GemelHook](https://unichain-sepolia.blockscout.com/address/0xB2679f9C9E63043024e69B3CE914ba0CDf772888?tab=contract)). Not verified: the Etherscan-style explorers (basescan, uniscan; no API key was available), and Reactscan's own contract page was not checked.

External contracts Gemel talks to:

| network | contract | address |
|---|---|---|
| Base | Uniswap v4 PoolManager | [`0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408`](https://sepolia.basescan.org/address/0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408) |
| Base | Universal Router (the swap route) | [`0x492E6456D9528771018DeB9E87ef7750EF184104`](https://sepolia.basescan.org/address/0x492E6456D9528771018DeB9E87ef7750EF184104) |
| Base | Reactive callback proxy | [`0x476F44b11F5C942c58f4c8E3d0300E5710743585`](https://sepolia.basescan.org/address/0x476F44b11F5C942c58f4c8E3d0300E5710743585) |
| Base | Circle USDC | [`0x036CbD53842c5426634e7929541eC2318f3dCF7e`](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |
| Unichain | Uniswap v4 PoolManager | [`0x00B036B58a818B1BC34d502D3fE730Db729e62AC`](https://sepolia.uniscan.xyz/address/0x00B036B58a818B1BC34d502D3fE730Db729e62AC) |
| Unichain | Universal Router (the swap route) | [`0xf70536B3bcC1bD1a972dc186A2cf84cC6da6Be5D`](https://sepolia.uniscan.xyz/address/0xf70536B3bcC1bD1a972dc186A2cf84cC6da6Be5D) |
| Unichain | Reactive callback proxy | [`0x775c9B990ADe401060B78D0e98684eEf8d2466C1`](https://sepolia.uniscan.xyz/address/0x775c9B990ADe401060B78D0e98684eEf8d2466C1) |
| Unichain | Circle USDC | [`0x31d0220469e10c4E71834a79b1f276d740d3768F`](https://sepolia.uniscan.xyz/address/0x31d0220469e10c4E71834a79b1f276d740d3768F) |

## Full loops

Each row is one order from the live latency run, followed from origin to payout. The columns are:
- the swap on its own chain, which emits `OrderPlaced`;
- the clearing contract's reaction on Lasna, which emits `OrderSeen`;
- the clearing on Lasna, which emits `BatchCleared`;
- the settle callback that paid the order on its own chain.

The netted rows share their Lasna clearing with an order on the other chain: one batch, one price, paid on two chains.

<!-- gemel:proof-loops -->
| path | order | origin tx | Lasna reaction (OrderSeen) | Lasna clearing (BatchCleared) | settle tx | origin to settle |
|---|---|---|---|---|---|---|
| Base, batch of Base orders only | #37 | [0xbc9c7f9f…](https://sepolia.basescan.org/tx/0xbc9c7f9fa7e31bdcb3c3ad12c7bfedf325592eb8681bde720597acd395d67dc1) | [0xfc4ff2c4…](https://lasna.reactscan.net/tx/0xfc4ff2c48ce6492abeeb6206fa06d51af420a4c213d6984896ac931099bdb385) | [0xcc5674e8…](https://lasna.reactscan.net/tx/0xcc5674e82869f9e3a2ecbfcedd707279ac93cf7e0fdc42b76b1ecca8eb1cbfee) | [0x1f179341…](https://sepolia.basescan.org/tx/0x1f1793411521de2908e741973541e6e3227f8bd7dba1dce0b99fa12766073bb8) | 2.40 s |
| Base, batch of Base orders only | #43 | [0x54f21ece…](https://sepolia.basescan.org/tx/0x54f21eced2cf73467e0683b3d1f4be00002d2968316597421fcfde30d35a6a56) | [0x86e8c6f6…](https://lasna.reactscan.net/tx/0x86e8c6f6c3690db11ce42f49f1d613f695deec70c73d704c682c54299ebebb83) | [0xb50c9701…](https://lasna.reactscan.net/tx/0xb50c9701f7c12f87765c7079bc4c8d6c024fce81fba2cac06fdd85bdf09030f6) | [0x7d0fbc2d…](https://sepolia.basescan.org/tx/0x7d0fbc2d1d822319011f757f9cf80330b2ee471a03382e64e57a413e6ebde511) | 2.40 s |
| Base, batch of Base orders only | #47 | [0x382a5a9b…](https://sepolia.basescan.org/tx/0x382a5a9b3a535cc35522ed5ad8f198d7feaf0ffeecb5dcb6a84d711c2d9a0a5b) | [0x113c22ec…](https://lasna.reactscan.net/tx/0x113c22ecb41cc340b46eef8769d586deab66e48a2dd6b7b2b739717c263c28fd) | [0xfe44b086…](https://lasna.reactscan.net/tx/0xfe44b0863be65b1e85f231067cc6b319a0f7448a9ce7544fd7e9b0c195dcc14b) | [0x5f3f6aad…](https://sepolia.basescan.org/tx/0x5f3f6aad98b606494120aa33ab34c0a11b0ff7a2933ea6d942799392dd7e56ff) | 2.40 s |
| Base, batch netted with Unichain | #95 | [0x005ad3ed…](https://sepolia.basescan.org/tx/0x005ad3ed5bdae34b62e53bf66e3705d0e3d0dd23d97c8cd3038f695cb0d055bf) | [0xacead64b…](https://lasna.reactscan.net/tx/0xacead64b7e6c9f6922f2e08f0d9a801f850cd5d3b27589c5aa3260c8fbef8bca) | [0x99ad95b9…](https://lasna.reactscan.net/tx/0x99ad95b914dd2095e425ec3eec9dff9afc122851ffd5acde960b81138875c5e7) | [0xca95d01a…](https://sepolia.basescan.org/tx/0xca95d01a505aa21b52a003b5c9f8fc1f671a59a175d3608f79aea51d5d07e734) | 2.60 s |
| Base, batch netted with Unichain | #98 | [0x1f048447…](https://sepolia.basescan.org/tx/0x1f04844770cbac1850a369929c09e2add338ecdf4a8285498effa79b7bf2fcab) | [0xd5e781f9…](https://lasna.reactscan.net/tx/0xd5e781f9fb48dd88302547ac4a5c266ea19bea2af4c53e32ce282244d9f41cec) | [0xfc3c9deb…](https://lasna.reactscan.net/tx/0xfc3c9deba75c238b59c25374c69e6bdfba3b5a3c3a2cd9681506ba57d561a728) | [0x2396dcd6…](https://sepolia.basescan.org/tx/0x2396dcd6cbf6a6701a37a4cb0c6b95b6d38625d23588f9d1935854e0fc298a72) | 2.60 s |
| Base, batch netted with Unichain | #100 | [0xada11230…](https://sepolia.basescan.org/tx/0xada112309ced3fe67b9bd50095a776289382f2343e88590c01cfa48b8db1f5af) | [0x2b55adca…](https://lasna.reactscan.net/tx/0x2b55adcab915d378943acfae2e7c816d73979df976d059ab40ba37a7f8c992a9) | [0x66dfd04b…](https://lasna.reactscan.net/tx/0x66dfd04b856bc57cc5c23697569eadd30d931ddd526fd76d33e71cfb5a218e8f) | [0x259c5f20…](https://sepolia.basescan.org/tx/0x259c5f2074d9467b85cb75cfe7e432ff53971c299b9e8fdc18b9e03cef10bbf1) | 2.60 s |
| Unichain, batch of Unichain orders only | #24 | [0x32b5eeb4…](https://sepolia.uniscan.xyz/tx/0x32b5eeb424700a13fe331609e8fe6b46af39d7c1c4b8fde290ef0f4965594df4) | [0x62171149…](https://lasna.reactscan.net/tx/0x621711492d73a87f9adfac3e93b94a448ff9fac444271a60c7d66172b5e5dc12) | [0x9921d93c…](https://lasna.reactscan.net/tx/0x9921d93c61d5e276e080565e9b43b916b52d6a92bf7053dc9cd0fdcc493e6be9) | [0xe518d09f…](https://sepolia.uniscan.xyz/tx/0xe518d09f4298cdba3a33afc9732f093352013982a4b14b6d3eee87a4a4da267e) | 3.00 s |
| Unichain, batch of Unichain orders only | #25 | [0xaf99b658…](https://sepolia.uniscan.xyz/tx/0xaf99b65846eff777b4ae70ec8767428c05ca92226b9e44c919bce78a4a649ce9) | [0x12cc3b2b…](https://lasna.reactscan.net/tx/0x12cc3b2b8c4362b9cd651ad8f63c37c93b1295e7bb2ce1126094c93ae4128409) | [0x7b5cf76e…](https://lasna.reactscan.net/tx/0x7b5cf76e9f087da499d5f23189b0a5e88779c3eb0234d002948e463ee50465c9) | [0xf0ea16a2…](https://sepolia.uniscan.xyz/tx/0xf0ea16a290162a005ce5537c863a4f100016b29961c3888ff97c363edcefde00) | 3.00 s |
| Unichain, batch of Unichain orders only | #26 | [0x2e2eb5ae…](https://sepolia.uniscan.xyz/tx/0x2e2eb5ae0f74a59b22497df3633058dd635d662fe0199ef74f5c1eef7dd5c655) | [0x3d81a896…](https://lasna.reactscan.net/tx/0x3d81a896946763a81d8d86d2425fc77643be7941590f965ba9a49cc4a7970b74) | [0x5994ca3a…](https://lasna.reactscan.net/tx/0x5994ca3ab9af8feadc105fcf5804a2b2ef368f8a93e42b802f8937012752d1f5) | [0x4c06831c…](https://sepolia.uniscan.xyz/tx/0x4c06831cf6ac02a4af2a1c216e6986f3703477da5382d46a763f1ec5579e0a6d) | 3.00 s |
| Unichain, batch netted with Base | #86 | [0x6b680c82…](https://sepolia.uniscan.xyz/tx/0x6b680c82f869939b43f8e831e730ed0934c0950a8a53424dd1e93372410616bc) | [0xc349e9e0…](https://lasna.reactscan.net/tx/0xc349e9e094bed0e68ec3b0b578624b9e6a197f1b077fc5ce2bb4639a35a37104) | [0x99ad95b9…](https://lasna.reactscan.net/tx/0x99ad95b914dd2095e425ec3eec9dff9afc122851ffd5acde960b81138875c5e7) | [0x1f31c6b6…](https://sepolia.uniscan.xyz/tx/0x1f31c6b6444e89f6343bb3ef163054291536787a46b6d1fa8647b1669f91cd43) | 4.00 s |
| Unichain, batch netted with Base | #89 | [0x081f8932…](https://sepolia.uniscan.xyz/tx/0x081f893272ef6dd16083286fb80002257824010de7f7397b6be1da6ca49d6cf0) | [0xf7f49740…](https://lasna.reactscan.net/tx/0xf7f4974025eda8ea01cae614793e767f04fbcb8a7605549ab4a590832e96012c) | [0xfc3c9deb…](https://lasna.reactscan.net/tx/0xfc3c9deba75c238b59c25374c69e6bdfba3b5a3c3a2cd9681506ba57d561a728) | [0x36ffce44…](https://sepolia.uniscan.xyz/tx/0x36ffce442cb786c1e693c056ea611b1908e3112a3ea6661c453d520bcb77ca39) | 4.00 s |
| Unichain, batch netted with Base | #91 | [0xa0dff33e…](https://sepolia.uniscan.xyz/tx/0xa0dff33ee5cfaf9a5b60080444d5e9c44454a1ddeed1ef12e253b9243e8f769d) | [0xc0b09e72…](https://lasna.reactscan.net/tx/0xc0b09e7222882ee3e489b61558a16ba30ba488dfb9e3f54ce6b5a0875f22ddce) | [0x66dfd04b…](https://lasna.reactscan.net/tx/0x66dfd04b856bc57cc5c23697569eadd30d931ddd526fd76d33e71cfb5a218e8f) | [0x2601bea3…](https://sepolia.uniscan.xyz/tx/0x2601bea3cfb883a5fbee2f80dfea3ed13a90da2846ef6860af952c4d82335632) | 4.00 s |
<!-- /gemel:proof-loops -->

Every order the run sent, and how it ended:

<!-- gemel:scoreboard -->
| orders sent | filled | refunded | reclaimed | stuck | still pending | not placed |
|---|---|---|---|---|---|---|
| 220 | 219 | 0 | 0 | 0 | 0 | 1 |

219 of the 219 filled orders are complete latency samples; 0 could not be traced end to end and are counted above, never sampled.
<!-- /gemel:scoreboard -->

Every other order of the run, with its four transactions and block numbers, is in `results/latency.json` under `samples`. The summary is in [docs/latency.md](docs/latency.md).

## Inventory moves

Moves the clearing contract made on the live deployment, burn to landing:

<!-- gemel:proof-moves -->
| move | direction | amount | burn tx | Lasna plan tx | landing tx | burn to landing | trigger to landing (upper bound) | CCTP fee |
|---|---|---|---|---|---|---|---|---|
| gETH teleport | Base → Unichain | 0.004988 gETH | [0x9a3bff53…](https://sepolia.basescan.org/tx/0x9a3bff53bfeb54b4699eae43091f5237d6ffc0d049bacd39166ca7e699f36d2d) | [0xb4f72c44…](https://lasna.reactscan.net/tx/0xb4f72c44b45ff724f80381934fdb5690b68bebb256ce25279d4c18cc35e71be8) | [0xef2c5822…](https://sepolia.uniscan.xyz/tx/0xef2c58220151f5efe6155d1b5ffdc36f659b83b7198ac1151c003a1c4e13642a) | 6.60 s | 7.00 s | – |
| USDC over CCTP v2 | Unichain → Base | 8.579986 USDC | [0x722fdfef…](https://sepolia.uniscan.xyz/tx/0x722fdfef70781758f82339b211d78d61739e5707288cb615a2ce7329e6b4aa81) | [0x35211739…](https://lasna.reactscan.net/tx/0x35211739af4aa7ee8d6cf9fb53c02cf1d88de0d4bf40153c43f9567b2bdcfb3d) | [0x9f9de8c3…](https://sepolia.basescan.org/tx/0x9f9de8c347b39dd4c44a2d5c5078a087ff086a48125a4aa3a5b3483b86056451) | 8.00 s | 10.80 s | 0.071715 USDC |

Trigger to landing counts from the last batch that paid the receiving chain before the move was planned, so it is an upper bound. Burn to landing is observed directly across two block clocks (Base 200 ms, Unichain 1 s).
<!-- /gemel:proof-moves -->

## LP deposit and exit

A full round trip on the current deployment: a deposit on Base, its shares at maturity, a request on Unichain to withdraw every share, the valuation on Lasna, and the payout.

<!-- gemel:proof-lp -->
| step | chain | transaction | detail |
|---|---|---|---|
| deposit | Base | [0x224b6a1a…](https://sepolia.basescan.org/tx/0x224b6a1aa80adaa4558acd78db9699b5aab05dc47c47cce482aec2822b62053e) | 1.7 USDC and 0.001025 gETH |
| shares minted | Lasna | [0xf07d4fe0…](https://lasna.reactscan.net/tx/0xf07d4fe0f5deabbb95570fc3f90092a52187da1d947163df7c88333495c843ef) | 9.90 s after the deposit was handed to the RPC (local clock, polled every 500 ms) |
| withdraw request | Unichain | [0x19a345af…](https://sepolia.uniscan.xyz/tx/0x19a345af02eb8f5bad389bc9e47926e9b04bd39526c25f4a9be4751e1c3a3164) | all shares |
| valued, shares burned | Lasna | [0x8828c6bd…](https://lasna.reactscan.net/tx/0x8828c6bd1ffb8d2f3fd11c2bee3f13822f5016f3efa534fc9009dd1307a67984) | Lasna block 9853565 |
| payout (paid) | Unichain | [0x728dc37f…](https://sepolia.uniscan.xyz/tx/0x728dc37f967eb68f10a80b17cb4aa672b00cd6856c66a58bdd2be3a1fd36b371) | 3.00 s after the request; 1.699999 USDC and 0.001025 gETH |
<!-- /gemel:proof-lp -->

The live deployment's seed deposits, one per chain, and the reactions that minted their shares:

| step | transaction |
|---|---|
| deposit on Base | [0xb767c1eb…](https://sepolia.basescan.org/tx/0xb767c1eb34cd045570d7a9b93408034ecc1dba5df94e1dbd81e74c069ba660dc) |
| shares minted on Lasna | [0x68eb88b2…](https://lasna.reactscan.net/tx/0x68eb88b2b9cf51da7f14e2c0d7bc317eb5f29b8fc59ee6470e01b126610c44a1) |
| deposit on Unichain | [0x4278d572…](https://sepolia.uniscan.xyz/tx/0x4278d5720d7cc04a0290802982636da34fbe2458469db08bf560c3b4fbf01bd8) |
| shares minted on Lasna | [0x486b9b6f…](https://lasna.reactscan.net/tx/0x486b9b6fbbb2cdd35a657414e5c803481ac2abbc80024ffae7543a8fdd9428d5) |

## Negative controls

Transactions that must fail or be refunded, and are:

<!-- gemel:proof-negatives -->
| control | chain | transaction | observed |
|---|---|---|---|
| a resting limit order cannot be reclaimed before its reclaim time | Base | [0x0de04321…](https://sepolia.basescan.org/tx/0x0de0432115048eb5767827f6c2d8e32a08e9d389c9e6f106e7b7b4f8df32a7ec) <!-- status 0 --> | `TooEarly` |
| a resting limit that cannot be met is refunded with its input intact | Unichain | [0x893a881d…](https://sepolia.uniscan.xyz/tx/0x893a881d080bd46d759401a676bdb740859e7cb6c2033ba357a7b35ce32bf699) | refunded in full: order placed in the transaction shown, refunded in [0x2e36217d…](https://sepolia.uniscan.xyz/tx/0x2e36217d46f07b20719e405fd688d76e4a4d3548ebc01ac1c3b90517f736d293) (batch 188) |
| an exact-output swap is refused by the hook | Base | [0x575f9bca…](https://sepolia.basescan.org/tx/0x575f9bcaaf73353b586b5b8484c3c4f809e1cf119e92e7a68117ff857836e8ad) <!-- status 0 --> | `ExactOutputNotSupported` |
| a swap with no order data is refused by the hook | Base | [0x0ec923d4…](https://sepolia.basescan.org/tx/0x0ec923d4ceaf00a8db1ce62a8bc5f49f391d3071be67f167574deae25c8854ab) <!-- status 0 --> | `MissingHookData` |
| an exact-output swap is refused by the hook | Unichain | [0x2c00de05…](https://sepolia.uniscan.xyz/tx/0x2c00de059c2cbddf56196d31c61d183afb8174f2960866b5f361f140cbd4dba3) <!-- status 0 --> | `ExactOutputNotSupported` |
| a swap with no order data is refused by the hook | Unichain | [0x3c59c06a…](https://sepolia.uniscan.xyz/tx/0x3c59c06a2bf46c244c68ef802007d8d2dfa8d15a34d46c5535e3cc0d01b0fa9a) <!-- status 0 --> | `MissingHookData` |
| an order below the minimum size is refused by the hook | Base | [0xefb31cdb…](https://sepolia.basescan.org/tx/0xefb31cdbbe1197182f546f8ab7dcff167196fe2249508cf37be98c5dbefa9730) <!-- status 0 --> | `OrderTooSmall` |
| an order whose payout address is the USDC token itself is refused | Base | [0x57ef31e7…](https://sepolia.basescan.org/tx/0x57ef31e7317fef4b5074004236d1df6394f1822d4073af2a610a7065df3a6fce) <!-- status 0 --> | `UnpayableRecipient` |
| an order below the minimum size is refused by the hook | Unichain | [0x0a907962…](https://sepolia.uniscan.xyz/tx/0x0a907962b750764c68b13950bacf87f9f60058c5a4d1c5266de53fc5488e5536) <!-- status 0 --> | `OrderTooSmall` |
| an order whose payout address is the USDC token itself is refused | Unichain | [0xb29079cd…](https://sepolia.uniscan.xyz/tx/0xb29079cdbb8b7d3d05edbeb2b2700b3c0c7a3c895a54ffcd248fa66a9b5dbbd7) <!-- status 0 --> | `UnpayableRecipient` |
<!-- /gemel:proof-negatives -->

Every refusal also has a test in the Foundry suite. The review findings behind them are in [docs/security.md](docs/security.md).

## Earlier deployments

The same paths ran on earlier deployments of the contracts too, and `proof:check` verifies these transactions as well.

Both inventory lanes, on the preview deployment (commit `84f8cb3`, recorded in `contracts/deployments/spike.md`):

| lane | step | transaction |
|---|---|---|
| gETH teleport | move planned on Lasna | [0xd4f3c128…](https://lasna.reactscan.net/tx/0xd4f3c128870e61d22ade9f0a147aa076f78d5df5cd7484d8c47fc41bbf814f18) |
| gETH teleport | `teleportOut` on Base: burn | [0xed7d7916…](https://sepolia.basescan.org/tx/0xed7d7916c8cb37fc2e0b9da705fdef1e15f6782a831fb562ea0e822c98279007) |
| gETH teleport | `teleportIn` on Unichain: mint | [0x28773d66…](https://sepolia.uniscan.xyz/tx/0x28773d66d8ea295d03f03e86cebad02c8a7f20127b5703d4fa6c5a3b8fe7d74d) |
| USDC over CCTP v2 | move planned on Lasna | [0xf5a833cb…](https://lasna.reactscan.net/tx/0xf5a833cb071d882b5d6da9554a8cc5dd43da5aecf1046c6788839eadedf26d80) |
| USDC over CCTP v2 | `bridgeUsdcOut` on Base: CCTP burn | [0xffa8a445…](https://sepolia.basescan.org/tx/0xffa8a445d31a1e0deab31bcb60e7dccfd79bcb34bc452ac0b67ad35610b2be0e) |
| USDC over CCTP v2 | Circle's forwarded mint into the Unichain hook | [0x84811e54…](https://sepolia.uniscan.xyz/tx/0x84811e5437c8e5b157469321aa20cb5876e88560dedb461df85f30be14738137) |
| USDC over CCTP v2 | Lasna reaction to `MintAndWithdraw` | [0xf8ebb843…](https://lasna.reactscan.net/tx/0xf8ebb843b0509a335796e0615017397162c8211b96c99a7528627277a5216e34) |
| USDC over CCTP v2 | `absorbUsdc` requested on Lasna | [0xc22e99d5…](https://lasna.reactscan.net/tx/0xc22e99d54424a751e1a2d9ff1b146d9125a3831f48b2567742201f4b2dd20064) |
| USDC over CCTP v2 | `absorbUsdc` on Unichain | [0x4a47307d…](https://sepolia.uniscan.xyz/tx/0x4a47307d7a355420bee22f81d72031f50fa93d421b206fc57c0c977bd87a97ee) |

A full exit split across both chains, on the previous deployment (commit `da17bb1`). The request was made on Unichain and valued on Lasna. Unichain paid what it held and Base paid the rest, to the same address:

| step | transaction |
|---|---|
| `requestWithdraw` on Unichain | [0x8d879dad…](https://sepolia.uniscan.xyz/tx/0x8d879dad56e86a03e9bd9480b98f04faf3c7f7dfce6b543117cc86e5600ea74f) |
| valued, shares burned on Lasna | [0x919f91d6…](https://lasna.reactscan.net/tx/0x919f91d6a4add1327d1b8698e4cd31833cc9f4d514ac9800a0d715c91db0eaff) |
| paid on Unichain | [0xa382fadc…](https://sepolia.uniscan.xyz/tx/0xa382fadcfc1c65f0b3d9205e7e00757b9f0e69f39e39cad23f1a25cbca33ea5e) |
| paid on Base | [0xbe25a169…](https://sepolia.basescan.org/tx/0xbe25a1699c0def57f871f6c53a9cbc7d73d05d552b1ba8ada173a13199976dd1) |
