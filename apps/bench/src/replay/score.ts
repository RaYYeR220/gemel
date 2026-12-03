import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PricesFile,
  RealGapResult,
  ReplayInput,
  ReplayLedger,
  ReplayResult,
  clear,
  type CostStats,
  type ReplayControlWin,
  type ReplayCow,
  type ReplayGap,
  type ReplayLp,
  type ReplayScenario,
  type ReplaySplit,
} from '@gemel/sdk';
import { MIN_BUY_IN, MIN_SELL_IN, priceIndex, repoRoot, sha256, type PriceRow } from './prepare.ts';

/**
 * Scores the replay ledgers. Prices are USD per ETH as floats; every amount comes in as a raw integer string.
 *
 * - Cost against each venue's own price at the start of the second the order was placed in (headline): Gemel's
 *   pool price before that second's batch, and each control pool's price before that second's first trade on its
 *   chain. Signed against the trader (a buy filled at 101 against 100 costs +100 bps); volume-weighted mean (USD
 *   notional at the reference), median and p90 over the orders Gemel filled. Fee and price impact only.
 * - Cost against the 1 s reference close of the placement second (footnote): neither venue is arbitraged against
 *   the outside market in the replay, so this is mostly each venue's drift from the reference.
 * - LP P&L against holding the starting reserves, both marked at the last reference price of the window; the
 *   control LP's figure includes its fees (the position is taken out at the end).
 * - Cross-chain gap: |ln(P_base / P_uni)| of a control's two pools, time-weighted over the window.
 * - Gemel at the control's 0.05% fee is MODELED: the same batches cleared with the exact clearing formula
 *   (`clear`, the bit-exact port of BatchMath), checked to reproduce the contracts' replay at 0.30% to the unit.
 */

const Q96 = 2 ** 96;

export interface Pair {
  base: bigint;
  quote: bigint;
}

const pair = (p: { base: string; quote: string }): Pair => ({ base: BigInt(p.base), quote: BigInt(p.quote) });
const sum = (ps: Pair[]): Pair => ps.reduce((a, b) => ({ base: a.base + b.base, quote: a.quote + b.quote }));

/** USD per ETH an order traded at. */
export function execPrice(side: 'buy' | 'sell', amountIn: bigint, amountOut: bigint): number {
  return side === 'buy'
    ? Number(amountIn) / 1e6 / (Number(amountOut) / 1e18)
    : Number(amountOut) / 1e6 / (Number(amountIn) / 1e18);
}

/** Signed cost against the trader, bps: positive when the trade went worse than `ref`. */
export function costBps(side: 'buy' | 'sell', exec: number, ref: number): number {
  return side === 'buy' ? (exec / ref - 1) * 1e4 : (1 - exec / ref) * 1e4;
}

/** USD per ETH of a pool price √P·2^96 in raw quote (6 dp) per raw base (18 dp). */
export function priceOfSqrt(sqrtPriceX96: bigint): number {
  const s = Number(sqrtPriceX96) / Q96;
  return s * s * 1e12;
}

/** USD per ETH of reserves. */
export function priceOfReserves(base: bigint, quote: bigint): number {
  return Number(quote) / 1e6 / (Number(base) / 1e18);
}

/** Value in USD of reserves at a price. */
export function valueUsd(p: Pair, price: number): number {
  return (Number(p.base) / 1e18) * price + Number(p.quote) / 1e6;
}

