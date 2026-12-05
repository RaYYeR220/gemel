// Adds to results/control-slice.json what the run itself did not record: the discarded pairs' fills and control legs
// (recovered from the control pools' Swap events and the orders' traces), the pilot pairs left out, and the
// disclosures a reader needs. Read-only against the chains: no transaction is sent.
//
//   pnpm --filter @gemel/bench exec tsx src/control/annotate.ts --log <run log> --pilot <pilot json> [--write]
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, type PublicClient } from 'viem';
import {
  CHAINS,
  ControlSliceResult,
  POOL_MANAGER,
  Q96,
  baseIsCurrency0,
  createGemel,
  gapBps,
  loadControl,
  poolManagerSwapEvent,
  priceX96FromSqrt,
  readRpcUrl,
  USDC,
  virtualBaseOf,
  type ChainKey,
} from '@gemel/sdk';
import { costBps } from './slice.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const args = process.argv.slice(2);
const arg = (n: string) => args[args.indexOf(n) + 1];
const KEYS: ChainKey[] = ['base', 'unichain'];

interface Ev { block: bigint; tx: string; in: bigint; out: bigint; sqrt: bigint; usdcIn: boolean }

async function retry<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= 8) throw e;
      await new Promise((r) => setTimeout(r, 3000 * (i + 1)));
    }
  }
}

async function swapsOf(chain: ChainKey, poolId: `0x${string}`, from: bigint): Promise<Ev[]> {
  const c = createPublicClient({ chain: CHAINS[chain], transport: http(readRpcUrl(chain)) }) as PublicClient;
  const head = await c.getBlockNumber();
  const step = chain === 'base' ? 2000n : 1000n;
  const out: Ev[] = [];
  const key = loadControl().chains[chain].poolKey;
  const quoteIsC0 = !baseIsCurrency0(key, USDC[chain]);
  for (let f = from; f <= head; f += step) {
    const logs = await retry(() => c.getLogs({ address: POOL_MANAGER[chain], event: poolManagerSwapEvent[0], args: { id: poolId }, fromBlock: f, toBlock: f + step - 1n > head ? head : f + step - 1n }));
    for (const l of logs) {
      const a0 = BigInt(l.args.amount0!);
      const a1 = BigInt(l.args.amount1!);
      const zeroIn = a0 < 0n;
      out.push({ block: l.blockNumber, tx: l.transactionHash, in: zeroIn ? -a0 : -a1, out: zeroIn ? a1 : a0, sqrt: BigInt(l.args.sqrtPriceX96!), usdcIn: zeroIn === quoteIsC0 });
    }
  }
  return out;
}

const ctl = loadControl();
const flags = Object.fromEntries(KEYS.map((c) => [c, baseIsCurrency0(ctl.chains[c].poolKey, USDC[c])])) as Record<ChainKey, boolean>;
const px = (c: ChainKey, sqrt: bigint) => priceX96FromSqrt(sqrt, flags[c]);
const rawDeploy = (id: number) => JSON.parse(readFileSync(join(root, `contracts/deployments/control/${id}.json`), 'utf8'));
const deploy = { base: rawDeploy(84532), unichain: rawDeploy(1301) };

const res = JSON.parse(readFileSync(join(root, 'results/control-slice.json'), 'utf8'));
const pilot = JSON.parse(readFileSync(arg('--pilot'), 'utf8'));
const log = readFileSync(arg('--log'), 'utf8');
const orders = new Map<number, [bigint, bigint]>();
{
  let pair = -1;
  for (const line of log.split(/\r?\n/)) {
    const m = /^pair (\d+):/.exec(line);
    if (m) pair = Number(m[1]);
    const o = /gemel orders: base #(\d+) unichain #(\d+)/.exec(line);
    if (o) orders.set(pair, [BigInt(o[1]), BigInt(o[2])]);
  }
}

const evs = Object.fromEntries(await Promise.all(KEYS.map(async (c) => [c, await swapsOf(c, ctl.chains[c].poolId, ctl.chains[c].deployBlock)]))) as Record<ChainKey, Ev[]>;
console.log('swap events per pool', evs.base.length, evs.unichain.length);
const pre = (c: ChainKey, i: number) => (i === 0 ? BigInt(deploy[c].sqrtPriceX96) : evs[c][i - 1].sqrt);

