import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PricesFile,
  ReplayInput,
  ReplayLedger,
  ReplayResult,
  type CostStats,
  type ReplayGap,
  type ReplayLp,
  type ReplaySensitivityRow,
} from '@gemel/sdk';
import { priceIndex, repoRoot, sha256, type PriceRow } from './prepare.ts';

/**
 * Scores a replay ledger. Prices are USD per ETH as floats; every amount comes in as a raw integer string.
 *
 * - Trader cost: what each order got against the 1 s reference close of the second it was placed in, signed
 *   against the trader (a buy filled at 101 against 100 costs +100 bps). Volume-weighted mean (weights = USD
 *   notional at the reference), median and p90 over orders. Both venues are scored on the orders Gemel filled;
 *   Gemel orders refunded or left pending are counted, not priced.
 * - Cost against each venue's own price just before the order: the venue's fee and impact, without the
 *   reference's drift and the USDT/USDC basis.
 * - LP P&L against holding the starting reserves, both marked at the last reference price of the window; the
 *   control LP's figure includes its fees (the position is taken out at the end).
 * - Cross-chain gap: |ln(P_base / P_uni)| of the two control pools, time-weighted over the window.
 */

const Q96 = 2 ** 96;

export interface Pair {
  base: bigint;
  quote: bigint;
}

const pair = (p: { base: string; quote: string }): Pair => ({ base: BigInt(p.base), quote: BigInt(p.quote) });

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
 * Time-weighted statistics of a piecewise-constant series over [fromSec, toSec): `startGap` holds from fromSec
 * until the first point, each point holds from its second until the next (a later point at the same second
 * replaces an earlier one).
 */
export function timeWeighted(
  points: readonly { sec: number; v: number }[],
  fromSec: number,
  toSec: number,
  startGap = 0,
): { mean: number; p95: number; max: number } {
  const segs: { v: number; d: number }[] = [];
  let cur = startGap;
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

/** Gap between the two control pools in bps of log price: |ln(P0/P1)| = 2·|ln(√P0/√P1)|. */
export function gapBps(sqrt0: bigint, sqrt1: bigint): number {
  return Math.abs(2 * Math.log(Number(sqrt0) / Number(sqrt1))) * 1e4;
}

export interface ScoreExtra {
  dropped?: { n: number; volumeShare: number };
  generatedAt?: string;
  gitSha?: string;
  inputs?: Record<string, unknown>;
  sensitivity?: ReplaySensitivityRow[];
}

type Ledger = ReplayLedger;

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

/** Gemel's reserves in force at `sec`: the last ledger row at or before it, else the starting reserves. */
function gemelReservesAt(ledger: Ledger): (sec: number) => Pair {
  const rows = ledger.reserves;
  const start = pair(ledger.gemel.start);
  return (sec: number) => {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid].sec <= sec) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return start;
    const r = rows[lo - 1];
    return { base: BigInt(r.gemel[0]), quote: BigInt(r.gemel[1]) };
  };
}

export function scoreLp(ledger: Ledger, lastPrice: number): ReplayLp {
  const ctlHold = ledger.control.deposited.map(pair).reduce((a, b) => ({ base: a.base + b.base, quote: a.quote + b.quote }));
  const ctlEnd = ledger.control.withdrawn.map(pair).reduce((a, b) => ({ base: a.base + b.base, quote: a.quote + b.quote }));
  let arbProfit = 0n;
  for (const a of ledger.arbs) arbProfit += BigInt(a.quoteOut) - BigInt(a.quoteIn);
  const profitUsd = Number(arbProfit) / 1e6;
  return {
    gemelPnlVsHoldBps: pnlVsHoldBps(pair(ledger.gemel.start), pair(ledger.gemel.end), lastPrice),
    controlPnlVsHoldBps: pnlVsHoldBps(ctlHold, ctlEnd, lastPrice),
    controlArbProfitQuote: profitUsd,
    controlArbLossBpsOfTvl: (profitUsd / valueUsd(ctlHold, lastPrice)) * 1e4,
    gemelArbProfitQuote: 0,
  };
}

export function scoreGap(ledger: Ledger): ReplayGap {
  const pts = ledger.reserves.map((r) => ({
    sec: r.sec,
    v: gapBps(BigInt(r.controlSqrtPriceX96[0]), BigInt(r.controlSqrtPriceX96[1])),
  }));
  const g = timeWeighted(pts, ledger.window.fromSec, ledger.window.toSec, 0);
  return { controlTwBps: g.mean, controlP95Bps: g.p95, controlMaxBps: g.max, gemelBps: 0, gemelStructural: true };
}

