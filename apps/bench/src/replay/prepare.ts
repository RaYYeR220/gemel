import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PricesFile,
  ReplayInput,
  TapeFile,
  virtualBase,
  virtualQuote,
  type ReplayControlSpec,
  type ReplayDepth,
  type ReplayOrderIn,
  type TapeSourceKey,
  type TapeTrade,
} from '@gemel/sdk';

/**
 * The real tape as the replay takes it: every trade scaled down by SCALE_DIV (prices unchanged), grouped by the
 * second it landed in, with trades below the hook's smallest order dropped and counted. Depth is the three source
 * pools' virtual reserves at their first swap of the window (x = L·2^96/√P, y = L·√P/2^96), summed and scaled the
 * same way, and read as full-range-equivalent virtual reserves at 1/100 scale. Gemel gets all of it in one pool.
 * Two further depth levels, from each pool's median in-range liquidity over the window, show how much the
 * comparison depends on that choice.
 *
 * Every depth level has four controls, each two plain pools (Base, Unichain) sharing Gemel's depth: split evenly or
 * in proportion to the real pools' depth (Base v3 + v4 against Unichain v4, median in-range liquidity), at Gemel's
 * 0.30% fee or the real pools' 0.05%.
 */

export const SCALE_DIV = 100;
/** Used instead when SCALE_DIV drops more than MAX_DROPPED_SHARE of the volume. */
export const SCALE_DIV_FALLBACK = 10;
export const MAX_DROPPED_SHARE = 0.05;
/** The hook's smallest orders: 0.1 USDC in, 0.0001 gETH in. */
export const MIN_BUY_IN = 100_000n;
export const MIN_SELL_IN = 10n ** 14n;
/** Control fee tiers: Gemel's own, and the one today's real Base and Unichain WETH/USDC pools charge. */
export const CONTROL_TIERS = [
  { feePips: 3000, tickSpacing: 60, tag: '30bps' },
  { feePips: 500, tickSpacing: 10, tag: '5bps' },
] as const;

const CHAIN_INDEX = { base: 0, unichain: 1 } as const;

export type PriceRow = readonly [number, number];

/** Reference price (USD per ETH) at a second, from E8 rows keyed by unix second. */
export function priceIndex(rows: readonly PriceRow[]): (sec: number) => number {
  const m = new Map<number, number>();
  for (const [t, p] of rows) m.set(t, p / 1e8);
  return (sec: number) => {
    const p = m.get(sec);
    if (p === undefined) throw new Error(`no reference price at second ${sec}`);
    return p;
  };
}

/** A trade's size in USD at the reference price: a buy's USDC in, a sell's ETH in at the price. */
export function notionalUsd(side: 'buy' | 'sell', amountIn: bigint, ref: number): number {
  return side === 'buy' ? Number(amountIn) / 1e6 : (Number(amountIn) / 1e18) * ref;
}

interface Scaled {
  orders: { t: number; o: ReplayOrderIn }[];
  dropped: { n: number; volumeShare: number };
}

function scaleTape(trades: readonly TapeTrade[], div: number, ref: (sec: number) => number): Scaled {
  const d = BigInt(div);
  let total = 0;
  let droppedUsd = 0;
  let n = 0;
  const orders: Scaled['orders'] = [];
  trades.forEach((tr, i) => {
    const amountIn = BigInt(tr.amountIn);
    const usd = notionalUsd(tr.side, amountIn, ref(tr.ts));
    total += usd;
    const scaled = amountIn / d;
    if (scaled < (tr.side === 'buy' ? MIN_BUY_IN : MIN_SELL_IN)) {
      n++;
      droppedUsd += usd;
      return;
    }
    orders.push({ t: tr.ts, o: { i, chain: CHAIN_INDEX[tr.chain], side: tr.side, amountIn: scaled.toString() } });
  });
  return { orders, dropped: { n, volumeShare: total > 0 ? droppedUsd / total : 0 } };
}

const half = (v: bigint) => v / 2n;
/** Rounded down to an even number, so the pool splits exactly in half across the two chains. */
const even = (v: bigint) => v - (v % 2n);

function median(xs: readonly bigint[]): bigint {
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return s[(s.length - 1) >> 1];
}

