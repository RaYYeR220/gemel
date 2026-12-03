# Testnet deployment: live loop checks (2026-12-03)

Preview deployment of commit `84f8cb3` (solc 0.8.37, optimizer 200 runs, `evm_version = "cancun"`), made with
`node script/deploy.mjs` (clearing, chain base, chain unichain, configure, seed). Its addresses are in the table
below and its transactions in `txs-preview.json`. The final deployment, whose addresses `lasna.json`, `84532.json`
and `1301.json` hold, is described at the end of this file.

| contract | address |
|---|---|
| GemelClearing (Lasna 5318007) | [0xa3226E2427DC5809d9CFFFDB75F3078A8B26C98b](https://lasna.reactscan.net/address/0xa3226E2427DC5809d9CFFFDB75F3078A8B26C98b) |
| ClearingEngine (created by GemelClearing) | [0xB7732391fa0498F527e4B467D12B61910994447C](https://lasna.reactscan.net/address/0xB7732391fa0498F527e4B467D12B61910994447C) |
| Operations library | [0xDeF69B123412964d58a12b6D8A4c897d40930164](https://lasna.reactscan.net/address/0xDeF69B123412964d58a12b6D8A4c897d40930164) |
| LpOps library | [0xdE0606a5879B601F5787450Aa870137775949bDe](https://lasna.reactscan.net/address/0xdE0606a5879B601F5787450Aa870137775949bDe) |
| GemelHook, Base Sepolia | [0x36E0042Af1c2890b7787B8541ef82249DA68a888](https://sepolia.basescan.org/address/0x36E0042Af1c2890b7787B8541ef82249DA68a888) |
| gETH, Base Sepolia | [0xc6dC642BA4268CD0223a4eeFAa75d3BFfc84814D](https://sepolia.basescan.org/address/0xc6dC642BA4268CD0223a4eeFAa75d3BFfc84814D) |
| GemelHook, Unichain Sepolia | [0x5523120e028125FD6739Eef3E01FeB38e0386888](https://sepolia.uniscan.xyz/address/0x5523120e028125FD6739Eef3E01FeB38e0386888) |
| gETH, Unichain Sepolia | [0x08e0c57C41a900CeF7D475c2316d488cA2eee922](https://sepolia.uniscan.xyz/address/0x08e0c57C41a900CeF7D475c2316d488cA2eee922) |

On Base the pool's currency0 is USDC; on Unichain it is gETH, so both currency orders run live.

## Results

| check | result |
|---|---|
| 1. Buy on Base | 1 USDC buy, order 1: `OrderPlaced` → Lasna `OrderSeen` → `BatchCleared` (batch 1) one Lasna block later → Base `settle`, filled. 2.4 s origin block to settle block. |
| 2. Buy on Unichain | 1 USDC buy, order 1: same path, batch 2, filled. 3.0 s. |
| 3. Cross-chain pair | Base buy 1 USDC + Unichain sell 0.0006 gETH, sent so both origin blocks seal together: both `OrderSeen` in Lasna block 9832322, one batch (batch 3, 2 filled) crossed internally, the curve took only the residual (+0.0000765 gETH, −0.146 USDC). Base settle 2.0 s, Unichain settle 3.0 s. |
| 4. Transient storage inside `react()` | Each clearing tick writes the stale-entry budget with TSTORE and the engine reads it by delegatecall; all three clearings ran. |
| 5. Latency | See below: Base 2.0–2.4 s, Unichain 3.0 s, from origin block to settle block. |
| 6. USDC move over CCTP | 5 USDC Base → Unichain, chosen by the inventory policy: `bridgeUsdcOut` 218,247 gas (limit 700,000); Circle's forwarder minted 4.929 USDC into the Unichain hook 5.4 s after the burn (fee 0.071 USDC = the whole `maxFee`); Lasna saw the `MintAndWithdraw` and the next tick's `absorbUsdc` landed `UsdcAbsorbed` 3.0 s after the mint. |
| 7. `retryStuck` | Not needed: every callback was acknowledged, nothing went Stuck. |

### Order loops

Times are block timestamps: Base in ms (`timestampMs`), Unichain and Lasna in whole seconds. Lasna headers trail
the origin chains by about a second, so Lasna times are shown only as block numbers.

| loop | origin tx (block) | Lasna `OrderSeen` | Lasna `BatchCleared` | settle tx (block) | origin → settle |
|---|---|---|---|---|---|
| Base buy, order 1 | [0x132113de](https://sepolia.basescan.org/tx/0x132113debd6a0afbde717d8676ef6d70ad7498e7b05b058a6c7b8075efd4a820) (66777136) | [9832285](https://lasna.reactscan.net/tx/0x03699cf99c49c36331756a36e83f65e80a5fdc5a2598887baf6080ffc07a1134) | [9832286](https://lasna.reactscan.net/tx/0x5888f185aa73e1f5a9e0188bdc2391f4df8233dafc4be35854c4fd3ad2565bd1) | [0x91949701](https://sepolia.basescan.org/tx/0x9194970166805c4461e522b8c600b01c2ba0f5ab66871f5ed12091cc749025d1) (66777148) | 2.4 s |
| Unichain buy, order 1 | [0x191cc7a9](https://sepolia.uniscan.xyz/tx/0x191cc7a9e76ffe586c20e52b0e6d81171c5f2374dc88acf2f122c4f69080c34e) (69424886) | [9832302](https://lasna.reactscan.net/tx/0xd8deadbb381bbcd93ad10ef3c6e3294f406e31c75b2c665f961d68cfb9909e33) | [9832303](https://lasna.reactscan.net/tx/0x215f187ff4c86a8fccb316b8d5c1b1835e967b5780378fbc97c5001a8e498eeb) | [0x6c598381](https://sepolia.uniscan.xyz/tx/0x6c598381c63d5824d0a1870a3189f92399eb7a89ce9f1672ef4d7bbd31423ff7) (69424889) | 3.0 s |
| pair: Base buy, order 2 | [0x3ad39ec0](https://sepolia.basescan.org/tx/0x3ad39ec049a540918c2eedf00f7df3001763546bdeb5f60fea31ae73cabf20f1) (66777337) | [9832322](https://lasna.reactscan.net/tx/0x6fd55dd18eac3f51312df442d2f266b8c9ec71902a22331497872c0ef6b1f53a) | [9832323](https://lasna.reactscan.net/tx/0x061ed11a431fe6ce8f04572e455450c486ef43f9f0364afa61ddbbd20134a628) | [0xb290bb70](https://sepolia.basescan.org/tx/0xb290bb703e2c0e184d17c89ad2b8ce7ba8d9bde80e76c8993c30bcee1b0863f8) (66777347) | 2.0 s |
| pair: Unichain sell, order 2 | [0x35373c10](https://sepolia.uniscan.xyz/tx/0x35373c1020552ff1c6e102f499d1a079ef641222637712749cdc7e685385fe3c) (69424908) | [9832322](https://lasna.reactscan.net/tx/0x0217d83471fcd3119719e15b5d9b66d39c70f402e8179c06b2a4404ac9478e15) | [9832323](https://lasna.reactscan.net/tx/0x061ed11a431fe6ce8f04572e455450c486ef43f9f0364afa61ddbbd20134a628) | [0x36f9b929](https://sepolia.uniscan.xyz/tx/0x36f9b929b837321234548ddb35dc08cc9631344307b120f890325fbadbe40cde) (69424911) | 3.0 s |

Every order was seen in one Lasna block and cleared in the next (`batchBlocks` = 1, cleared on the following
Cron1 tick). Batch prices: 1,677.53, 1,846.22 and 1,910.29 USDC per gETH, from a seed price of 1,592.54; the pool
holds 20 USDC, so 1 USDC moves it several percent. Push → receipt on the public RPCs: Base 422 / 729 ms,
Unichain 1,218 / 2,009 ms.

### Seeding and inventory moves

Both chains were seeded with 10 USDC + 0.006234706 gETH (Chainlink ETH/USD 1,603.92 on Base Sepolia). The Base
deposit matured first; before the Unichain deposit matured, the inventory policy found Unichain empty and moved half
of Base's inventory there. The Unichain deposit then joined at the new ratio, and the 0.071 USDC it carried beyond
its shares was paid back to the LP.

| step | tx | gas (limit) |
|---|---|---|
| Base deposit | [0x04256dca](https://sepolia.basescan.org/tx/0x04256dca1883e2f2cf92ae835689d69e959e0ca2c70807aec3b3722ea4dd2da7) | 182,776 |
| Unichain deposit | [0x17bc59d3](https://sepolia.uniscan.xyz/tx/0x17bc59d3d9255119e4fa4b416de16fb84e3850e6a28f6f6e0580e32ee8531269) | 182,776 |
| Base deposit matured: 1,000 locked + 249,693,936,962 shares | [Lasna 9832044](https://lasna.reactscan.net/tx/0x4b5f844b7c92b9660a51e3edcd29750e5e07d2dc45ce70ea2c73944648497ec6) | 253,876 |
| gETH move planned, 0.003117353 Base → Unichain | [Lasna 9832065](https://lasna.reactscan.net/tx/0xd4f3c128870e61d22ade9f0a147aa076f78d5df5cd7484d8c47fc41bbf814f18) | 203,471 |
| USDC move planned, 5 Base → Unichain, `maxFee` 0.071 | [Lasna 9832066](https://lasna.reactscan.net/tx/0xf5a833cb071d882b5d6da9554a8cc5dd43da5aecf1046c6788839eadedf26d80) | 218,542 |
| `teleportOut` on Base | [0xed7d7916](https://sepolia.basescan.org/tx/0xed7d7916c8cb37fc2e0b9da705fdef1e15f6782a831fb562ea0e822c98279007) | 132,735 (500,000) |
| `bridgeUsdcOut` on Base (CCTP burn) | [0xffa8a445](https://sepolia.basescan.org/tx/0xffa8a445d31a1e0deab31bcb60e7dccfd79bcb34bc452ac0b67ad35610b2be0e) | 218,247 (700,000) |
| Unichain deposit matured: 249,693,937,962 shares, 0.071 USDC owed back | [Lasna 9832069](https://lasna.reactscan.net/tx/0x1e34e7ec50b13432ca48715c370fc0447b44c49adc63408dee6e85970846d46e) | 252,257 |
| `payLp` on Unichain | [0xdfad8ddf](https://sepolia.uniscan.xyz/tx/0xdfad8ddfc7e1c57ce1c2e0ec0b97801a2fdd311b04d92b4e31b0ad0b6e85eb90) | 163,233 (500,000) |
| CCTP `MintAndWithdraw` into the Unichain hook (forwarder 0xea144655…7835) | [0x84811e54](https://sepolia.uniscan.xyz/tx/0x84811e5437c8e5b157469321aa20cb5876e88560dedb461df85f30be14738137) | 186,607 |
| `teleportIn` on Unichain | [0x28773d66](https://sepolia.uniscan.xyz/tx/0x28773d66d8ea295d03f03e86cebad02c8a7f20127b5703d4fa6c5a3b8fe7d74d) | 132,254 (500,000) |
| Lasna reaction to the mint | [Lasna 9832072](https://lasna.reactscan.net/tx/0xf8ebb843b0509a335796e0615017397162c8211b96c99a7528627277a5216e34) | 100,768 |
| `absorbUsdc` requested | [Lasna 9832073](https://lasna.reactscan.net/tx/0xc22e99d54424a751e1a2d9ff1b146d9125a3831f48b2567742201f4b2dd20064) | 167,120 |
| `absorbUsdc` on Unichain, 4.929 USDC | [0x4a47307d](https://sepolia.uniscan.xyz/tx/0x4a47307d7a355420bee22f81d72031f50fa93d421b206fc57c0c977bd87a97ee) | 133,254 (500,000) |

USDC burn → mint 5.4 s, mint → `UsdcAbsorbed` 3.0 s. gETH `teleportOut` → `teleportIn` 7.4 s, including the
5-block maturity. The two single-chain buys each moved gETH again toward the chain that had just paid it out:
0.006383735 Unichain → Base after batch 1 ([out](https://sepolia.uniscan.xyz/tx/0x755973742321073c6ec9e7ff42d2cfea330f2a6c089f3547d315ec90495b849b),
[in](https://sepolia.basescan.org/tx/0xd185b8c9150634dea8f0b66321f83fb73476f4dc651b488c71160b5ab54ff6d3)) and
0.003345960 Base → Unichain after batch 2 ([out](https://sepolia.basescan.org/tx/0xfc830192331d131fb4790279218f55c9bd2649eaab0be65578117b7417f1b586),
[in](https://sepolia.uniscan.xyz/tx/0x0a9cb00be2ef4606a334790b52009b5e65c16766521e80f8f1b99ece7968c8bd)).

## Gas

| what | gas used | limit |
|---|---|---|
| swap into the hook (`OrderPlaced`) | 204,561–212,271 | — |
| Lasna: `OrderSeen` reaction | 137,472–163,528 | 900,000 |
| Lasna: clearing, 1 order | 227,741–230,541 | 900,000 |
| Lasna: clearing, 2 orders on 2 chains | 320,425 | 900,000 |
| Lasna: deposit matured | 252,257–253,876 | 900,000 |
| `settle`, 1 item | 153,622–187,822 | 410,000 |
| `bridgeUsdcOut` | 218,247 | 700,000 |
| `teleportOut` / `teleportIn` / `absorbUsdc` / `payLp` | 132,254–163,233 | 500,000 |
| deploy: LpOps / Operations / GemelClearing (Lasna) | 2,635,313 / 4,304,088 / 9,242,633 | — |
| deploy: GemelHook (via the CREATE2 deployer) | 5,278,964 | — |
| `configureChain` (15 subscriptions) | 194,939 | — |

## Cost

| | spent |
|---|---|
| Lasna deploy (3 transactions) | 1.618 lREACT |
| Lasna configure (4 transactions) | 0.051 lREACT |
| Clearing contract funding | 5 lREACT, of which 1.082 used by these checks |
| — seeding, two moves, LP refund | 0.447 lREACT (18 charged blocks) |
| — Base loop, with the gETH move after it | 0.248 lREACT (11) |
| — Unichain loop, with the gETH move after it | 0.247 lREACT (11) |
| — cross-chain pair | 0.140 lREACT (4) |
| Callback proxy deposits | 0.002 ETH per hook; 0.0000079 (Base) and 0.0000021 (Unichain) used |
| CCTP fee | 0.071 USDC |

A reaction costs about 100 gwei × (gas + ~40k); a Cron1 tick with nothing to do costs 0.016 lREACT. Cron1 was off
whenever nothing was waiting.

## Deploying on Lasna

Lasna's RPC refuses a transaction whose gas limit × max fee exceeds 1 lREACT. The clearing contract's deploy needs
9.24M gas at Lasna's flat 100 gwei base fee, and a limit about 1% above that (9.32M by `eth_estimateGas`: the 63/64
rule on the `ClearingEngine` it creates), so `deploy.mjs` sends it with a 5% margin and a 101 gwei max fee:
9.70M gas × 101 gwei = 0.98 lREACT.

## LP exit: withdrawing every share (2026-12-03)

One request on Unichain for all 499,387,874,924 of the LP's shares, with no minimums. No settlement was open, so
the clearing contract valued it in the reaction to the request. It paid what Unichain held first and the rest from
Base, to the same address. Only the 1,000 shares locked at the first deposit remain.

| step | tx | block (ts) | gas (limit) |
|---|---|---|---|
| `requestWithdraw` on Unichain, withdraw id 1 | [0x41a1ff4a](https://sepolia.uniscan.xyz/tx/0x41a1ff4a27e1889a30e23671ced37f6105cefdcf70030fe68d342802138a1764) | 69428808 (1796281236) | 30,048 |
| `SharesBurned` 499,387,874,924; payout 2 on Unichain: 0.006220392671857604 gETH + 15.011829 USDC; payout 3 on Base: 0.004881897980583379 gETH + 7.299999 USDC | [Lasna 9835902](https://lasna.reactscan.net/tx/0xdb57a2284160d98b833440cf22479cdec2c075004021116a12c40b296d4b6839) | 9835902 | |
| `payLp` 2 requested | [Lasna 9835903](https://lasna.reactscan.net/tx/0x7a3099d05d349d40fb5427eef7390dc2a6583251565283dd9c8f4bb270d5580b) | 9835903 | |
| `payLp` 3 requested | [Lasna 9835904](https://lasna.reactscan.net/tx/0x5092ea97b60f732146a55bd8f2adb4ae68825a84cff367e02c54f4fb383484d0) | 9835904 | |
| `LpPaid` 2 on Unichain | [0x375211d5](https://sepolia.uniscan.xyz/tx/0x375211d581ff4929ae7dc5cb9da69809da07f59be743578b8c2d537590d955cc) | 69428812 (1796281240.0) | 174,635 (500,000) |
| `LpPaid` 3 on Base | [0xf2d1c631](https://sepolia.basescan.org/tx/0xf2d1c631de37895689c4e737b97108811598ddae028ea06f9ea66ae9e26d2b05) | 66796857 (1796281240.2) | 189,047 (500,000) |

Request → paid: 4.0 s on Unichain, 4.2 s on Base. The exit cost the clearing contract 0.132 lREACT (4 reactions).
Afterwards the pool holds 22,231,799 wei gETH and 1 raw unit of USDC against the 1,000 locked shares; Cron1 is off
and nothing is waiting.

## Final deployment (2026-12-03)

Commit `da17bb1`, the same toolchain, one command: `node script/deploy.mjs all` with the default parameters (clearing
contract funded with 10 lREACT, 0.002 ETH per hook at the callback proxy, 10 USDC plus 0.006309469 gETH seeded on
each chain at Chainlink ETH/USD 1,584.92). Every transaction is in `txs-final.json` (27, all successful).

| contract | address |
|---|---|
| GemelClearing (Lasna 5318007) | [0xE948D7ecB9C50aA21EA8964900A0DE02187235Fc](https://lasna.reactscan.net/address/0xE948D7ecB9C50aA21EA8964900A0DE02187235Fc) |
| ClearingEngine | [0x1AdF11e04E5208c0db40651b14a79Fc1b663f647](https://lasna.reactscan.net/address/0x1AdF11e04E5208c0db40651b14a79Fc1b663f647) |
| Operations library | [0x0a24eabF593A684310F66e7950A678E45cdE32e8](https://lasna.reactscan.net/address/0x0a24eabF593A684310F66e7950A678E45cdE32e8) |
| LpOps library | [0x26bD11784A3E97b50576C075aeF6ecEfD3d20D34](https://lasna.reactscan.net/address/0x26bD11784A3E97b50576C075aeF6ecEfD3d20D34) |
| GemelHook, Base Sepolia | [0x3b70B5B7bda6B6F7f1A16449F3f9D91e69e46888](https://sepolia.basescan.org/address/0x3b70B5B7bda6B6F7f1A16449F3f9D91e69e46888) |
| gETH, Base Sepolia | [0x8d703D0c2e1da547EE325Dd6E01507c093993f94](https://sepolia.basescan.org/address/0x8d703D0c2e1da547EE325Dd6E01507c093993f94) |
| GemelHook, Unichain Sepolia | [0x3Bb130d4F864fdb5d74CD94127De4016A6cca888](https://sepolia.uniscan.xyz/address/0x3Bb130d4F864fdb5d74CD94127De4016A6cca888) |
| gETH, Unichain Sepolia | [0xc70aBFA3ce917F8D82780Ac1cb6a30E603f2C815](https://sepolia.uniscan.xyz/address/0xc70aBFA3ce917F8D82780Ac1cb6a30E603f2C815) |

On both chains the pool's currency0 is USDC.

### Seeding

The Base deposit matured in Lasna block [9836326](https://lasna.reactscan.net/tx/0x80fd0222f3870222fadd541e6bc65616947311723fd4b93ac10d1c64d6d4f3ae) and the Unichain deposit
26 blocks later, in [9836352](https://lasna.reactscan.net/tx/0x25cbe9103e140b7a5070041e7356147cdb54d7d73036e65203c3c60686d412ed): 1,000 locked + 251,186,564,429 shares,
then 251,186,565,429. No inventory move was planned in between (none is made before both chains are seeded, nor
while a deposit is pending), and the second deposit joined at exactly the first one's ratio. The pool then held 0.012618938 gETH
and 20 USDC, half on each chain. Seeding cost the clearing contract 0.222 lREACT.

### Order loops

| loop | origin tx (block) | Lasna `OrderSeen` | Lasna `BatchCleared` | settle tx (block) | origin → settle |
|---|---|---|---|---|---|
| Base buy 1 USDC, order 1 | [0x8f87ef04](https://sepolia.basescan.org/tx/0x8f87ef04200f2f3a11cd4da10f68db033ecce4e91ffa40a55d74cc4b7b96836f) (66799922) | [9836467](https://lasna.reactscan.net/tx/0xa5b3be723ae76ae10f09eaff5bd7b93ef6e9cc8ed653668cfa3bee29fbed8b9b) | [9836468](https://lasna.reactscan.net/tx/0xafed76caa6caf6d6f99d09020627b5527abfc134e7728e48f36035016c62b370) | [0x927c8114](https://sepolia.basescan.org/tx/0x927c8114922cf2c58ae0a24126af32abcb849519e2793adf8aa33e5c52898570) (66799935) | 2.6 s |
| Unichain buy 1 USDC, order 1 | [0x7e513b76](https://sepolia.uniscan.xyz/tx/0x7e513b76b52b0c08d59aa123205989f980d37c87b155350a5c5ee79e657817db) (69429444) | [9836484](https://lasna.reactscan.net/tx/0x0f6ce0b0587c9355b1822710df14cb69b7abe904d32341c10d2f85ea4beb2418) | [9836485](https://lasna.reactscan.net/tx/0x04755bbb0b6d314ed2ffd88dda4d2ac40be2716a4cd42381d7701681b09d58d6) | [0x7e020dd1](https://sepolia.uniscan.xyz/tx/0x7e020dd183b5a073e8a7b69cc6e8220e3292e0ad18faad2dc5db52cfed42d5c9) (69429447) | 3.0 s |
| pair: Unichain buy 0.5 USDC, order 4 | [0x3a96639a](https://sepolia.uniscan.xyz/tx/0x3a96639a78bb14ec73d50a7934c38b5bdcce953085fa56e5e85e3b8e829427d0) (69429771) | [9836789](https://lasna.reactscan.net/tx/0x250fe025ebccb72046317cdec56abac18154de1ec01ec4300393142b5f5e8490) | [9836790](https://lasna.reactscan.net/tx/0xe0bd9cb6ec08368954c7f084269230bc13a5541195238afcc561182482ae220d) | [0x7a5796e1](https://sepolia.uniscan.xyz/tx/0x7a5796e1df1e26a6b4019ea0aa48d6d1c119ee152ba36bb5ee37f74133a60e1e) (69429774) | 3.0 s |
| pair: Base sell 0.0004 gETH, order 3 | [0xbcce5917](https://sepolia.basescan.org/tx/0xbcce59171f798d6560be2a3f8fa1230951fb599ee8ee797dbe344672fcfa3c47) (66801652) | [9836789](https://lasna.reactscan.net/tx/0x755d1c1eae8342f63caca9654b724d0874947ed229ad407e30adc52301479924) | [9836790](https://lasna.reactscan.net/tx/0xe0bd9cb6ec08368954c7f084269230bc13a5541195238afcc561182482ae220d) | [0xfec5ce3a](https://sepolia.basescan.org/tx/0xfec5ce3aa6e321e49b628802b7cf796272961e98dfed3c4c70509920be4c235d) (66801663) | 2.2 s |

The pair was sent so both origin blocks sealed together: both orders were seen in Lasna block 9836789 and cleared
in one batch (batch 6, 2 filled), crossing internally; the curve took only the residual (+0.0000946 gETH,
−0.155 USDC). Three more single orders cleared on their own (two Unichain sells, one 0.2 USDC Base buy: batches 3–5),
all filled. Every order was seen in one Lasna block and cleared in the next. Clearings used 228,053–230,946 gas for
one order and 320,554 for the pair; settles used 153,576–187,788 gas of a 410,000 limit. No callback was resent and
none went Stuck. Push → receipt: Base 389 / 913 ms, Unichain 925 / 1,463 ms.

### Cost

| | spent |
|---|---|
| Lasna deploy (3 transactions, 16.31M gas) | 1.631 lREACT |
| Lasna configure (4 transactions) | 0.051 lREACT |
| Clearing contract funding | 10 lREACT, of which 0.817 used: 0.222 seeding, 0.594 seven orders in six batches |
| Callback proxy deposits | 0.002 ETH per hook; 0.0000038 (Base) and 0.0000012 (Unichain) used |
| CCTP fees | none: no USDC moved |

## Final deployment (v2, 2026-12-03)

Commit `0762492`, which refuses unpayable recipients and LPs, removes the public gETH faucet and bounds LP exits. Run
with `node script/deploy.mjs all` and the same parameters as before (10 lREACT, 0.002 ETH per hook, 10 USDC plus
0.006340258 gETH per chain at ETH/USD 1,577.22). `lasna.json`, `84532.json` and `1301.json` now hold these addresses.
Every transaction is in `txs-final.json` (27 from the deploy plus 4 gETH mints of 0.05 to the two test accounts;
all successful). The first final deployment's transactions are in `txs-final-v1.json`.

| contract | address |
|---|---|
| GemelClearing (Lasna 5318007) | [0xe0009D871A554a3B170250BD05209E4dA2aB1089](https://lasna.reactscan.net/address/0xe0009D871A554a3B170250BD05209E4dA2aB1089) |
| ClearingEngine | [0xdddC63D0dAe349F99d95d123085b279142d32a9A](https://lasna.reactscan.net/address/0xdddC63D0dAe349F99d95d123085b279142d32a9A) |
| Operations library | [0x9606f89E3D2147Ea26114856A629105bd38D233f](https://lasna.reactscan.net/address/0x9606f89E3D2147Ea26114856A629105bd38D233f) |
| LpOps library | [0x25234FAc9f0057c21E963eab77E05e33aa589E81](https://lasna.reactscan.net/address/0x25234FAc9f0057c21E963eab77E05e33aa589E81) |
| GemelHook, Base Sepolia | [0xf99E6D4348E0029550Ad48De4A625A33cAf06888](https://sepolia.basescan.org/address/0xf99E6D4348E0029550Ad48De4A625A33cAf06888) |
| gETH, Base Sepolia | [0xD31d8a6775359359B06d1E17cA3a603F671Ae11F](https://sepolia.basescan.org/address/0xD31d8a6775359359B06d1E17cA3a603F671Ae11F) |
| GemelHook, Unichain Sepolia | [0xB2679f9C9E63043024e69B3CE914ba0CDf772888](https://sepolia.uniscan.xyz/address/0xB2679f9C9E63043024e69B3CE914ba0CDf772888) |
| gETH, Unichain Sepolia | [0xcD4f979D02f22B1e207d0da8C25D377E85Bbb47b](https://sepolia.uniscan.xyz/address/0xcD4f979D02f22B1e207d0da8C25D377E85Bbb47b) |

Before it, the LP withdrew every share from the first final deployment, the same way as the preview exit:
`requestWithdraw` on Unichain [0x8d879dad](https://sepolia.uniscan.xyz/tx/0x8d879dad56e86a03e9bd9480b98f04faf3c7f7dfce6b543117cc86e5600ea74f),
valued in [Lasna 9839350](https://lasna.reactscan.net/tx/0x919f91d6a4add1327d1b8698e4cd31833cc9f4d514ac9800a0d715c91db0eaff).
Unichain paid 9.551966 USDC + 0.006578247 gETH ([0xa382fadc](https://sepolia.uniscan.xyz/tx/0xa382fadcfc1c65f0b3d9205e7e00757b9f0e69f39e39cad23f1a25cbca33ea5e), 4.0 s)
and Base the rest, 10.748042 USDC + 0.005862843 gETH ([0xbe25a169](https://sepolia.basescan.org/tx/0xbe25a1699c0def57f871f6c53a9cbc7d73d05d552b1ba8ada173a13199976dd1), 2.2 s).

Seeding matured in Lasna blocks 9839576 and 9839602 with no inventory move and no refund; custody stayed half on each
chain.

### Order loops

| loop | origin tx (block) | Lasna `OrderSeen` | Lasna `BatchCleared` | settle tx (block) | origin → settle |
|---|---|---|---|---|---|
| Base buy 0.5 USDC | [0xc56f53e7](https://sepolia.basescan.org/tx/0xc56f53e7699b5db0ca1c8e30b149ae509db89b1d9eecb44d03460879a21d2cc4) (66817939) | [9839807](https://lasna.reactscan.net/tx/0x1f320c67c8e667cec3f17101ddbf10dc585b7d197c3754a4cc44e8e86dd7c47f) | [9839808](https://lasna.reactscan.net/tx/0x35127da024c6a623f3d915bd1c6eedfa506bfe904b41fb4650e5f98e813d4c35) | [0x4fdd245c](https://sepolia.basescan.org/tx/0x4fdd245c1d3de2e063f575cb51dd377f4d11da829fe7469232c9ba2d11107007) (66817949) | 2.0 s |
| Unichain buy 0.5 USDC | [0xccbea7a0](https://sepolia.uniscan.xyz/tx/0xccbea7a0be541f0fe4de6b14e190563b7f724452541b13bd25c21da81a6b810c) (69433044) | [9839822](https://lasna.reactscan.net/tx/0x5cb6adea1e95f5e423c7d223d8383418679c4c2274bf3b78f451cc3944daaab1) | [9839823](https://lasna.reactscan.net/tx/0x6e2ec630398f40875bfab217f976e06a023dd24e376236a682604a5a9478eaf8) | [0x7be7b2f7](https://sepolia.uniscan.xyz/tx/0x7be7b2f717f0424d1b75c3a1ac22958c1ddc3861945e74b149d51b4ca610d5d5) (69433047) | 3.0 s |
| pair: Unichain sell 0.0003 gETH | [0x575a8c6c](https://sepolia.uniscan.xyz/tx/0x575a8c6c0c7421a92342b3c4e5f5870516209f00a3086b78e1307f28b1759cb6) (69433067) | [9839843](https://lasna.reactscan.net/tx/0xd07966237c22416280e14dfe63ae6f172f4eca21eb1784c30430a63bbcfc57bc) | [9839844](https://lasna.reactscan.net/tx/0xd7b15381b061522f262e83a5e63acff3a3af1dddee9e9bd5e032bf89db90e726) | [0x1ee2813d](https://sepolia.uniscan.xyz/tx/0x1ee2813d2bf1263063a07a498a608de5b1278bbbd438f0af3cdb6e99fb0732c6) (69433071) | 4.0 s |
| pair: Base buy 0.3 USDC | [0xf0895a7b](https://sepolia.basescan.org/tx/0xf0895a7b78e944b7c0b1bfc101ec4bf39e44b6a5d375db59ed127ccad8056203) (66818132) | [9839843](https://lasna.reactscan.net/tx/0x25c696cb7bad9b6cb2d1d3ade5c458598b3d6918779a5c0d7293b8e9284b79b1) | [9839844](https://lasna.reactscan.net/tx/0xd7b15381b061522f262e83a5e63acff3a3af1dddee9e9bd5e032bf89db90e726) | [0xd27ca1d0](https://sepolia.basescan.org/tx/0xd27ca1d00a8ce60d75745e73952a5b267226914f1a6980d6e1d68e6f8602350d) (66818146) | 2.8 s |

The pair was seen in one Lasna block and cleared in one batch (2 filled, crossed internally).

### The fullest clearing

A clearing takes at most 10 queued orders plus the resting ones (at most 4). Four limit sells were placed first,
2 on each chain (0.00015 and 0.00012 gETH from two test accounts), with limits 0.5% above the mid price so their own
batches left them resting. Then ten 0.15–0.2 USDC market buys from the two accounts went into one Base block
(66820900). The next clearing, batch 18 at Lasna block 9840355
([0x8de33e62](https://lasna.reactscan.net/tx/0x8de33e629ed8f323fc896cab1dd3911a5d0510a169310989b51d0dfcd7fbc6b6)),
took all 14 and filled every one at 2,074.64 USDC per gETH. The buys and the resting sells crossed, and the curve took
the residual (+0.68 USDC, −0.000328 gETH).

| | gas used | limit |
|---|---|---|
| the clearing reaction | **621,409** | 900,000 |
| Base settle, 12 items ([0x1c95db64](https://sepolia.basescan.org/tx/0x1c95db6476225ed036d1362362209ef3969cc77c405836cc632a9c361748b39a)) | 531,339 | 1,620,000 |
| Unichain settle, 2 items ([0xe55d77a8](https://sepolia.uniscan.xyz/tx/0xe55d77a8186de416979861452c5a03eff63d3c95dd7b06121a35844e56ecbbb8)) | 201,091 | 520,000 |

Both settles landed 2.8–3.2 s after the burst's origin block. Two earlier tries spread the ten buys over both chains
(5 + 5). Each time the Unichain block holding its five buys sealed one Lasna block apart from the Base one, so each try
cleared as two batches of 7, all filled, at 448,467–500,092 gas per clearing.

### Refused recipient

An `eth_call` of a Base swap whose recipient is the USDC token reverts in the hook with `UnpayableRecipient()`,
wrapped by the PoolManager:
`WrappedError(0xf99E6D…6888, 0x575e24b4 beforeSwap, 0x60763387 UnpayableRecipient(), 0xa9e35b2f HookCallFailed)`.
The same call with the trader as recipient gets past the hook. No transaction was sent.

### Cost

| | spent |
|---|---|
| Lasna deploy and configure | 1.686 lREACT |
| Clearing contract funding | 10 lREACT, of which 2.174 used: 0.222 seeding, 1.952 for 46 orders in 18 batches |
| Callback proxy deposits | 0.002 ETH per hook; 0.0000136 (Base) and 0.0000028 (Unichain) used |
| CCTP fees | none: no USDC moved |
