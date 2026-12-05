# Security

Gemel runs on testnets only: Reactive Lasna, Base Sepolia and Unichain Sepolia. gETH is a test token and the USDC is Circle's testnet USDC. Nothing here describes a real-value deployment, and Gemel has had no external audit.

This page covers the contracts: what they trust, what they guarantee, what the owner can do, what our review found and what we changed. The live deployment runs commit `0762492`.

## Scope

| contract | chain | role |
|---|---|---|
| `GemelHook` | Base Sepolia, Unichain Sepolia | Uniswap v4 hook. Takes exact-input swaps as orders held in ERC-6909 claims. Pays fills, refunds and LP payouts, and runs gETH teleports and USDC bridging when the clearing contract calls back. |
| `GemelClearing` + `ClearingEngine` | Reactive Lasna | The single book for both chains. Clears batches at one price against one x·y=k curve, keeps the LP shares, resends lost callbacks, reconciles refused items and moves inventory. |
| `Operations`, `LpOps`, `Outbox`, `Book`, `Ledger`, `BatchMath` | Reactive Lasna | Libraries of the clearing contract. |
| `GemelToken` (gETH) | Base Sepolia, Unichain Sepolia | Test base asset. The hook mints and burns it to teleport inventory. |

Out of scope: Uniswap v4 core, OpenZeppelin, Reactive Network's system contract and callback proxies, Circle's CCTP v2 contracts and Forwarding Service, and the web app, SDK and demo signer.

## Threat model

**Actors.** Traders, LPs, anyone calling a public function, Circle's forwarder (which can mint USDC to a hook), Reactive Network (which delivers origin logs and callbacks) and the owner.

**Trusted.** Reactive Network delivers every subscribed log once and delivers callbacks only as the clearing contract requests them. The callback proxy authenticates the contract that requested a callback. The Uniswap v4 PoolManager holds custody. Circle mints what was burned.

**Not trusted.**
- Anything a trader or LP supplies: recipient, amounts, limits and deadlines.
- The order in which callbacks arrive.
- CCTP transfers into a hook from third parties.
- The origin chains' clocks beyond a 60-second margin (`RECLAIM_MARGIN = 60` in `ClearingState.sol`).

**Authentication.** Each hook callback must come from the chain's Reactive callback proxy, and its first argument must be the clearing contract's address. The proxy writes that argument into the payload itself. The clearing contract reacts only to:
- logs from the configured hook on each configured chain,
- Circle mints addressed to that hook,
- Reactive's own Cron.

Every callback is idempotent by its id, so a resend only repeats the acknowledgement.

## What the tests guarantee

The Foundry suite covers unit tests, fuzzing, stateful invariant campaigns, gas worst cases, and an in-process loop that runs both chains and the clearing contract together. After every reaction in that loop it checks:

1. **Books balance.** Across both chains, inventory minus deficits plus inventory in flight equals the curve's reserves minus reserve debt.
2. **No payout beyond custody.** A settlement pays only from free custody plus the inputs of the fills it pays in the same call. Inventory moves and LP payouts use free custody only.
3. **Limits hold.** No fill pays less than the trader's `minOut`, and every order in a batch trades at one price.
4. **k never falls on trading.** Rounding stays in the pool. Only LP flows, inventory moves and undone fills may lower k.
5. **Every order ends exactly once**: filled, refunded or reclaimed. A reclaimed order can never also be paid, because the hook's order status decides.
6. **gETH supply is conserved by teleports.** The burn and the mint each happen once per id, and the mint happens only after an acknowledged burn.
7. **Bounded work.** Every reaction stays within a 750k gas budget, under Reactive's 900k cap. A reaction never reverts on a log from a configured source. Cron stops once nothing waits.
8. **LP shares are valued only while no settlement is open**, so no fill used in a valuation can be undone later.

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

## Admin powers

Each contract has one owner and no timelock. No admin path moves pool custody to an arbitrary address.

