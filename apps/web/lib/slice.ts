// The figures of the recorded plain-pool slice (`results/control-slice.json`), derived from the file. Same arithmetic
// as the docs renderer (apps/bench/src/render/control-blocks.ts), so the app and PROOF.md say the same numbers.
import type { ControlSliceResult } from '@gemel/sdk';

export interface SliceFigures {
  kept: number;
  run: number;
  discarded: number;
  sizeUsdc: string;
  depthUsdc: number;
  sharePct: number;
  controlCostBps: number;
  controlGapBps: number;
  gemelNetted: boolean;
  gemelCostBps: number;
  nettedVolumePct: number;
  sameFeeEdgeBps: number;
  keptMet: boolean;
  targetKept: number;
  budgetStop: boolean;
  stoppedBecause: string;
  lpLossUsdc: string;
  lpLossBps: number;
  pilots: number;
  /** Dropped pairs whose two Gemel orders in fact filled in one batch at no cost. */
  droppedButCleared: number[];
}

const num = (v: unknown, what: string): number => {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`control-slice: ${what} is missing`);
  return n;
};

export function sliceFigures(s: ControlSliceResult): SliceFigures {
  const a = s.analysis as Record<string, unknown>;
  const ref = (a.replayReference ?? {}) as Record<string, unknown>;
  const lp = (a.lpLoss ?? {}) as Record<string, unknown>;
  const first = s.pairs[0];
  if (!first) throw new Error('control-slice: no kept pair');
  return {
    kept: s.summary.keptPairs,
    run: num(s.inputs.pairsRun, 'inputs.pairsRun'),
    discarded: s.summary.discardedPairs,
    sizeUsdc: (Number(first.sizes.buyQuoteIn) / 1e6).toString(),
    depthUsdc: Math.round(num(a.controlVirtualQuotePerPoolRaw, 'analysis.controlVirtualQuotePerPoolRaw') / 1e6),
    sharePct: Math.round(num(a.tradeShareOfControlPoolPct, 'analysis.tradeShareOfControlPoolPct')),
    controlCostBps: Math.round(num(s.summary.controlCostBpsMean, 'summary.controlCostBpsMean')),
    controlGapBps: Math.round(num(s.summary.controlGapBpsMean, 'summary.controlGapBpsMean') / 10) * 10,
    gemelNetted: s.pairs.every((p) => p.gemel.costBps.every((c) => c === 0)),
    gemelCostBps: num(s.summary.gemelCostBpsMean, 'summary.gemelCostBpsMean'),
    nettedVolumePct: Math.round(num(ref.nettedShareOfGemelVolumePct, 'analysis.replayReference.nettedShareOfGemelVolumePct')),
    sameFeeEdgeBps: num(ref.sameFeeEdgeBpsFirstSwapDepth, 'analysis.replayReference.sameFeeEdgeBpsFirstSwapDepth'),
    keptMet: s.keptMet,
    targetKept: s.targetKept,
    budgetStop: /^lREACT budget/.test(s.stoppedBecause),
    stoppedBecause: s.stoppedBecause,
    lpLossUsdc: (num(lp.perPairQuoteRaw, 'analysis.lpLoss.perPairQuoteRaw') / 1e6).toFixed(4),
    lpLossBps: num(lp.bpsOfCombinedQuoteReserves, 'analysis.lpLoss.bpsOfCombinedQuoteReserves'),
    pilots: s.pilots.length,
    droppedButCleared: s.discarded
      .filter((d) => d.gemel.base.outcome === 'filled' && d.gemel.uni.outcome === 'filled' && d.gemel.base.batchId !== null && d.gemel.base.batchId === d.gemel.uni.batchId && d.gemel.base.costBps === 0 && d.gemel.uni.costBps === 0)
      .map((d) => d.index),
  };
}
