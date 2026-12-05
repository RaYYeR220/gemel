import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { BatchDTO } from '@/lib/dto';
import { playBatch, playList, playMoves } from '@/lib/heroModel';
import { arrivalWindow, latencyFacts, median, recordedMoves } from '@/lib/landing';

const read = (rel: string): unknown => JSON.parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'));
const recorded = (read('../../data/recent-batches.json') as { batches: BatchDTO[] }).batches;

describe('hero model', () => {
  it('heroModel_nettedBatch_splitsVolumeAndCountsPerChain', () => {
    const b = recorded.find((x) => x.orders.some((o) => o.chain === 'base') && x.orders.some((o) => o.chain === 'unichain'));
    expect(b).toBeDefined();
    const p = playBatch(b!);
    expect(p.counts[0] + p.counts[1]).toBe(b!.orders.length);
    expect(p.counts[0]).toBeGreaterThan(0);
    expect(p.counts[1]).toBeGreaterThan(0);
    expect(p.priceText).toMatch(/^\d{1,3}(,\d{3})*\.\d{2}$/);
    expect(p.nettedUsd).toBeGreaterThan(0);
    // netted volume never exceeds either side
    expect(p.nettedUsd).toBeLessThanOrEqual(Math.min(p.buyUsd, p.sellUsd) * 1.02 + 1e-6);
  });

  it('heroModel_playList_skipsEmptyBatchesOldestFirst', () => {
    const list = playList(recorded);
    expect(list.every((b) => b.orders.length > 0)).toBe(true);
    const ids = list.map((b) => Number(b.id));
    expect(ids).toEqual([...ids].sort((a, z) => a - z));
  });

  it('heroModel_moveFollowsTheBatchJustBeforeIt', () => {
    const list = playList(recorded);
    const { moves } = recordedMoves(read('../../data/results/moves.json'));
    const played = playMoves(moves, list);
    for (const m of played) {
      if (!m.afterBatchId) continue;
      const b = list.find((x) => x.id === m.afterBatchId)!;
      const raw = moves.find((x) => x.id === m.id)!;
      expect(BigInt(raw.requestedLasnaBlock) >= BigInt(b.lasnaBlock)).toBe(true);
    }
  });
});

describe('landing facts', () => {
  it('landing_latencyMedians_fromSamples', () => {
    const f = latencyFacts(read('../../data/results/latency.json'));
    expect(f).not.toBeNull();
    expect(f!.medianMs.base).toBeGreaterThan(0);
    expect(f!.medianMs.unichain).toBeGreaterThan(0);
    expect(f!.pathP50Ms.min).toBeLessThanOrEqual(f!.pathP50Ms.max);
  });

  it('landing_arrivalWindow_realOrdersInsideTheWindow', () => {
    const w = arrivalWindow(read('../../data/results/latency.json'));
    expect(w).not.toBeNull();
    expect(w!.arrivals.length).toBeGreaterThan(0);
    expect(w!.arrivals.every((a) => a.t >= 0 && a.t < w!.lengthMs)).toBe(true);
  });

  it('landing_median_nearestRank', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2);
    expect(median([])).toBeUndefined();
  });
});