/** Linear-interpolation quantile of unsorted values. */
export function quantile(xs: readonly number[], q: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** Volume-weighted mean, median and p90 of per-order costs. */
export function costStats(rows: readonly { cost: number; w: number }[]): CostStats {
  if (rows.length === 0) return { n: 0, mean: 0, median: 0, p90: 0 };
  let sw = 0;
  let swc = 0;
  for (const r of rows) {
    sw += r.w;
    swc += r.w * r.cost;
  }
  const costs = rows.map((r) => r.cost);
  return { n: rows.length, mean: swc / sw, median: quantile(costs, 0.5), p90: quantile(costs, 0.9) };
}

/** (end − hold) / hold in bps, both valued at `price`. */
export function pnlVsHoldBps(hold: Pair, end: Pair, price: number): number {
  const h = valueUsd(hold, price);
  return ((valueUsd(end, price) - h) / h) * 1e4;
}

/**
 * Time-weighted statistics of a piecewise-constant series over [fromSec, toSec): `start` holds from fromSec until
 * the first point, each point holds from its second until the next (a later point at the same second replaces an
 * earlier one).
 */
export function timeWeighted(
  points: readonly { sec: number; v: number }[],
  fromSec: number,
  toSec: number,
  start = 0,
): { mean: number; p95: number; max: number } {
  const segs: { v: number; d: number }[] = [];
  let cur = start;
  let at = fromSec;
  for (const p of points) {
    const sec = Math.min(Math.max(p.sec, fromSec), toSec);
    if (sec < at) throw new Error('timeWeighted: points out of order');
    if (sec > at) segs.push({ v: cur, d: sec - at });
    cur = p.v;
    at = sec;
  }
  if (toSec > at) segs.push({ v: cur, d: toSec - at });
  const total = segs.reduce((a, s) => a + s.d, 0);
  if (total === 0) return { mean: 0, p95: 0, max: 0 };
  const mean = segs.reduce((a, s) => a + s.v * s.d, 0) / total;
  const sorted = [...segs].sort((a, b) => a.v - b.v);
  let acc = 0;
  let p95 = sorted[sorted.length - 1].v;
  for (const s of sorted) {
    acc += s.d;
    if (acc >= 0.95 * total) {
      p95 = s.v;
      break;
    }
  }
  return { mean, p95, max: Math.max(...segs.map((s) => s.v)) };
}

/** Gap between two pools in bps of log price: |ln(P0/P1)| = 2·|ln(√P0/√P1)|. */
export function gapBps(sqrt0: bigint, sqrt1: bigint): number {
  return Math.abs(2 * Math.log(Number(sqrt0) / Number(sqrt1))) * 1e4;
}

type Ledger = ReplayLedger;
type Order = Ledger['orders'][number];

function asRows(prices: PricesFile | readonly PriceRow[]): readonly PriceRow[] {
  return Array.isArray(prices) ? (prices as readonly PriceRow[]) : (prices as PricesFile).rows;
}

/** The last reference price at or before `sec`. */
function lastPriceAtOrBefore(rows: readonly PriceRow[], sec: number): number {
  let best: PriceRow | undefined;
  for (const r of rows) if (r[0] <= sec && (!best || r[0] > best[0])) best = r;
  if (!best) throw new Error(`no reference price at or before ${sec}`);
  return best[1] / 1e8;
}

// ---------------------------------------------------------------- Gemel: the batches, replayed or modeled

export interface GemelRun {
  source: 'contracts' | 'modeled';
  feePips: number;
  /** What each order received (0 for orders Gemel did not fill). */
  out: bigint[];
  /** Gemel's price (USD per ETH) at the start of a second: after every batch filled at or before it. */
  midAt: (sec: number) => number;
  start: Pair;
  end: Pair;
  /** Per batch: quote in from buys, base in from sells, the batch price (raw quote per raw base). */
  batches: { sec: number; buyQuoteIn: bigint; sellBaseIn: bigint; price: number }[];
}

/**
 * Gemel's batches (the orders filled in the same block) cleared again at `feePips` from the starting reserves with
 * the exact clearing formula. At the contracts' own fee this reproduces the ledger to the unit (checked by
 * `gemelRun`); at another fee it is a model.
 */
export function modelGemel(ledger: Ledger, feePips: number): GemelRun {
  const groups = new Map<number, number[]>();
  ledger.orders.forEach((o, i) => {
    if (o.gemel.outcome !== 'filled' || o.gemel.filledSec === null) return;
    const g = groups.get(o.gemel.filledSec) ?? [];
    g.push(i);
    groups.set(o.gemel.filledSec, g);
  });
  const start = pair(ledger.gemel.start);
  let rb = start.base;
  let rq = start.quote;
  const out = ledger.orders.map(() => 0n);
  const after: { sec: number; price: number }[] = [];
  const batches: GemelRun['batches'] = [];
  for (const sec of [...groups.keys()].sort((a, b) => a - b)) {
    const ids = groups.get(sec)!;
    const c = clear(
      ids.map((i) => ({ isBuy: ledger.orders[i].side === 'buy', amountIn: BigInt(ledger.orders[i].amountIn), minOut: 0n })),
      rb,
      rq,
      feePips,
    );
    ids.forEach((i, j) => (out[i] = c.amountOut[j]));
    rb += c.ammBaseDelta;
    rq += c.ammQuoteDelta;
    after.push({ sec, price: priceOfReserves(rb, rq) });
    batches.push({ sec, buyQuoteIn: c.buyQuoteIn, sellBaseIn: c.sellBaseIn, price: Number(c.priceX96) / Q96 });
  }
  const p0 = priceOfReserves(start.base, start.quote);
  const midAt = (sec: number) => {
    let lo = 0;
    let hi = after.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (after[mid].sec <= sec) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? p0 : after[lo - 1].price;
  };
  return { source: 'modeled', feePips, out, midAt, start, end: { base: rb, quote: rq }, batches };
}

/** The contracts' run, read through the model at the contracts' fee; throws unless it matches the ledger exactly. */
export function gemelRun(ledger: Ledger): GemelRun {
  const m = modelGemel(ledger, ledger.gemel.feePips);
  ledger.orders.forEach((o, i) => {
    if (m.out[i] !== BigInt(o.gemel.amountOut)) {
      throw new Error(`${ledger.depth}: order ${i} filled ${o.gemel.amountOut} on the contracts, the formula gives ${m.out[i]}`);
    }
  });
  const end = pair(ledger.gemel.end);
  if (m.end.base !== end.base || m.end.quote !== end.quote) throw new Error(`${ledger.depth}: Gemel's end reserves differ from the formula`);
  return { ...m, source: 'contracts' };
}

/** Matched volume of Gemel's batches and the fee a pool charging every order would have taken on it. */
export function cowOf(run: GemelRun, tvlUsd: number): ReplayCow {
  let matched = 0;
  let total = 0;
  for (const b of run.batches) {
    const buy = Number(b.buyQuoteIn) / 1e6;
    const sell = (Number(b.sellBaseIn) * b.price) / 1e6;
    matched += 2 * Math.min(buy, sell);
    total += buy + sell;
  }
  const forgone = (matched * run.feePips) / 1e6;
  return {
    matchedVolumeShare: total > 0 ? matched / total : 0,
    matchedVolumeUsd: matched,
    totalVolumeUsd: total,
    lpFeeForgoneUsd: forgone,
    lpFeeForgoneBpsOfTvl: tvlUsd > 0 ? (forgone / tvlUsd) * 1e4 : 0,
  };
}

// ---------------------------------------------------------------- one comparison

export interface Comparison {
  costVsOwnMid: { gemel: CostStats; control: CostStats };
  /** The control against each trade's own pre-trade pool price (the per-trade definition). */
  controlVsPreTrade: CostStats;
  vsRef: { gemel: CostStats; control: CostStats };
  byChain: { gemel: CostStats; control: CostStats }[];
  waits: number[];
  lp: ReplayLp;
  gap: ReplayGap;
  cow: ReplayCow;
  arbs: number;
}

/** Gemel's `run` against control `v` of the ledger. */
export function compare(ledger: Ledger, run: GemelRun, v: number, prices: PricesFile | readonly PriceRow[]): Comparison {
  const rows = asRows(prices);
  const ref = priceIndex(rows);
  // Each control pool's price at the start of a second: before that second's first trade on its chain.
  const startMid = new Map<string, number>();
  for (const o of ledger.orders) {
    const k = `${o.placedSec}:${o.chain}`;
    if (!startMid.has(k)) startMid.set(k, priceOfSqrt(BigInt(o.control.preSqrtPriceX96[v])));
  }
  type Row = { cost: number; w: number };
  const mk = () => ({ gemel: [] as Row[], control: [] as Row[] });
  const vsRef = mk();
  const vsMid = mk();
  const preTrade: Row[] = [];
  const byChain = [mk(), mk()];
  const waits: number[] = [];
  ledger.orders.forEach((o: Order, i) => {
    if (o.gemel.outcome !== 'filled') return;
    const amountIn = BigInt(o.amountIn);
    const r = ref(o.placedSec);
    const w = o.side === 'buy' ? Number(amountIn) / 1e6 : (Number(amountIn) / 1e18) * r;
    const gExec = execPrice(o.side, amountIn, run.out[i]);
    const cExec = execPrice(o.side, amountIn, BigInt(o.control.amountOut[v]));
    const g = { cost: costBps(o.side, gExec, r), w };
    const c = { cost: costBps(o.side, cExec, r), w };
    vsRef.gemel.push(g);
    vsRef.control.push(c);
    byChain[o.chain].gemel.push(g);
    byChain[o.chain].control.push(c);
    vsMid.gemel.push({ cost: costBps(o.side, gExec, run.midAt(o.placedSec)), w });
    vsMid.control.push({ cost: costBps(o.side, cExec, startMid.get(`${o.placedSec}:${o.chain}`)!), w });
    preTrade.push({ cost: costBps(o.side, cExec, priceOfSqrt(BigInt(o.control.preSqrtPriceX96[v]))), w });
    waits.push((o.gemel.filledSec as number) - o.placedSec);
  });
  const stats = (x: { gemel: Row[]; control: Row[] }) => ({ gemel: costStats(x.gemel), control: costStats(x.control) });

  const lastPrice = lastPriceAtOrBefore(rows, ledger.window.toSec - 1);
  const ctl = ledger.controls[v];
  const ctlHold = sum(ctl.deposited.map(pair));
  const ctlEnd = sum(ctl.withdrawn.map(pair));
  let arbProfit = 0n;
  let arbs = 0;
  for (const a of ledger.arbs) {
    if (a.control !== v) continue;
    arbProfit += BigInt(a.quoteOut) - BigInt(a.quoteIn);
    arbs++;
  }
  const profitUsd = Number(arbProfit) / 1e6;
  const lp: ReplayLp = {
    gemelPnlVsHoldBps: pnlVsHoldBps(run.start, run.end, lastPrice),
    controlPnlVsHoldBps: pnlVsHoldBps(ctlHold, ctlEnd, lastPrice),
    controlArbProfitQuote: profitUsd,
    controlArbLossBpsOfTvl: (profitUsd / valueUsd(ctlHold, lastPrice)) * 1e4,
    gemelArbProfitQuote: 0,
  };
  const g = gapOf(ledger, v);
  return {
    costVsOwnMid: stats(vsMid),
    controlVsPreTrade: costStats(preTrade),
    vsRef: stats(vsRef),
    byChain: byChain.map(stats),
    waits,
    lp,
    gap: { controlTwBps: g.mean, controlP95Bps: g.p95, controlMaxBps: g.max, gemelBps: 0, gemelStructural: true },
    cow: cowOf(run, valueUsd(run.start, lastPrice)),
    arbs,
  };
}

/** Time-weighted gap between control `v`'s two pools over the window. */
export function gapOf(ledger: Ledger, v: number) {
  const pts = ledger.reserves.map((r) => ({
    sec: r.sec,
    v: gapBps(BigInt(r.controlSqrtPriceX96[v][0]), BigInt(r.controlSqrtPriceX96[v][1])),
  }));
  return timeWeighted(pts, ledger.window.fromSec, ledger.window.toSec, 0);
}

export function controlIndex(ledger: Ledger, split: ReplaySplit, feePips: number, splits: Map<string, ReplaySplit>): number {
  const v = ledger.controls.findIndex((c) => c.feePips === feePips && splits.get(c.label) === split);
  if (v < 0) throw new Error(`${ledger.depth}: no ${split} control at ${feePips} pips`);
  return v;
}

/** Every comparison of one ledger: both fee tiers (Gemel replayed at its own fee, modeled at the other) × both splits. */
export function scenariosOf(
  ledger: Ledger,
  prices: PricesFile | readonly PriceRow[],
  controls: { label: string; split: ReplaySplit; baseShare: number }[],
): { rows: ReplayScenario[]; comparisons: Comparison[] } {
  const splits = new Map(controls.map((c) => [c.label, c.split]));
  const shares = new Map(controls.map((c) => [c.label, c.baseShare]));
  const contracts = gemelRun(ledger);
  const fees = [...new Set(ledger.controls.map((c) => c.feePips))].sort((a, b) => b - a);
  const rows: ReplayScenario[] = [];
  const comparisons: Comparison[] = [];
  for (const fee of fees) {
    const run = fee === ledger.gemel.feePips ? contracts : modelGemel(ledger, fee);
    for (const split of ['even', 'depth'] as const) {
      const v = controlIndex(ledger, split, fee, splits);
      const c = compare(ledger, run, v, prices);
      comparisons.push(c);
      rows.push({
        depth: ledger.depth,
        feePips: fee,
        gemelSource: run.source,
        control: { label: ledger.controls[v].label, split, baseShare: shares.get(ledger.controls[v].label)!, feePips: fee },
        costVsOwnMidBps: c.costVsOwnMid,
        controlCostVsPreTradeBps: c.controlVsPreTrade,
        traderCostBps: c.vsRef,
        lp: c.lp,
        gap: c.gap,
        cow: c.cow,
        controlArbs: c.arbs,
      });
    }
  }
  return { rows, comparisons };
}

/** Every statistic on which the control did better than Gemel. */
export function controlWins(rows: readonly ReplayScenario[]): ReplayControlWin[] {
  const out: ReplayControlWin[] = [];
  for (const r of rows) {
    const push = (metric: string, gemel: number, control: number) =>
      out.push({ depth: r.depth, feePips: r.feePips, split: r.control.split, metric, gemel, control });
    for (const [name, s] of [['costVsOwnMid', r.costVsOwnMidBps], ['costVsReference', r.traderCostBps]] as const) {
      for (const k of ['mean', 'median', 'p90'] as const) {
        if (s.control[k] < s.gemel[k]) push(`${name}.${k}`, s.gemel[k], s.control[k]);
      }
    }
    if (r.lp.controlPnlVsHoldBps > r.lp.gemelPnlVsHoldBps) push('lpPnlVsHold', r.lp.gemelPnlVsHoldBps, r.lp.controlPnlVsHoldBps);
  }
  return out;
}

// ---------------------------------------------------------------- the result

export interface ScoreInput {
  /** Ledgers by depth level, the pinned one first. */
  ledgers: Ledger[];
  prices: PricesFile | readonly PriceRow[];
  controls: { label: string; split: ReplaySplit; baseShare: number }[];
  dropped?: { n: number; volumeShare: number };
  /** The real pools' time-weighted gap over the window, bps. */
  realGapBps?: number;
  generatedAt?: string;
  gitSha?: string;
  inputs?: Record<string, unknown>;
}

const f2 = (v: number) => v.toFixed(2);
const METRIC_NAMES: Record<string, string> = {
  'costVsOwnMid.mean': 'mean cost vs own price',
  'costVsOwnMid.median': 'median cost vs own price',
  'costVsOwnMid.p90': 'p90 cost vs own price',
  'costVsReference.mean': 'mean cost vs reference',
  'costVsReference.median': 'median cost vs reference',
  'costVsReference.p90': 'p90 cost vs reference',
  lpPnlVsHold: 'LP P&L vs hold',
};
const pct = (v: number) => (v * 100).toFixed(1);

/** The headline: the pinned depth, Gemel's own 0.30% fee, against two pools split like the real ones. */
export const HEADLINE = { feePips: 3000, split: 'depth' as ReplaySplit };

export function score(s: ScoreInput): ReplayResult {
  const all = s.ledgers.map((l) => scenariosOf(l, s.prices, s.controls));
  const rows = all.flatMap((a) => a.rows);
  const head = s.ledgers[0];
  const hi = all[0].rows.findIndex((r) => r.feePips === HEADLINE.feePips && r.control.split === HEADLINE.split);
  if (hi < 0) throw new Error('no headline scenario');
  const h = all[0].rows[hi];
  const hc = all[0].comparisons[hi];
  const even = all[0].rows.find((r) => r.feePips === HEADLINE.feePips && r.control.split === 'even')!;
  const start = pair(head.gemel.start);
  const filled = head.orders.filter((o) => o.gemel.outcome === 'filled').length;
  const refunded = head.orders.filter((o) => o.gemel.outcome === 'refunded' || o.gemel.outcome === 'reclaimed').length;
  const pending = head.orders.filter((o) => o.gemel.outcome === 'pending').length;
  const gapStats = (r: ReplayScenario) => ({ twBps: r.gap.controlTwBps, p95Bps: r.gap.controlP95Bps, maxBps: r.gap.controlMaxBps });
  const wins = controlWins(rows);
  const latency = {
    mean: hc.waits.length ? hc.waits.reduce((a, b) => a + b, 0) / hc.waits.length : 0,
    p50: quantile(hc.waits, 0.5),
    p95: quantile(hc.waits, 0.95),
    max: hc.waits.length ? Math.max(...hc.waits) : 0,
  };
  return ReplayResult.parse({
    schema: 'gemel.replay/1',
    generatedAt: s.generatedAt ?? new Date(0).toISOString(),
    gitSha: s.gitSha ?? 'unknown',
    inputs: s.inputs ?? {},
    window: head.window,
    scaleDiv: head.scaleDiv,
    depth: {
      label: head.depth,
      units: `full-range-equivalent virtual reserves at 1/${head.scaleDiv} scale`,
      gemelBaseEth: Number(start.base) / 1e18,
      gemelQuoteUsd: Number(start.quote) / 1e6,
    },
    control: h.control,
    n: {
      replayed: head.orders.length,
      dropped: s.dropped?.n ?? 0,
      droppedVolumeShare: s.dropped?.volumeShare ?? 0,
      gemelFilled: filled,
      gemelRefunded: refunded,
      gemelPending: pending,
      gemelWaitedOverOneBatch: hc.waits.filter((w) => w > 1).length,
      gemelBatches: head.gemel.batches,
      gemelInventoryMoves: head.gemel.inventoryMoves,
      controlArbs: h.controlArbs,
    },
    costVsOwnMidBps: h.costVsOwnMidBps,
    traderCostBps: { ...h.traderCostBps, byChain: { base: hc.byChain[0], unichain: hc.byChain[1] } },
    latencyBlocks: { gemel: latency, control: 0 },
    lp: h.lp,
    gap: { ...h.gap, bySplit: { even: gapStats(even), depth: gapStats(h) } },
    cow: h.cow,
    scenarios: rows,
    controlWins: wins,
    claims: claims(s, rows, h, latency, wins),
    definitions: definitions(head.scaleDiv),
    notes: notes(head.orders.length, s.dropped ?? { n: 0, volumeShare: 0 }, head.scaleDiv),
  });
}

function pick(rows: readonly ReplayScenario[], depth: string, feePips: number, split: ReplaySplit): ReplayScenario | undefined {
  return rows.find((r) => r.depth === depth && r.feePips === feePips && r.control.split === split);
}

/** Same-fee edge, control minus Gemel, both against the start-of-second price; positive: Gemel cheaper. */
const edgeOf = (r: ReplayScenario) => r.costVsOwnMidBps.control.mean - r.costVsOwnMidBps.gemel.mean;
/** The same edge with the control priced from each trade's own pre-trade price instead. */
const edgePreTradeOf = (r: ReplayScenario) => r.controlCostVsPreTradeBps.mean - r.costVsOwnMidBps.gemel.mean;
/** The depth levels where both definitions put Gemel ahead, in words. */
const tierRobust = (rows: readonly ReplayScenario[]) => {
  const d = rows.filter((r) => edgeOf(r) > 0 && edgePreTradeOf(r) > 0).map((r) => r.depth);
  return d.length ? `${d.join(' and ')} level${d.length > 1 ? 's' : ''}` : 'no level';
};

/**
 * The same-fee edges in words: a level counts as a Gemel edge only when both mid definitions agree; a level where
 * they disagree is reported as definition-sensitive with both numbers, and one where both favour the control as such.
 */
export function sameFeeEdges(rows: readonly ReplayScenario[]): string {
  const robust = rows.filter((r) => edgeOf(r) > 0 && edgePreTradeOf(r) > 0);
  const control = rows.filter((r) => edgeOf(r) <= 0 && edgePreTradeOf(r) <= 0);
  const sensitive = rows.filter((r) => !robust.includes(r) && !control.includes(r));
  const parts: string[] = [];
  if (robust.length) {
    parts.push(`Gemel was cheaper by ${robust.map((r) => `${f2(edgeOf(r))} bps at the ${r.depth} level`).join(' and ')}.`);
  }
  for (const r of sensitive) {
    parts.push(
      `At the ${r.depth} level the edge is definition-sensitive: ${f2(edgeOf(r))} bps against the start-of-second ` +
        `price, ${f2(edgePreTradeOf(r))} bps against each control trade's own pre-trade price.`,
    );
  }
  for (const r of control) {
    parts.push(`At the ${r.depth} level the control was cheaper: ${f2(-edgeOf(r))} bps against the start-of-second price.`);
  }
  return parts.join(' ');
}

/** The result in words. Every number comes from the scenarios above. */
function claims(
  s: ScoreInput,
  rows: readonly ReplayScenario[],
  h: ReplayScenario,
  latency: { mean: number; max: number },
  wins: readonly ReplayControlWin[],
): Record<string, string> {
  const depths = s.ledgers.map((l) => l.depth);
  const at = (fee: number, split: ReplaySplit) => depths.map((d) => pick(rows, d, fee, split)).filter((r): r is ReplayScenario => !!r);
  const sameFee = at(3000, 'depth');
  const share = Math.round(h.control.baseShare * 100);
  const realFee = pick(rows, h.depth, 500, h.control.split);
  const feeGap = realFee ? h.costVsOwnMidBps.gemel.mean - realFee.costVsOwnMidBps.control.mean : NaN;
  const edgeText = sameFeeEdges(sameFee);
  const tier5 = at(500, h.control.split);
  const tier5Text = tier5.length
    ? `At the real pools' 0.05% tier the same-fee edge (control minus Gemel, start-of-second price) is ` +
      `${tier5.map((r) => f2(edgeOf(r))).join(' / ')} bps (${tier5.map((r) => r.depth).join(' / ')} depth; ` +
      `${realFee ? `${f2(realFee.costVsOwnMidBps.gemel.mean)} vs ${f2(realFee.costVsOwnMidBps.control.mean)} bps at ${h.depth}` : ''}) ` +
      `and ${tier5.map((r) => f2(edgePreTradeOf(r))).join(' / ')} bps against each control trade's own pre-trade price, ` +
      `so it holds under both definitions only at the ${tierRobust(tier5)}; Gemel's side is MODELED with the exact ` +
      `clearing formula, not replayed on the contracts.`
    : '';
  const at30 = wins.filter((w) => w.feePips === 3000);
  const compared = rows.filter((r) => r.feePips === 3000).length * 7;
  const examples = [...at30]
    .sort((a, b) => Math.abs(b.control - b.gemel) - Math.abs(a.control - a.gemel))
    .slice(0, 4)
    .map((w) => {
      const d = w.metric === 'lpPnlVsHold' ? 3 : 2;
      return `${METRIC_NAMES[w.metric] ?? w.metric} at ${w.depth} depth, ${w.split} split: control ${w.control.toFixed(d)} vs Gemel ${w.gemel.toFixed(d)} bps`;
    })
    .join('; ');
  const traderCost =
    `Same 0.30% fee, replayed on the contracts: against each venue's own price at the start of the second, Gemel ` +
    `cost traders ${f2(h.costVsOwnMidBps.gemel.mean)} bps and two pools split ${share}/${100 - share} like the real ones ` +
    `${f2(h.costVsOwnMidBps.control.mean)} bps (volume-weighted mean, ${h.depth} depth). ${edgeText} The difference ` +
    `comes from netting opposite flow inside a batch (${pct(h.cow.matchedVolumeShare)}% of Gemel's volume was matched) ` +
    `and, as depth thins, from every order meeting the whole pool instead of its own chain's share of it. ${tier5Text} ` +
    `The control did better on ${at30.length} of the ${compared} statistics compared at 0.30%${examples ? `, the largest: ${examples}` : ''}. ` +
    `Fee caveat: today's real Base and Unichain WETH/USDC pools charge 0.05%; on fees alone a trader there pays ` +
    `~${f2(feeGap)} bps less than on Gemel at 0.30% (replayed 0.05% control ` +
    `${realFee ? f2(realFee.costVsOwnMidBps.control.mean) : 'n/a'} bps). Nothing here says Gemel at 0.30% is cheaper ` +
    `than today's real pools.`;
  const lpLess = h.lp.gemelPnlVsHoldBps < h.lp.controlPnlVsHoldBps;
  const lp =
    `${lpLess ? 'Gemel LPs earned slightly less' : 'Gemel LPs earned more'}: ${h.lp.gemelPnlVsHoldBps.toFixed(3)} vs ` +
    `${h.lp.controlPnlVsHoldBps.toFixed(3)} bps against holding over the three hours (${h.depth} depth, 0.30%, ` +
    `${share}/${100 - share} control). What traders save on netted flow is fee LPs don't collect: ` +
    `${h.cow.lpFeeForgoneUsd.toFixed(2)} USDC at replay scale (${h.cow.lpFeeForgoneBpsOfTvl.toFixed(3)} bps of the pool). ` +
    `Across depths at 0.30%: Gemel ${sameFee.map((r) => r.lp.gemelPnlVsHoldBps.toFixed(3)).join(' / ')} vs control ` +
    `${sameFee.map((r) => r.lp.controlPnlVsHoldBps.toFixed(3)).join(' / ')} bps.`;
  const evenRows = at(3000, 'even');
  const gap =
    `Gemel quotes one price on both chains by construction. The control pools, arbitraged only against each other, ` +
    `averaged ${sameFee.map((r) => f2(r.gap.controlTwBps)).join(' / ')} bps apart split ${share}/${100 - share} and ` +
    `${evenRows.map((r) => f2(r.gap.controlTwBps)).join(' / ')} bps split evenly (0.30%; ${depths.join(' / ')} depth)` +
    `${s.realGapBps !== undefined ? `; the real Base and Unichain pools (0.05%, real arbitrage) were ${f2(s.realGapBps)} bps apart over the same window` : ''}. ` +
    `The control's gap comes from this setup (no outside arbitrage, a 0.30% band) and is context, not a measured win.`;
  const arbitrage =
    `The cross-chain arbitrageur took ${sameFee.map((r) => r.lp.controlArbLossBpsOfTvl.toFixed(3)).join(' / ')} bps ` +
    `of control TVL over the three hours split ${share}/${100 - share}, and ` +
    `${evenRows.map((r) => r.lp.controlArbLossBpsOfTvl.toFixed(3)).join(' / ')} bps split evenly (0.30%; ` +
    `${depths.join(' / ')} depth). Gemel has no cross-chain gap to take.`;
  const lat =
    `In the replay's clock (one tape second per Reactive block) a Gemel order fills one block after it is placed ` +
    `(mean ${latency.mean.toFixed(3)}, max ${latency.max}); a plain pool fills in the same block. This is replay-clock ` +
    `latency, not live latency.`;
  return { traderCost, lp, gap, arbitrage, latency: lat };
}

/** What the replay left out, in words. */
export function notes(replayed: number, dropped: { n: number; volumeShare: number }, scaleDiv: number): string[] {
  const total = replayed + dropped.n;
  const minBuy = Number(MIN_BUY_IN) / 1e6;
  const minSell = Number(MIN_SELL_IN) / 1e18;
  return [
    `${dropped.n.toLocaleString('en-US')} of the tape's ${total.toLocaleString('en-US')} swaps ` +
      `(${total ? ((dropped.n / total) * 100).toFixed(1) : '0.0'}% by count) fell below the hook's minimum order once ` +
      `scaled down ${scaleDiv}x (${minBuy} USDC in for a buy, ${minSell} gETH in for a sell) and were left out of the ` +
      `replay; they carried ${(dropped.volumeShare * 100).toFixed(3)}% of the tape's volume (USD at the reference price). ` +
      `The other ${replayed.toLocaleString('en-US')} swaps were replayed through Gemel and every control.`,
  ];
}

function definitions(scaleDiv: number): Record<string, string> {
  return {
    costVsOwnMid:
      "Headline trader cost: each fill against its own venue's price at the start of the second it was placed in " +
      "(Gemel: pool price before that second's batch; control: the chain's pool price before that second's first " +
      'trade), signed against the trader, bps; volume-weighted mean, median and p90 over the orders Gemel filled.',
    controlCostVsPreTrade:
      "Sensitivity only: the control's fills against each trade's own pre-trade pool price (later trades of a second " +
      "are not charged for earlier ones). A same-fee edge is stated as Gemel's only where this and the start-of-second " +
      'definition agree; elsewhere it is marked definition-sensitive.',
    costVsReference:
      'Footnote: the same fills against the Binance ETHUSDT 1 s close of the placement second. Neither venue is ' +
      'arbitraged against the outside market in the replay, so this mostly measures each venue drifting from the ' +
      'reference (plus the USDT/USDC basis), not execution quality.',
    depth:
      `Each source pool's in-range liquidity as full-range-equivalent virtual reserves (x = L·2^96/√P, ` +
      `y = L·√P/2^96), summed and scaled down ${scaleDiv}x with the trades. Gemel holds all of it in one pool.`,
    split:
      "How a control's depth is divided between its Base and Unichain pools: even (50/50), or depth (in proportion " +
      "to the real pools' median in-range depth on each chain). Gemel's custody sits half on each chain; one curve " +
      'prices both, so its split does not move its price.',
    feeTiers:
      "0.30% is Gemel's fee on the residual it trades against its curve; 0.05% is what today's real Base and Unichain " +
      'WETH/USDC pools charge.',
    modeled:
      "Gemel at 0.05% is MODELED, not replayed on the contracts: the replay's batches cleared again with the exact " +
      'clearing formula, which reproduces the contracts at 0.30% to the unit.',
    lp: 'LP P&L: pool value at the end against holding the starting reserves, both at the last reference price of the window; control figures include fees.',
    gap: "Time-weighted |ln(P_base/P_uni)| between a control's two pools; Gemel's is zero by construction.",
    cow:
      "Matched volume: per batch, twice the smaller of the buy and sell notional, over all of Gemel's notional. Fee " +
      'forgone: what a pool charging its fee on every order would have taken on it.',
    latency: 'Blocks of the replay clock (one tape second per block) from placement to fill; not live latency.',
  };
}

// ---------------------------------------------------------------- files

export const ledgerPath = (label: string, index: number) =>
  index === 0 ? 'results/raw/replay-ledger.json' : `results/raw/replay-ledger-${label}.json`;

/** sha256 over the replay's code: the contracts, the harness, the replay tests and this scorer, in path order. */
function sourcesSha256(root: string): string {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (/\.(sol|ts)$/.test(e.name)) files.push(p);
    }
  };
  walk('contracts/src');
  walk('contracts/test/replay');
  walk('apps/bench/src/replay');
  files.push('contracts/test/utils/LoopHarness.sol', 'contracts/foundry.toml', 'packages/sdk/src/math/batchMath.ts');
  files.sort();
  return sha256(files.map((f) => `${f}\n${readFileSync(join(root, f), 'utf8')}`).join('\n'));
}