**Clearing contract (`GemelClearing`)**
- `configureChain`: binds a chain index to its hook and CCTP messenger and subscribes to their events. Once per index.
- `setUsdc`: sets the USDC a chain's CCTP messenger mints. Once per chain.
- `setBatchBlocks`: sets the batch length, from 1 to `MAX_BATCH_BLOCKS = 10` Reactive blocks. The deployment uses 1.
- `setPaused`: pauses or unpauses trading. While paused, every waiting and resting order is refunded. Unpausing is refused while the pool owes reserve debt or a reserve is empty with shares out.
- `setBridgeFee`: sets the CCTP fee offer, at most `MAX_BRIDGE_FEE_BPS = 100` (1%) plus a flat amount. It cannot change while a USDC move is under way.
- `retryStuck`: sends a callback marked Stuck once more, unchanged. Hooks act once per id, so nothing is paid twice.
- `abortMove`: writes off an inventory move that never landed. A late landing is credited back.
- `clearShortfall`: forgets a recorded shortfall. This is inventory-policy bookkeeping only; no funds move.
- While the pool owes reserve debt, deposits from the owner's address repay the debt instead of minting shares.

**Hook (`GemelHook`)**
- `pause` / `unpause`: stops and restarts new swaps and deposits. Reclaims, withdraw requests and callbacks keep working.
- `setRemoteHook`: binds the other chain's hook, which is the mint recipient for every USDC move. Once.

**gETH (`GemelToken`)**
- `setHook`: binds the hook that may mint and burn. Once.
- `ownerMint`: mints for seeding, capped at `OWNER_MINT_CAP = 1,000` gETH over the token's lifetime. gETH minted this way and sold into the pool takes the pool's USDC like any other gETH.

## Findings and what we did

These findings come from our own review of `contracts/src` at commit `da17bb1`. Each one has a reproducing test. Fixes are in commits `982c650` and `0762492`, and the live deployment runs `0762492`.

| id | finding | severity | status |
|---|---|---|---|
| F1 | Public gETH faucet | High | Fixed: faucet removed |
| F2 | Unpayable recipients | Medium | Fixed: refused at placement |
| F3 | Fee-free cross-chain netting | Medium | Design property |
| F4 | Dust LP exits | Medium | Fixed: refused, one waiting exit per LP |
| F5 | Queue flooding | Medium | Operational limits |
| F6 | Fill not bound to order content | Low | Known limit |
| F7 | Resting-set squatting | Low | Known limit |
| F8 | Cross-chain share authority | Low | Known limit |

