// What the landing page reads from the committed results, derived once at build time. Every number the page prints
// comes from here or from the live API; nothing is typed in by hand.
import type { BatchDTO, MoveTraceDTO } from './dto.ts';

type Chain = 'base' | 'unichain';

interface LatencySample {
  chain: Chain;
  side: 'buy' | 'sell';
  phase: string;
  originTsMs: number;
  latencyMs: number;
  amountIn: string;
  priceX96: string;
}

interface LatencyFile {
  n: number;
  paths: Record<string, { n: number; p50Ms: number; p95Ms: number }>;
  samples: LatencySample[];
  context?: { legacyBlockSec?: number };
  lasna?: { seenToClearBlocks?: { p50: number } };
}

interface OmniFile {
  model: {
    status: string;
    headline: { fromDtSec: number; toDtSec: number; fromUsdPerDayPer1M: number; toUsdPerDayPer1M: number; ratio: number };
  };
}

interface ReplayFile {
  window: { fromSec: number; toSec: number };
  n: { replayed: number };
  costVsOwnMidBps: { gemel: { mean: number }; control: { mean: number } };
  lp: { gemelPnlVsHoldBps: number; controlPnlVsHoldBps: number };
  gap: { controlTwBps: number; gemelBps: number };
}

interface RealGapFile {
  twGapBps: number;
}

interface MovesFile {
  moves: {
    kind: 'gETH' | 'USDC';
    mechanism: string;
    from: Chain;
    to: Chain;
    id: string;
    amount: string;
    status: string;
    outTx?: `0x${string}`;
    inTx?: `0x${string}`;
    lasnaPlanBlock: string;
    outTsMs?: number;
    inTsMs?: number;
    burnToLandMs?: number;
  }[];
}

/** Nearest-rank median, as the latency results define their percentiles. */
export function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.ceil(s.length / 2) - 1];
}

/** Seconds with one decimal: 2400 → "2.4". */
export const secs = (ms: number): string => (ms / 1000).toFixed(1);

export interface LatencyFacts {
  /** Orders measured. */
  n: number;
  /** Median order-to-fill per chain, over every complete fill. */
  medianMs: Record<Chain, number>;
  /** The lowest and highest per-path median. */
  pathP50Ms: { min: number; max: number };
  /** Reactive's block interval before Omni, seconds. */
  legacyBlockSec?: number;
  /** Lasna blocks from an order being seen to its batch clearing (median). */
  seenToClearBlocks?: number;
}

export function latencyFacts(file: unknown): LatencyFacts | null {
  const l = file as LatencyFile | null;
  if (!l || !Array.isArray(l.samples) || !l.paths) return null;
  const of = (c: Chain) => median(l.samples.filter((s) => s.chain === c).map((s) => s.latencyMs));
  const base = of('base');
  const unichain = of('unichain');
  const p50s = Object.values(l.paths).map((p) => p.p50Ms).filter((x) => Number.isFinite(x));
  if (base === undefined || unichain === undefined || !p50s.length) return null;
  return {
    n: l.n,
    medianMs: { base, unichain },
    pathP50Ms: { min: Math.min(...p50s), max: Math.max(...p50s) },
    legacyBlockSec: l.context?.legacyBlockSec,
    seenToClearBlocks: l.lasna?.seenToClearBlocks?.p50,
  };
}

/** One real order of the latency run, placed on the arrival clock of a short window. */
export interface Arrival {
  /** ms after the window starts. */
  t: number;
  chain: Chain;
  buy: boolean;
}

export interface ArrivalWindow {
  lengthMs: number;
  arrivals: Arrival[];
}

/**
 * A 35 s slice of the latency run's real order stream (origin block times, both chains): the stretch that runs from
 * the last paired orders into the first burst, so it holds singles, pairs and a burst.
 */