/**
 * Virtual reserves of each source pool at its first swap of the window, with liquidity `pick(source)`: summed and
 * scaled, and the unscaled virtual base reserve on each chain.
 */
function depthOf(
  trades: readonly TapeTrade[],
  div: number,
  pick: (source: TapeSourceKey, first: TapeTrade) => bigint,
): { base: bigint; quote: bigint; baseByChain: [bigint, bigint] } {
  const first = new Map<TapeSourceKey, TapeTrade>();
  for (const t of trades) if (!first.has(t.source)) first.set(t.source, t);
  let base = 0n;
  let quote = 0n;
  const baseByChain: [bigint, bigint] = [0n, 0n];
  for (const [source, t] of first) {
    const l = pick(source, t);
    const sqrtP = BigInt(t.sqrtPriceX96);
    const x = virtualBase(l, sqrtP);
    base += x;
    quote += virtualQuote(l, sqrtP);
    baseByChain[CHAIN_INDEX[t.chain]] += x;
  }
  const d = BigInt(div);
  return { base: even(base / d), quote: even(quote / d), baseByChain };
}

/** A share as an exact ratio, to 1e-9. */
interface Share {
  num: bigint;
  den: bigint;
}
const SHARE_DEN = 1_000_000_000n;

/** Base/Unichain amounts of `total` at `share` for Base. */
function splitAmount(total: bigint, share: Share): [bigint, bigint] {
  const b = (total * share.num) / share.den;
  return [b, total - b];
}

function controls(r: { base: bigint; quote: bigint }, depthShare: Share): ReplayControlSpec[] {
  const splits = [
    { split: 'even' as const, share: { num: 1n, den: 2n } },
    { split: 'depth' as const, share: depthShare },
  ];
  const out: ReplayControlSpec[] = [];
  for (const tier of CONTROL_TIERS) {
    for (const { split, share } of splits) {
      const [b0, b1] = splitAmount(r.base, share);
      const [q0, q1] = splitAmount(r.quote, share);
      out.push({
        label: `${split}-${tier.tag}`,
        split,
        baseShare: Number(share.num) / Number(share.den),
        feePips: tier.feePips,
        tickSpacing: tier.tickSpacing,
        reserves: [
          { base: b0.toString(), quote: q0.toString() },
          { base: b1.toString(), quote: q1.toString() },
        ],
      });
    }
  }
  return out;
}

function level(label: string, basis: string, r: { base: bigint; quote: bigint }, depthShare: Share): ReplayDepth {
  return {
    label,
    basis,
    gemelReserves: { base: r.base.toString(), quote: r.quote.toString() },
    controls: controls(r, depthShare),
  };
}