/** Scores one ledger against the 1 s reference prices. */
export function score(ledger: Ledger, prices: PricesFile | readonly PriceRow[], extra: ScoreExtra = {}): ReplayResult {
  const rows = asRows(prices);
  const ref = priceIndex(rows);
  const gemelAt = gemelReservesAt(ledger);

  const filled = ledger.orders.filter((o) => o.gemel.outcome === 'filled');
  const refunded = ledger.orders.filter((o) => o.gemel.outcome === 'refunded' || o.gemel.outcome === 'reclaimed').length;
  const pending = ledger.orders.filter((o) => o.gemel.outcome === 'pending').length;

  type Row = { cost: number; w: number };
  const vsRef = { gemel: [] as Row[], control: [] as Row[] };
  const byChain = [
    { gemel: [] as Row[], control: [] as Row[] },
    { gemel: [] as Row[], control: [] as Row[] },
  ];
  const vsMid = { gemel: [] as Row[], control: [] as Row[] };
  const waits: number[] = [];
  for (const o of filled) {
    const amountIn = BigInt(o.amountIn);
    const r = ref(o.placedSec);
    const w = o.side === 'buy' ? Number(amountIn) / 1e6 : (Number(amountIn) / 1e18) * r;
    const gExec = execPrice(o.side, amountIn, BigInt(o.gemel.amountOut));
    const cExec = execPrice(o.side, amountIn, BigInt(o.control.amountOut));
    const g = { cost: costBps(o.side, gExec, r), w };
    const c = { cost: costBps(o.side, cExec, r), w };
    vsRef.gemel.push(g);
    vsRef.control.push(c);
    byChain[o.chain].gemel.push(g);
    byChain[o.chain].control.push(c);
    const gm = gemelAt(o.placedSec);
    vsMid.gemel.push({ cost: costBps(o.side, gExec, priceOfReserves(gm.base, gm.quote)), w });
    vsMid.control.push({ cost: costBps(o.side, cExec, priceOfSqrt(BigInt(o.control.preSqrtPriceX96))), w });
    waits.push((o.gemel.filledSec as number) - o.placedSec);
  }
  const stats = (x: { gemel: Row[]; control: Row[] }) => ({ gemel: costStats(x.gemel), control: costStats(x.control) });
  const lastPrice = lastPriceAtOrBefore(rows, ledger.window.toSec - 1);
  const start = pair(ledger.gemel.start);

  return ReplayResult.parse({
    schema: 'gemel.replay/1',
    generatedAt: extra.generatedAt ?? new Date(0).toISOString(),
    gitSha: extra.gitSha ?? 'unknown',
    inputs: extra.inputs ?? {},
    window: ledger.window,
    scaleDiv: ledger.scaleDiv,
    depth: { label: ledger.depth, gemelBaseEth: Number(start.base) / 1e18, gemelQuoteUsd: Number(start.quote) / 1e6 },
    n: {
      replayed: ledger.orders.length,
      dropped: extra.dropped?.n ?? 0,
      droppedVolumeShare: extra.dropped?.volumeShare ?? 0,
      gemelFilled: filled.length,
      gemelRefunded: refunded,
      gemelPending: pending,
      gemelWaitedOverOneBatch: waits.filter((w) => w > 1).length,
      gemelBatches: ledger.gemel.batches,
      gemelInventoryMoves: ledger.gemel.inventoryMoves,
      controlArbs: ledger.arbs.length,
    },
    traderCostBps: { ...stats(vsRef), byChain: { base: stats(byChain[0]), unichain: stats(byChain[1]) } },
    costVsOwnMidBps: stats(vsMid),
    latencyBlocks: {
      gemel: {
        mean: waits.length ? waits.reduce((a, b) => a + b, 0) / waits.length : 0,
        p50: quantile(waits, 0.5),
        p95: quantile(waits, 0.95),
        max: waits.length ? Math.max(...waits) : 0,
      },
      control: 0,
    },
    lp: scoreLp(ledger, lastPrice),
    gap: scoreGap(ledger),
    sensitivity: extra.sensitivity ?? [],
  });
}

