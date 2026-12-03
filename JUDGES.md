# Gemel in five minutes

Six steps. Each one has a link, what to do and what you should see. Nothing needs a wallet or a key.

<!-- gemel:tagline -->
One pool on Base and Unichain, one price every second. Orders fill in a median 2.4 s on Base and 3 s on Unichain, measured over 219 live orders.
<!-- /gemel:tagline -->

## 1. One swap, one full loop

Open **{{LIVE_URL}}/app** and click **Swap on Base**.

What you should see: a small buy goes in on Base Sepolia, and its timeline fills in three transactions, each linked to its explorer:
- the swap on Base, where the hook takes the input and emits `OrderPlaced`;
- the Lasna clearing, `BatchCleared`, from the reactive contract;
- the settle callback on Base that pays the fill.

The fill lands a few seconds after the order. Both hooks then show the same batch price. **Swap on Unichain** runs the same loop on the other chain.

## 2. Both chains, one batch, one price

Click **Burst across both chains**.

What you should see: orders sent on Base and Unichain, timed to reach Reactive in the same block, cleared together. Each batch has one price, recorded on both chains. The app splits the batch into the volume that crossed inside it (netted, no curve trade) and the residual the x·y=k curve took. When the two chains' blocks reach Reactive one block apart, the burst clears as two consecutive batches, each still at one price for both chains.

If you have a minute more, **Empty Base's gETH** sends a Base buy sized to take Base under its inventory watermark. After the fill, the clearing contract moves gETH from Unichain to Base on its own.

## 3. The same swap on two plain pools

Click **Same swap on the plain pools**. This is the control: the same swap on two plain Uniswap v4 pools without a hook, one per chain.

What it shows when it runs: the price gap that opens between the two pools, the arbitrage that closes it, and what that cost their LPs. The live measurement:

<!-- gemel:control-slice -->
_not measured yet_
<!-- /gemel:control-slice -->

While the block above reads _not measured yet_, the plain pools are not deployed and the button says so. The replay against two plain pools on real mainnet swaps stands in for it: see "Cost to traders and LPs" in the [README](README.md#cost-to-traders-and-lps-replayed-on-real-swaps).

## 4. Check the chain yourself, with no keys

```sh
git clone {{REPO_URL}} gemel && cd gemel
pnpm i
pnpm verify:onchain
```

What you should see: a list of checks, each `ok`, `skipped` (with the reason) or `fail`, with explorer links and the run time. It uses public RPCs only and takes seconds. It confirms that:
- the contracts exist;
- each hook accepts callbacks only from this clearing contract;
- the latest batch's price re-derives from its orders and the pool's reserves;
- every fill equals the pricing formula;
- both chains read one price;
- nothing is owed.

You need Node 20 and pnpm, but not Foundry.

## 5. Full loops on-chain

Open **[PROOF.md](PROOF.md)**.

What you should see: complete loops for each path, each with four links: the order on its chain, the Lasna reaction (`OrderSeen`), the Lasna clearing (`BatchCleared`) and the settle callback, plus the time from order to settle. It also lists every contract address, the gETH teleport and the USDC move over CCTP the clearing contract made on its own, an LP round trip (deposit on Base, withdraw on Unichain), and the negative controls (reverts and refunds). `pnpm proof:check` re-reads every one of those receipts and addresses.

## 6. What we claim, and what we don't

Open **[CLAIMS.md](CLAIMS.md)**.

What you should see: one row per public statement, with its evidence tier (`VERIFIED-LIVE`, `REPRODUCIBLE`, `MODELED`), the evidence link and the command that reproduces it. The `NOT-CLAIMED` list closes the page: beating a polling keeper on raw latency, mainnet, sequencer censorship, and the rest.

---

Deeper reading: how it fits together in [docs/architecture.md](docs/architecture.md), latency method and every sample in [docs/latency.md](docs/latency.md), security model and review findings in [docs/security.md](docs/security.md), what is real and what is a test stand-in in [MOCKS.md](MOCKS.md), and the track criteria mapped to evidence in [CHALLENGE_CHECKLIST.md](CHALLENGE_CHECKLIST.md).