**F1. The public gETH faucet made gETH free, so the pool's USDC could be drained.** Anyone could claim gETH from any number of addresses and sell it into the pool for the LPs' USDC.
*Fixed in [`982c650`](https://github.com/RaYYeR220/gemel/commit/982c650).* The faucet is gone. gETH now comes from two places only: the hook's teleport mint, which needs an acknowledged burn on the other chain, and the capped owner mint. Testers get gETH by buying it in the pool with Circle's testnet USDC. Tests: `test_noPublicMint`, `test_ownerMint_capped` (`contracts/test/GemelToken.t.sol`).

**F2. Anyone could pause the pool with a recipient that cannot be paid.** Circle's USDC refuses transfers to blacklisted addresses, including its own. A sell order to such a recipient, paired in one batch with the sender's own crossing buy, would leave the pool owing gETH and pause trading until the owner repaid.
*Fixed in [`982c650`](https://github.com/RaYYeR220/gemel/commit/982c650) and [`0762492`](https://github.com/RaYYeR220/gemel/commit/0762492).* The hook refuses at placement (`UnpayableRecipient`) any recipient that is the USDC or gETH contract, or that USDC reports blacklisted. A deposit from a blacklisted LP is refused as well. `0762492` adds the same check on the LP who requests a withdrawal, since the payout goes to the requester. Tests: `test_F2_*` in `contracts/test/audit/AuditRegressions.t.sol`.
*Known limit:* an address blacklisted after its order was placed is not caught. Its payout fails, the order is skipped and reversed, and if that batch already paid others from the order's input, the chain owes that input until inventory arrives.

**F3. Cross-chain netted volume pays no fee, but moving the inventory it shifts costs the pool.** A sell on one chain and a buy on the other net against each other at the batch price, with no LP fee, following the CoW convention that the surplus goes to traders. Netting still shifts inventory between the chains.
*Design property.* LPs fund rebalancing: when a chain falls below its watermark, the clearing contract moves inventory back, and a USDC move pays Circle's CCTP fee out of the pool. Moves happen only below the watermark (a quarter of an asset's inventory across both chains, `Operations.sol`), not after every netted trade. The fee of the live USDC move is in [PROOF.md](../PROOF.md#inventory-moves).

**F4. Dust LP exits could hold back real ones.** Tiny withdraw requests were valid. They queued in order, held back larger exits and spent the clearing contract's Reactive gas.
*Fixed in [`982c650`](https://github.com/RaYYeR220/gemel/commit/982c650).* An exit whose two legs are both under `MIN_LP_BASE` (0.001 gETH) and `MIN_LP_QUOTE` (1 USDC) is refused unless it redeems the LP's whole balance. Each LP may have one waiting exit; a second is refused while the first waits. `0762492` shares these minimums with the hook's deposit minimum (`GemelTypes.sol`). Tests: `test_exit_dustRefusedUnlessWholeBalance`, `test_exit_oneWaitingPerLp` (`contracts/test/GemelClearing.ops.t.sol`) and `test_F4_oneShareExitSpamNoLongerStarvesARealExit` (`contracts/test/audit/AuditRegressions.t.sol`).

**F5. Order floods.** A clearing takes at most `MAX_OPEN_PER_CLEAR = 10` queued orders, oldest first, and a market order is refunded after `MARKET_MAX_WAIT = 30` seconds. A flood of minimum-size orders (`MIN_BUY_IN` = 0.1 USDC, `MIN_SELL_IN` = 0.0001 gETH) could push other market orders past that window, and every order spends the clearing contract's Reactive balance.
*Operational limits.* The live demo has daily and per-visitor caps (`DEMO_DAILY_CAP`, `DEMO_IP_PER_MIN`, `DEMO_IP_PER_DAY`) and refuses to send while the clearing contract's balance is under `DEMO_RC_FLOOR_LREACT`. We watch the balance and top it up. There is no per-sender cap on-chain.

**F6. A settlement names the order id, not the order's content.** If an origin-chain reorganisation reassigned order ids after Reactive read them, a fill could pay the order that now holds the id.
*Known limit.* On these OP-stack chains, that takes a reorg of the unsafe head after the clearing contract has read the order.

**F7. The resting book is small.** It holds `MAX_RESTING = 4` limit orders (`Book.sol`). Four far-from-market limit orders fill it. Until they expire, within `LIMIT_MAX_TTL = 3600` seconds, a new limit order that does not cross at once is refunded.
*Known limit.*

**F8. Shares are keyed by address alone.** A withdraw request is accepted from the same address on either chain.
*Known limit.* See "The same address is paid on both chains" below.

### Checked, no change needed

- **Callback authentication end to end**, including a callback that another Reactive contract requests to the clearing contract itself. The payload rewrite breaks the decoding of any forged log.
- **Storage layout.** The clearing contract and its delegate-called engine share an identical layout.
- **Event sources.** No event source the clearing contract acts on can be spoofed. A third-party CCTP transfer into a hook can only add to the pool.
- **Repository.** No secrets in the repository history.

## Known limits

- **Reserve debt needs the owner.** If an undone fill needs more than a reserve holds, the pool pauses itself until the owner repays the debt and restores the market ratio.
- **The same address is paid on both chains.** If a withdrawal is larger than the requested chain holds, the rest is paid on the other chain, to the same address. A contract wallet that does not control the same address on both chains should withdraw only what the requested chain holds.
- **A payout refused after placement.** See F2: a recipient blacklisted after placing an order leaves its chain owing that input until inventory arrives.
- **A pending deposit can delay rebalancing.** A steady stream of small deposits can delay watermark moves. Moves forced by a shortfall still run.
- **Reactive running costs.** Every order and LP request costs the clearing contract Reactive gas. If its balance runs out, nothing new is processed until it is topped up. Traders can still reclaim inputs directly on the hook after the timeout.
- **No owner withdrawal of lREACT or ETH.** The clearing contract's lREACT and each hook's ETH reserve at its callback proxy can be spent only on Reactive fees. The owner has no function that takes them back.
- **Sequencer ordering across batches.** Inside a batch, order position buys nothing. A sequencer that delays or censors an order can still push it into a later batch.

## The public demo signer

The judge demo signs testnet orders server-side with one shared key, behind per-visitor and daily limits. How the key, limits, checks, nonces and the per-click time limit work: [docs/demo-signer.md](demo-signer.md).