/** The control legs of run pair `p`: the pilot pair took events 0 and 1 on each pool. */
function controlOf(p: number) {
  const i = 2 + 2 * p;
  const b = evs.base[i], u = evs.unichain[i];
  const ab = evs.base[i + 1], au = evs.unichain[i + 1];
  if (!b || !u) return null;
  const gapAfter = gapBps(px('base', b.sqrt), px('unichain', u.sqrt));
  const arb = ab && au;
  // arb: buys base on the cheaper pool (pays quote), sells on the richer (receives quote)
  const [buyLeg, sellLeg] = arb ? (ab.usdcIn ? [ab, au] : [au, ab]) : [undefined, undefined];
  return {
    buyBaseOut: b.out, sellBaseIn: u.in, sellQuoteOut: u.out,
    costBps: [costBps('buy', px('base', pre('base', i)), b.in, b.out), costBps('sell', px('unichain', pre('unichain', i)), u.in, u.out)] as [number, number],
    gapBpsAfter: gapAfter,
    arbProfitQuote: arb ? sellLeg!.out - buyLeg!.in : null,
    gapBpsAfterArb: arb ? gapBps(px('base', ab.sqrt), px('unichain', au.sqrt)) : null,
  };
}

// integrity: the events reproduce the recorded control numbers of every kept pair
for (const p of res.pairs) {
  const c = controlOf(p.index)!;
  const same = Math.abs(c.costBps[0] - p.control.costBps[0]) < 0.01 && Math.abs(c.costBps[1] - p.control.costBps[1]) < 0.02 && String(c.arbProfitQuote) === p.control.arb.profitQuote;
  if (!same) throw new Error(`pair ${p.index}: events do not reproduce the recorded control numbers`);
  p.controlSellBaseIn = c.sellBaseIn.toString();
}

const gemel = createGemel();
const traces = new Map<string, Awaited<ReturnType<typeof gemel.traceOrder>>>();
const traceOf = async (c: ChainKey, id: bigint) => {
  const k = `${c}${id}`;
  if (!traces.has(k)) traces.set(k, await retry(() => gemel.traceOrder(c, id)));
  return traces.get(k)!;
};

const discarded = [];
for (const d of res.discarded) {
  const [bid, uid] = orders.get(d.index)!;
  const [tb, tu] = [await traceOf('base', bid), await traceOf('unichain', uid)];
  const buyIn = 300_000n;
  const sellIn = tu.amountIn;
  const ref = (buyIn * Q96) / sellIn;
  const leg = (t: typeof tb, side: 'buy' | 'sell') => ({
    orderId: t.orderId.toString(),
    outcome: t.outcome,
    batchId: t.batch ? t.batch.batchId.toString() : null,
    amountOut: t.amountOut.toString(),
    costBps: t.outcome === 'filled' && t.amountOut > 0n ? costBps(side, ref, t.amountIn, t.amountOut) : null,
  });
  const c = controlOf(d.index);
  discarded.push({
    index: d.index,
    reason: d.reason,
    gemel: { base: leg(tb, 'buy'), uni: leg(tu, 'sell'), buyQuoteIn: buyIn.toString(), sellBaseIn: sellIn.toString() },
    control: c && {
      buyBaseOut: c.buyBaseOut.toString(), sellBaseIn: c.sellBaseIn.toString(), sellQuoteOut: c.sellQuoteOut.toString(),
      costBps: c.costBps, gapBpsAfter: c.gapBpsAfter,
      arbProfitQuote: c.arbProfitQuote === null ? null : c.arbProfitQuote.toString(), gapBpsAfterArb: c.gapBpsAfterArb,
    },
  });
}