export function main(root = repoRoot()): ReplayResult {
  const inputPath = 'data/replay-input.json';
  const inputRaw = readFileSync(join(root, inputPath), 'utf8');
  const input = ReplayInput.parse(JSON.parse(inputRaw));
  const pricesPath = String(input.inputs.prices);
  const pricesRaw = readFileSync(join(root, pricesPath), 'utf8');
  if (sha256(pricesRaw) !== input.inputs.pricesSha256) throw new Error(`${pricesPath} changed since the replay input was made`);
  const prices = PricesFile.parse(JSON.parse(pricesRaw));

  const ledgerFiles: Record<string, { path: string; sha256: string }> = {};
  const ledgers: Ledger[] = [];
  input.depths.forEach((d, i) => {
    const path = ledgerPath(d.label, i);
    if (!existsSync(join(root, path))) {
      if (i === 0) throw new Error(`${path} missing - run the replay first`);
      console.warn(`  ${path} missing: depth ${d.label} left out`);
      return;
    }
    const raw = readFileSync(join(root, path), 'utf8');
    const ledger = ReplayLedger.parse(JSON.parse(raw));
    if (ledger.depth !== d.label) throw new Error(`${path} is depth ${ledger.depth}, expected ${d.label}`);
    if (ledger.gemel.seed.base !== d.gemelReserves.base || ledger.gemel.seed.quote !== d.gemelReserves.quote) {
      throw new Error(`${path} was run on other reserves than the current input - rerun the replay`);
    }
    if (ledger.controls.map((c) => c.label).join() !== d.controls.map((c) => c.label).join()) {
      throw new Error(`${path} was run with other controls than the current input - rerun the replay`);
    }
    if (ledger.orders.length !== input.flat.t.length) throw new Error(`${path} has ${ledger.orders.length} orders, input ${input.flat.t.length}`);
    for (const [k, v] of Object.entries(ledger.checks)) if (v !== 0) throw new Error(`${path}: check ${k} = ${v}`);
    ledgerFiles[d.label] = { path, sha256: sha256(raw) };
    ledgers.push(ledger);
  });

  let realGapBps: number | undefined;
  const realGapPath = join(root, 'results', 'real-gap.json');
  if (existsSync(realGapPath)) realGapBps = RealGapResult.parse(JSON.parse(readFileSync(realGapPath, 'utf8'))).twGapBps;

  let gitSha = 'unknown';
  let gitDirty: boolean | null = null;
  try {
    gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();
    const paths = ['contracts/src', 'contracts/test/replay', 'contracts/test/utils', 'contracts/foundry.toml', 'apps/bench/src/replay', 'packages/sdk/src'];
    gitDirty = execFileSync('git', ['status', '--porcelain', '--', ...paths], { cwd: root }).toString().trim() !== '';
  } catch { /* not a checkout */ }
  const out = score({
    ledgers,
    prices,
    controls: input.depths[0].controls,
    dropped: input.dropped,
    realGapBps,
    generatedAt: new Date().toISOString(),
    gitSha,
    inputs: {
      tape: input.inputs.tape,
      tapeSha256: input.inputs.tapeSha256,
      prices: pricesPath,
      pricesSha256: input.inputs.pricesSha256,
      replayInput: inputPath,
      replayInputSha256: sha256(inputRaw),
      ledgers: ledgerFiles,
      realGap: realGapBps === undefined ? null : 'results/real-gap.json',
      sourcesSha256: sourcesSha256(root),
      gitDirty,
      gitShaMeaning:
        'repository HEAD when this file was generated. A results file is committed together with the code change that ' +
        'produced it, so gitSha is that commit\'s parent and gitDirty says the replay sources differed from it; ' +
        'sourcesSha256 pins the exact contracts, replay harness and scorer that produced the file (recompute it from ' +
        'any checkout to verify).',
    },
  });
  writeFileSync(join(root, 'results', 'replay.json'), JSON.stringify(out, null, 2) + '\n');
  report(out);
  console.log(`wrote ${relative(root, join(root, 'results', 'replay.json'))}`);
  return out;
}