/** One sensitivity row from a scored ledger. */
export function sensitivityRow(r: ReplayResult, basis: string): ReplaySensitivityRow {
  return {
    label: r.depth.label,
    basis,
    gemelBaseEth: r.depth.gemelBaseEth,
    gemelQuoteUsd: r.depth.gemelQuoteUsd,
    traderCostBps: { gemel: r.traderCostBps.gemel, control: r.traderCostBps.control },
    costVsOwnMidBps: r.costVsOwnMidBps,
    lp: r.lp,
    gap: r.gap,
    gemelLatencyBlocksMean: r.latencyBlocks.gemel.mean,
    gemelRefunded: r.n.gemelRefunded,
  };
}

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
  files.push('contracts/test/utils/LoopHarness.sol', 'contracts/foundry.toml');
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

  const ledgers: Record<string, { path: string; sha256: string }> = {};
  const scored: ReplayResult[] = [];
  input.depths.forEach((d, i) => {
    const path = ledgerPath(d.label, i);
    if (!existsSync(join(root, path))) {
      if (i === 0) throw new Error(`${path} missing - run the replay first`);
      console.warn(`  ${path} missing: depth ${d.label} left out of the sensitivity table`);
      return;
    }
    const raw = readFileSync(join(root, path), 'utf8');
    const ledger = ReplayLedger.parse(JSON.parse(raw));
    if (ledger.depth !== d.label) throw new Error(`${path} is depth ${ledger.depth}, expected ${d.label}`);
    if (ledger.gemel.seed.base !== d.gemelReserves.base || ledger.gemel.seed.quote !== d.gemelReserves.quote) {
      throw new Error(`${path} was run on other reserves than the current input - rerun the replay`);
    }
    if (ledger.orders.length !== input.flat.t.length) throw new Error(`${path} has ${ledger.orders.length} orders, input ${input.flat.t.length}`);
    for (const [k, v] of Object.entries(ledger.checks)) if (v !== 0) throw new Error(`${path}: check ${k} = ${v}`);
    ledgers[d.label] = { path, sha256: sha256(raw) };
    scored.push(score(ledger, prices, { dropped: input.dropped }));
  });

  let gitSha = 'unknown';
  try { gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim(); } catch { /* not a checkout */ }
  const headLedger = ReplayLedger.parse(JSON.parse(readFileSync(join(root, ledgerPath(input.depths[0].label, 0)), 'utf8')));
  const out = score(headLedger, prices, {
    dropped: input.dropped,
    generatedAt: new Date().toISOString(),
    gitSha,
    inputs: {
      tape: input.inputs.tape,
      tapeSha256: input.inputs.tapeSha256,
      prices: pricesPath,
      pricesSha256: input.inputs.pricesSha256,
      replayInput: inputPath,
      replayInputSha256: sha256(inputRaw),
      ledgers,
      sourcesSha256: sourcesSha256(root),
      gitShaMeaning:
        'repository HEAD when this file was generated; sourcesSha256 pins the contracts, the replay harness and the scorer that produced it',
      definition:
        'Each tape second is one Reactive block. Gemel: market orders on the real hook and clearing contracts (two-chain ' +
        'in-process loop), one pool spanning both chains, cleared each block at one price, 0.30% fee on the residual. ' +
        'Control: the same exact-input trades on two plain Uniswap v4 pools (0.30%, full range), one per chain, each with ' +
        'half of Gemel\'s depth, filled in the block the order lands in, and a perfect cross-chain arbitrageur trading ' +
        'the closed-form optimal size once a second. Trader cost: signed against the trader vs the Binance ETHUSDT 1 s ' +
        'close of the placement second; volume-weighted mean, median and p90 over orders. LP P&L vs holding the starting ' +
        'reserves, marked at the last reference price. Gap: time-weighted |ln(P_base/P_uni)| of the control pools.',
    },
    sensitivity: scored.map((r, i) => sensitivityRow(r, input.depths[i].basis)),
  });
  writeFileSync(join(root, 'results', 'replay.json'), JSON.stringify(out, null, 2) + '\n');
  report(out);
  console.log(`wrote ${relative(root, join(root, 'results', 'replay.json'))}`);
  return out;
}

function report(r: ReplayResult) {
  const f = (v: number, d = 2) => v.toFixed(d);
  const c = r.traderCostBps;
  console.log(`replay ${r.depth.label}: ${r.n.replayed} orders (${r.n.dropped} dropped), scale 1/${r.scaleDiv}`);
  console.log(`  trader cost bps, mean/median/p90: Gemel ${f(c.gemel.mean)}/${f(c.gemel.median)}/${f(c.gemel.p90)}  control ${f(c.control.mean)}/${f(c.control.median)}/${f(c.control.p90)}`);
  console.log(`  vs own mid, mean: Gemel ${f(r.costVsOwnMidBps.gemel.mean)}  control ${f(r.costVsOwnMidBps.control.mean)}`);
  console.log(`  LP vs hold bps: Gemel ${f(r.lp.gemelPnlVsHoldBps)}  control ${f(r.lp.controlPnlVsHoldBps)}; arb profit ${f(r.lp.controlArbProfitQuote, 4)} USDC (${f(r.lp.controlArbLossBpsOfTvl, 4)} bps of TVL)`);
  console.log(`  control gap bps: tw ${f(r.gap.controlTwBps)}, p95 ${f(r.gap.controlP95Bps)}, max ${f(r.gap.controlMaxBps)}; Gemel 0 (one pool)`);
  console.log(`  Gemel latency blocks: mean ${f(r.latencyBlocks.gemel.mean, 3)}, max ${r.latencyBlocks.gemel.max}; refunded ${r.n.gemelRefunded}, pending ${r.n.gemelPending}`);
  for (const s of r.sensitivity) {
    console.log(
      `  depth ${s.label.padEnd(13)} ${f(s.gemelBaseEth, 1).padStart(7)} gETH: cost ${f(s.traderCostBps.gemel.mean)} vs ${f(s.traderCostBps.control.mean)} ` +
        `(own mid ${f(s.costVsOwnMidBps.gemel.mean)} vs ${f(s.costVsOwnMidBps.control.mean)}), ` +
        `LP ${f(s.lp.gemelPnlVsHoldBps)} vs ${f(s.lp.controlPnlVsHoldBps)}, gap tw ${f(s.gap.controlTwBps)}, arb ${f(s.lp.controlArbProfitQuote, 4)}`,
    );
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