// Did a pending order of a discarded pair clear together with pair 7's orders?
const p7 = res.pairs.find((p: { index: number }) => p.index === 7);
const joined: string[] = [];
for (const d of discarded) {
  for (const l of [d.gemel.base, d.gemel.uni]) {
    if (l.batchId && p7 && l.batchId === p7.gemel.batchId && l.orderId !== p7.gemel.base.orderId && l.orderId !== p7.gemel.uni.orderId) joined.push(`order ${l.orderId} cleared in pair 7's batch ${l.batchId}`);
  }
}
console.log('pending orders in pair 7 batch:', joined.length ? joined : 'none');
const pend = discarded.flatMap((d) => [d.gemel.base, d.gemel.uni].filter((l) => l.outcome !== 'filled').map((l) => `${d.index}: order ${l.orderId} ended ${l.outcome} (batch ${l.batchId})`));
console.log(pend);
console.log(discarded.map((d) => [d.index, d.gemel.base.batchId, d.gemel.uni.batchId, d.gemel.base.costBps, d.gemel.uni.costBps, d.control?.costBps]));
console.log('kept batch ids', res.pairs.map((p: { index: number; gemel: { batchId: string } }) => [p.index, p.gemel.batchId]));
if (!args.includes('--write')) process.exit(0);