function report(r: ReplayResult) {
  const c = r.costVsOwnMidBps;
  const s = (x: CostStats) => `${f2(x.mean)}/${f2(x.median)}/${f2(x.p90)}`;
  console.log(`replay ${r.depth.label} vs ${r.control.label}: ${r.n.replayed} orders (${r.n.dropped} dropped), scale 1/${r.scaleDiv}`);
  console.log(`  cost vs own start-of-second mid, mean/median/p90: Gemel ${s(c.gemel)}  control ${s(c.control)}`);
  console.log(`  cost vs reference (footnote): Gemel ${s(r.traderCostBps.gemel)}  control ${s(r.traderCostBps.control)}`);
  console.log(`  LP vs hold bps: Gemel ${r.lp.gemelPnlVsHoldBps.toFixed(3)}  control ${r.lp.controlPnlVsHoldBps.toFixed(3)}; arb ${r.lp.controlArbLossBpsOfTvl.toFixed(4)} bps of TVL`);
  console.log(`  matched ${pct(r.cow.matchedVolumeShare)}% of Gemel volume, fee forgone ${r.cow.lpFeeForgoneUsd.toFixed(2)} USDC`);
  console.log(`  control gap tw: ${f2(r.gap.bySplit.depth.twBps)} (depth split), ${f2(r.gap.bySplit.even.twBps)} (even split)`);
  console.log('  depth         fee  split  gemel       own-mid G / C     ref G / C        LP G / C        gap tw   arb bps');
  for (const x of r.scenarios) {
    console.log(
      `  ${x.depth.padEnd(13)} ${String(x.feePips).padStart(4)} ${x.control.split.padEnd(6)} ${x.gemelSource.padEnd(9)} ` +
        `${f2(x.costVsOwnMidBps.gemel.mean).padStart(7)} / ${f2(x.costVsOwnMidBps.control.mean).padEnd(7)} ` +
        `${f2(x.traderCostBps.gemel.mean).padStart(7)} / ${f2(x.traderCostBps.control.mean).padEnd(7)} ` +
        `${x.lp.gemelPnlVsHoldBps.toFixed(3).padStart(7)} / ${x.lp.controlPnlVsHoldBps.toFixed(3).padEnd(7)} ` +
        `${f2(x.gap.controlTwBps).padStart(7)} ${x.lp.controlArbLossBpsOfTvl.toFixed(4).padStart(8)}`,
    );
  }
  console.log(`  control wins: ${r.controlWins.length}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