export function arrivalWindow(file: unknown, lengthMs = 35_000): ArrivalWindow | null {
  const l = file as LatencyFile | null;
  if (!l || !Array.isArray(l.samples) || !l.samples.length) return null;
  const s = [...l.samples].sort((a, b) => a.originTsMs - b.originTsMs);
  const burst = s.find((x) => x.phase === 'C') ?? s[Math.floor(s.length / 2)];
  const start = burst.originTsMs - (lengthMs - 6_400);
  const arrivals = s
    .filter((x) => x.originTsMs >= start && x.originTsMs < start + lengthMs)
    .map((x) => ({ t: x.originTsMs - start, chain: x.chain, buy: x.side === 'buy' }));
  return arrivals.length ? { lengthMs, arrivals } : null;
}

export interface OmniFacts {
  fromDtSec: number;
  toDtSec: number;
  fromUsd: number;
  toUsd: number;
  ratio: number;
  modeled: boolean;
}

export function omniFacts(file: unknown): OmniFacts | null {
  const o = file as OmniFile | null;
  const h = o?.model?.headline;
  if (!h) return null;
  return {
    fromDtSec: h.fromDtSec,
    toDtSec: h.toDtSec,
    fromUsd: h.fromUsdPerDayPer1M,
    toUsd: h.toUsdPerDayPer1M,
    ratio: h.ratio,
    modeled: o!.model.status === 'MODELED',
  };
}

export interface ReplayFacts {
  hours: number;
  swaps: number;
  costBps: { gemel: number; control: number };
  lpBps: { gemel: number; control: number };
  gapBps: { gemel: number; control: number };
  realGapBps?: number;
}

export function replayFacts(file: unknown, realGap: unknown): ReplayFacts | null {
  const r = file as ReplayFile | null;
  if (!r?.costVsOwnMidBps || !r.lp || !r.gap) return null;
  const g = realGap as RealGapFile | null;
  return {
    hours: Math.round((r.window.toSec - r.window.fromSec) / 3600),
    swaps: r.n.replayed,
    costBps: { gemel: r.costVsOwnMidBps.gemel.mean, control: r.costVsOwnMidBps.control.mean },
    lpBps: { gemel: r.lp.gemelPnlVsHoldBps, control: r.lp.controlPnlVsHoldBps },
    gapBps: { gemel: r.gap.gemelBps, control: r.gap.controlTwBps },
    realGapBps: typeof g?.twGapBps === 'number' ? g.twGapBps : undefined,
  };
}

/** The recorded inventory moves, in the live API's shape, plus the burn-to-landing time of each kind. */
export function recordedMoves(file: unknown): { moves: MoveTraceDTO[]; burnToLandMs: Partial<Record<'gETH' | 'USDC', number>> } {
  const m = file as MovesFile | null;
  if (!m || !Array.isArray(m.moves)) return { moves: [], burnToLandMs: {} };
  const burnToLandMs: Partial<Record<'gETH' | 'USDC', number>> = {};
  const moves: MoveTraceDTO[] = m.moves.map((x) => {
    if (x.burnToLandMs !== undefined && burnToLandMs[x.kind] === undefined) burnToLandMs[x.kind] = x.burnToLandMs;
    return {
      asset: x.kind,
      id: x.id,
      fromChain: x.from,
      toChain: x.to,
      amount: x.amount,
      requestedLasnaBlock: x.lasnaPlanBlock,
      ...(x.outTx ? { outTx: x.outTx } : {}),
      ...(x.inTx ? { inTx: x.inTx } : {}),
      ...(x.outTsMs !== undefined ? { outTsMs: x.outTsMs } : {}),
      ...(x.inTsMs !== undefined ? { inTsMs: x.inTsMs } : {}),
      ...(x.burnToLandMs !== undefined ? { latencyMs: x.burnToLandMs } : {}),
      status: x.status === 'in' ? 'in' : x.status === 'out' ? 'out' : x.status === 'failed' ? 'failed' : 'requested',
    };
  });
  return { moves, burnToLandMs };
}

/** The recorded batches (`data/recent-batches.json`), newest first as captured. */
export function recordedBatches(file: unknown): BatchDTO[] {
  const f = file as { batches?: BatchDTO[] } | null;
  return Array.isArray(f?.batches) ? f!.batches : [];
}