/** The replay input. `prices` values the sells in the dropped-volume share. */
export function prepare(tape: TapeFile, prices: PricesFile, inputs: Record<string, unknown> = {}): ReplayInput {
  const ref = priceIndex(prices.rows);
  const trades = [...tape.trades].map((t, i) => ({ t, i }));
  // Chronological, ties in tape order (Base blocks are 200 ms, so a second can hold several).
  trades.sort((a, b) => a.t.ts - b.t.ts || a.i - b.i);
  const sorted = trades.map((x) => x.t);

  let scaleDiv = SCALE_DIV;
  let scaled = scaleTape(sorted, scaleDiv, ref);
  const scaleFallback = scaled.dropped.volumeShare > MAX_DROPPED_SHARE;
  if (scaleFallback) {
    scaleDiv = SCALE_DIV_FALLBACK;
    scaled = scaleTape(sorted, scaleDiv, ref);
  }
  // Tape row indices refer to the file as given.
  for (const o of scaled.orders) o.o.i = trades[o.o.i].i;

  const liquidityBySource = new Map<TapeSourceKey, bigint[]>();
  for (const t of sorted) {
    const arr = liquidityBySource.get(t.source) ?? [];
    arr.push(BigInt(t.liquidity));
    liquidityBySource.set(t.source, arr);
  }
  const firstSwap = depthOf(sorted, scaleDiv, (_, first) => BigInt(first.liquidity));
  const med = depthOf(sorted, scaleDiv, (source) => median(liquidityBySource.get(source)!));
  // The real pools' depth by chain, from their median in-range liquidity (the first swap of Base v3 is a
  // transient five times its median, so it would overstate Base).
  const depthShare: Share = {
    num: (med.baseByChain[0] * SHARE_DEN) / (med.baseByChain[0] + med.baseByChain[1]),
    den: SHARE_DEN,
  };
  const depths: ReplayDepth[] = [
    level('first-swap', "each source pool's in-range liquidity at its first swap of the window (pinned)", firstSwap, depthShare),
    level('median', "each source pool's median in-range liquidity over the window's swaps", med, depthShare),
    level(
      'median-tenth',
      'one tenth of the median level: a thin pool, where price impact dominates',
      { base: even(med.base / 10n), quote: even(med.quote / 10n) },
      depthShare,
    ),
  ];

  const seconds: ReplayInput['seconds'] = [];
  for (const { t, o } of scaled.orders) {
    const last = seconds[seconds.length - 1];
    if (last && last.t === t) last.orders.push(o);
    else seconds.push({ t, orders: [o] });
  }
  const flat = { i: [] as number[], t: [] as number[], chain: [] as number[], isBuy: [] as boolean[], amountIn: [] as string[] };
  for (const { t, o } of scaled.orders) {
    flat.i.push(o.i);
    flat.t.push(t);
    flat.chain.push(o.chain);
    flat.isBuy.push(o.side === 'buy');
    flat.amountIn.push(o.amountIn);
  }

  return ReplayInput.parse({
    schema: 'gemel.replay-input/2',
    inputs,
    window: tape.window,
    scaleDiv,
    scaleFallback,
    gemelReserves: depths[0].gemelReserves,
    controlReserves: { base: half(firstSwap.base).toString(), quote: half(firstSwap.quote).toString() },
    depthSplit: {
      baseShare: Number(depthShare.num) / Number(depthShare.den),
      basis: "Base v3 + Base v4 against Unichain v4: virtual base reserves at each pool's median in-range liquidity",
    },
    depths,
    seconds,
    dropped: scaled.dropped,
    flat,
  });
}

export const sha256 = (s: string) => createHash('sha256').update(s.split('\r\n').join('\n')).digest('hex');
export const repoRoot = () => join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/** The one tape and the one price file in data/. */
export function dataFiles(root = repoRoot()): { tape: string; prices: string } {
  const dataDir = join(root, 'data');
  const files = readdirSync(dataDir);
  const pick = (re: RegExp, what: string) => {
    const name = files.filter((f) => re.test(f) && !f.endsWith('.meta.json')).sort().pop();
    if (!name) throw new Error(`no ${what} in data/ - run pnpm fetch:data first`);
    return `data/${name}`;
  };
  return { tape: pick(/^tape-.*\.json$/, 'tape'), prices: pick(/^eth-usd-1s-.*\.json$/, 'price file') };
}

export function main(root = repoRoot()): ReplayInput {
  const files = dataFiles(root);
  const tapeRaw = readFileSync(join(root, files.tape), 'utf8');
  const pricesRaw = readFileSync(join(root, files.prices), 'utf8');
  const input = prepare(TapeFile.parse(JSON.parse(tapeRaw)), PricesFile.parse(JSON.parse(pricesRaw)), {
    tape: files.tape,
    tapeSha256: sha256(tapeRaw),
    prices: files.prices,
    pricesSha256: sha256(pricesRaw),
  });
  writeFileSync(join(root, 'data', 'replay-input.json'), JSON.stringify(input) + '\n');
  const n = input.flat.t.length;
  console.log(
    `replay input: ${n} orders in ${input.seconds.length} seconds, scale 1/${input.scaleDiv}` +
      `${input.scaleFallback ? ' (fallback)' : ''}, dropped ${input.dropped.n} (${(input.dropped.volumeShare * 100).toFixed(3)}% of volume)`,
  );
  console.log(`  depth-proportional split: ${(input.depthSplit.baseShare * 100).toFixed(2)}% Base`);
  for (const d of input.depths) {
    console.log(
      `  depth ${d.label}: Gemel ${(Number(d.gemelReserves.base) / 1e18).toFixed(3)} gETH + ` +
        `${(Number(d.gemelReserves.quote) / 1e6).toFixed(2)} USDC (full-range-equivalent, 1/${input.scaleDiv} scale); ` +
        `controls ${d.controls.map((c) => c.label).join(', ')}`,
    );
  }
  return input;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
