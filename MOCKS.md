# What is real and what is a stand-in

Gemel runs on public testnets with real infrastructure wherever a testnet has it. This page draws the line.

## On-chain

| part | real or stand-in | details |
|---|---|---|
| Reactive Network | **real**: Reactive Lasna testnet | `GemelClearing` is a reactive contract on Lasna. It pays for its reactions in lREACT and subscribes to both hooks, to Circle's CCTP mints into them and to Reactive's Cron. Callbacks go through Reactive's callback proxies on Base Sepolia and Unichain Sepolia. |
| Uniswap v4 | **real**: the official PoolManager on Base Sepolia and Unichain Sepolia | Gemel's pools are ordinary v4 pools whose hook is `GemelHook`. |
| Swap route | **real**: Uniswap's Universal Router on both chains | Orders go in as `V4_SWAP` with `SWAP_EXACT_IN_SINGLE` and `SETTLE_ALL`, on Base Sepolia and on Unichain Sepolia alike. The demo, the CLI and the latency runs all use this route, not `PoolSwapTest`. The route check is recorded in `results/raw/swap-route.json`. |
| USDC | **real**: Circle's testnet USDC | The pool's quote side on both chains is Circle's own testnet USDC. It moves between chains over Circle's CCTP v2 (Fast finality) through Circle's Forwarding Service, which mints on the destination. No relayer of ours runs. Anyone can get it from [faucet.circle.com](https://faucet.circle.com). |
| gETH | **stand-in**: our test token, `GemelToken` | The pool's base side. Each hook can burn it on one chain and mint it on the other. That burn-and-mint is the fast lane that moves base inventory between chains under the clearing contract's control. No ETH bridge between these testnets lets a hook move inventory like that. Supply comes only from those teleports and a seeding mint the owner may use up to `OWNER_MINT_CAP = 1,000` gETH over the token's lifetime. There is no public faucet: testers buy gETH in the pool with testnet USDC. Its price reflects only this pool's own trading. |
| Control pools | **real**: two plain Uniswap v4 pools of the same pair, one per chain, no hook, 0.30% fee | Each holds half of Gemel's reserves at deploy time (`contracts/deployments/control/`). One recorded slice traded on them next to Gemel (`results/control-slice.json`); the demo has no path to trade on them. The typical-flow comparison is the replay against two plain pools (below). |

## Market participants we wrote

These scripts trade so that something can be measured. None of them is part of Gemel, and Gemel's loop needs none of them to run.

- **The latency runner** (`apps/bench/src/latency/`) sends solo orders, timed cross-chain pairs and bursts from the bench key, then traces each one. Every order is a real swap through the route above.
- **The inventory-move run** (`apps/bench/src/moves.ts`) sends netted cross-chain pairs from two test accounts. Custody drifts between the chains while the curve barely moves, and the clearing contract then moves inventory on its own. **The LP round trip** (`apps/bench/src/lp.ts`) and **the negative controls** (`apps/bench/src/safety.ts`) act as an LP and as a trader from the bench key.
- **The slice runner** (`apps/bench/src/control/slice.ts`) sends the same trades to Gemel and to the plain pools from one bench key, then one arbitrage step on the plain pools.
- **The replay's arbitrageur** (`contracts/test/replay/ArbMath.sol`) trades the two control pools back toward each other in the replay.
- **The live demo** at https://gemel-lilac.vercel.app/app signs on the server with one demo key (`GEMEL_DEMO_KEY`), within the caps set by `DEMO_DAILY_CAP`, `DEMO_IP_PER_MIN`, `DEMO_IP_PER_DAY`, `DEMO_RC_FLOOR_LREACT` and `DEMO_DRAIN_MAX_USDC`. Visitors don't sign anything. Their clicks become orders from that key.

## Data

| input | source | how it is used |
|---|---|---|
| Swap tape | **real** Base and Unichain mainnet WETH/USDC swaps: Base's Uniswap v3 and v4 pools and Unichain's v4 pool, all at the 0.05% tier. Fetched from public RPCs into `data/tape-*.json`, with sources, blocks and a hash in `data/tape-*.meta.json`. | The real cross-chain gap (`results/real-gap.json`) is computed on it unscaled. The replay scales every swap and both pools' depth down by the same `scaleDiv`, recorded in `results/replay.json`, so the contracts at the deployed commit can replay it in Foundry. |
| Reference price | **real** Binance ETHUSDT one-second closes, `data/eth-usd-1s-*.json` | The outside market in the batch-interval model (`results/omni-ab.json`). In the replay it marks LP P&L against holding. The headline trader cost is scored against each venue's own start-of-second price instead, since neither venue is arbitraged against the outside market there. |
| Latency | **live** testnet orders on the current deployment | Block timestamps on the order's own chain. Base blocks carry milliseconds, Unichain blocks whole seconds. See [docs/latency.md](docs/latency.md). |

## In the test suite only

Local tests replace the network with stand-ins: `MockSystem` for Reactive's system contract, `MockCallbackProxy` for the callback proxies, `MockTokenMessenger` and `MockUSDC` for CCTP and USDC (`contracts/test/utils`). The in-process loop (`contracts/test/e2e/Loop.t.sol`) runs both hooks and the clearing contract against them. None of these stand-ins is deployed.