// ------------------------------------------------------------------ write
const kept = res.pairs as { control: { costBps: [number, number]; arb: { profitQuote: string } } }[];
const first = kept[0].control.costBps, last = kept[kept.length - 1].control.costBps;
const meanCost = (k: typeof kept[number]) => (k.control.costBps[0] + k.control.costBps[1]) / 2;
const vq = (c: ChainKey) => (flags[c] ? (ctl.chains[c].liquidity * BigInt(deploy[c].sqrtPriceX96)) / Q96 : (ctl.chains[c].liquidity * Q96) / BigInt(deploy[c].sqrtPriceX96));
const quotePerPool = vq('base');
const gemelQuote = BigInt(res.inputs.depth.gemelReservesAtStart.quote);
const loss = BigInt(res.summary.lpArbLossQuote);
const perPair = Number(loss) / kept.length;
const lossBps = (perPair / Number(quotePerPool * 2n)) * 1e4;
const sha = execSync('git rev-parse HEAD', { cwd: root }).toString().trim();
const p0 = pilot.pairs[0];
const fmt = (n: number, d = 1) => n.toFixed(d);
const out = {
  ...res,
  gitSha: sha,
  gitDirty: true,
  inputs: {
    ...res.inputs,
    gitShaMeaning: 'base commit; the script was uncommitted at run time',
    annotated: 'discarded-pair detail, pilots, notes and analysis were added afterwards by src/control/annotate.ts from the chains and the run log; no transaction was sent',
    controlPools: Object.fromEntries(KEYS.map((c) => [c, {
      poolId: ctl.chains[c].poolId, record: `contracts/deployments/control/${c === 'base' ? 84532 : 1301}.json`,
      initialSqrtPriceX96: deploy[c].sqrtPriceX96, deployBlock: ctl.chains[c].deployBlock.toString(),
      depthProvenance: 'half of the clearing contract\'s reserves read at deploy time (0.012050585708784287 gETH, 20.937102 USDC in total), price = their ratio',
    }])),
    referenceTiming: {
      gemel: 'clearing-contract status() read at the start of each pair, before the orders were quoted and signed, about 2 to 4 s before they were sent',
      control: 'each control pool\'s slot0 read after the Gemel pair finished, right before the control legs were sent',
    },
  },
  notes: [
    'Best case for Gemel: one trader sent an equal-notional opposite pair. The two orders netted inside the batch (gemelBuyBaseOut equals sellBaseIn to the wei), the curve never moved and no LP fee was charged, so Gemel\'s cost is 0 bps by construction. One-sided flow moves Gemel\'s curve too: in results/replay.json only 2.1% of Gemel\'s volume was matched and the same-fee edge over two plain pools is 0.68 bps (first-swap depth).',
    `Size against depth: 0.3 USDC against about ${fmt(Number(quotePerPool) / 1e6, 2)} USDC of virtual quote per control pool is ${fmt((3e5 / Number(quotePerPool)) * 100)}% of each pool, and ${fmt((3e5 / Number(gemelQuote)) * 100)}% of Gemel's ${fmt(Number(gemelQuote) / 1e6, 2)} USDC. The control cost of about ${fmt((first[0] + first[1]) / 2, 0)} bps is about 30 bps of fee plus about ${fmt((first[0] + first[1]) / 2 - 30, 0)} bps of price impact; the ${fmt(res.summary.controlGapBpsMean, 0)} bps gap after a pair has the same cause (two legs moving two thin pools in opposite directions). A trade a tenth the size would show a far smaller control cost and gap.`,
    `Selection: a pair is kept only when both Gemel legs cleared together (same batch and price on both hooks). With the Unichain send at a second boundary + 50 ms and Base 700 ms later, ${res.pairs.length} of ${res.pairs.length + res.discarded.length} pairs co-cleared. The discarded pairs are listed with their own Gemel fills and costs and their control legs (control costs are the same size as in kept pairs, so dropping them does not change the control numbers). Pairs 0, 1 and 6 split across two batches: each leg then traded against the curve alone, the first paying fee plus about 140 bps of impact and the second getting the moved mid back, so the pair's legs sum to about two fees. Pair 8 was dropped at run time because one order had not yet been seen filled; a later trace shows both orders filled in batch 225 at 0 bps, so it would have qualified (6 kept); it stays out as recorded, a conservative choice.`,
    `Target ${8} kept pairs, ${res.pairs.length} kept: not met. The run stopped on the lREACT budget (about 1.5 lREACT for the whole slice including pilots).`,
    `Loss to the arbitrage step (before fees earned on the trader's swaps): the arbitrageur kept ${fmt(perPair / 1e6, 4)} USDC per pair, about ${fmt(lossBps, 1)} bps of the two pools' combined quote-side reserves (${fmt(Number(quotePerPool * 2n) / 1e6, 2)} USDC). Gemel's equivalent is zero only because this pair netted, not in general.`,
    `The pairs are not independent: the pools were never reset between pairs, and the control cost drifts from ${fmt(meanCost(kept[0]), 2)} to ${fmt(meanCost(kept[kept.length - 1]), 2)} bps (mean of the two legs) from the first kept pair to the last.`,
    joined.length === 0
      ? 'No order left pending by a discarded pair cleared in a kept pair\'s batch: the traces of every discarded order show batches different from the kept pairs\'.'
      : `WARNING: ${joined.join('; ')}`,
    'Cost is measured against each venue\'s own mid before sending and includes the fee; the Gemel mid is the clearing contract\'s reserve ratio, the control mid is the pool\'s own price.',
  ],
  targetKept: 8,
  keptMet: res.pairs.length >= 8,
  stoppedBecause: `lREACT budget (${res.inputs.lREACT.spentWei} of ${res.inputs.lREACTBudgetWei} wei spent when the run stopped before pair 9 of 10 requested)`,
  pilots: [
    { label: 'pilot A', gemelOrders: { base: '180', unichain: '172' }, excludedBecause: 'a read on a trailing node failed after the Gemel pair, before any control leg; no control swap was sent' },
    {
      label: 'pilot B', gemelOrders: { base: '181', unichain: '173' }, excludedBecause: 'run before the recorded slice to measure lREACT per order; on the same pools, so its control legs are the first swaps in the pools\' history',
      kept: true, gemelCostBps: p0.gemel.costBps, controlCostBps: p0.control.costBps, controlGapBpsAfter: p0.control.gapBpsAfter, arbProfitQuote: p0.control.arb.profitQuote, controlBuyTx: p0.control.baseTx, controlSellTx: p0.control.uniTx,
    },
  ],
  analysis: {
    controlVirtualQuotePerPoolRaw: quotePerPool.toString(),
    gemelQuoteReserveRaw: gemelQuote.toString(),
    tradeShareOfControlPoolPct: (3e5 / Number(quotePerPool)) * 100,
    tradeShareOfGemelPct: (3e5 / Number(gemelQuote)) * 100,
    controlCostSplitBps: { fee: 30, priceImpactApprox: (first[0] + first[1]) / 2 - 30 },
    controlCostDriftBps: { firstKeptPairLegs: first, lastKeptPairLegs: last },
    lpLoss: { definition: 'arbitrage step only, before fees earned on the trader\'s swaps', perPairQuoteRaw: perPair, bpsOfCombinedQuoteReserves: lossBps },
    replayReference: { file: 'results/replay.json', nettedShareOfGemelVolumePct: 2.1, sameFeeEdgeBpsFirstSwapDepth: 0.68 },
  },
  discarded,
};
const parsed = ControlSliceResult.parse(out);
writeFileSync(join(root, 'results/control-slice.json'), JSON.stringify(parsed, null, 2) + '\n');
console.log('annotated');
