import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ControlSliceResult } from '@gemel/sdk';
import { sliceFigures } from '@/lib/slice';

const raw = JSON.parse(readFileSync(fileURLToPath(new URL('../../data/results/control-slice.json', import.meta.url)), 'utf8')) as unknown;
const slice = ControlSliceResult.parse(raw);

describe('slice figures', () => {
  it('sliceFigures_derivedFromTheSyncedFile', () => {
    const f = sliceFigures(slice);
    expect(f.kept).toBe(slice.pairs.length);
    expect(f.run).toBe(slice.inputs.pairsRun);
    expect(f.discarded).toBe(slice.discarded.length);
    expect(f.run).toBe(f.kept + f.discarded);
    expect(f.controlCostBps).toBe(Math.round(slice.summary.controlCostBpsMean!));
    expect(f.controlGapBps % 10).toBe(0);
    expect(f.gemelNetted).toBe(true);
    expect(f.keptMet).toBe(false);
    expect(f.budgetStop).toBe(true);
    expect(f.sameFeeEdgeBps).toBeLessThan(1);
    expect(f.droppedButCleared).toEqual([8]);
  });

  it('sliceFigures_missingAnalysisFails_notZero', () => {
    const broken = structuredClone(slice);
    delete (broken.analysis as Record<string, unknown>).controlVirtualQuotePerPoolRaw;
    expect(() => sliceFigures(broken)).toThrow(/controlVirtualQuotePerPoolRaw/);
  });
});
