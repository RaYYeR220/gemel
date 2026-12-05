import type { BatchView, GemelStatus, MoveTrace, Scoreboard, ScoreSnapshot } from '@gemel/sdk';
import { GRACE_MS, type Cached } from './cache';
import { getGemel } from './gemel';
import { sharedCached } from './shared';

// The chain reads every page polls, shared by all instances: each is regenerated at most once per window wherever it
// is asked, and each instance asks the shared store at most once per TTL. Values keep their chain-read time.

/**
 * Pool status: ~25 view calls across the three chains. It alone decides whether the page and the demo are current:
 * stale only once the last good read is older than `GRACE_MS`.
 */
export const readStatus = (): Promise<Cached<GemelStatus>> =>
  sharedCached('status', { ttlMs: 1000, windowSec: 5, staleAfterMs: GRACE_MS }, () => getGemel().status());

interface StoredBoard {
  board: Scoreboard;
  /** Where the counts reach; another instance resumes from it. */
  snapshot?: ScoreSnapshot;
}

/** Event counts since deployment, counted forward from the furthest cursor any instance has reached. */
export const readScoreboard = (): Promise<Cached<Scoreboard>> =>
  sharedCached<StoredBoard, Scoreboard>(
    'scoreboard',
    {
      ttlMs: 15_000,
      windowSec: 60,
      timeoutMs: 25_000,
      staleAfterMs: 60_000 + GRACE_MS,
      pick: (s) => s.board,
      onShared: (s) => {
        if (s.snapshot) getGemel().adoptScore?.(s.snapshot);
      },
    },
    async () => {
      const g = getGemel();
      return g.scoreState ? g.scoreState() : { board: await g.scoreboard() };
    },
  );

/** Tracing time one batch read may spend before it answers with what is ready (a cold one traces ~20 batches). */
export const BATCH_BUDGET_MS = 8_000;

export interface BatchList {
  batches: BatchView[];
  /** Some of the newest batches were still being traced when the read answered; they follow on the next one. */
  partial?: true;
}

/** The `limit` newest batches, traced; a cold read answers within `BATCH_BUDGET_MS` of tracing, `partial` if need be. */
export const readBatches = (limit: number): Promise<Cached<BatchList>> =>
  sharedCached<BatchList>(
    `batch-list:${limit}`,
    { ttlMs: 1000, windowSec: 5, timeoutMs: 25_000, staleAfterMs: GRACE_MS, onShared: (v) => getGemel().adoptBatches?.(v.batches) },
    async () => {
      const g = getGemel();
      if (!g.recentBatchesWithin) return { batches: await g.recentBatches(limit) };
      const r = await g.recentBatchesWithin(limit, BATCH_BUDGET_MS);
      return r.partial ? { batches: r.batches, partial: true } : { batches: r.batches };
    },
  );

/** The `limit` newest inventory moves, traced. */
export const readMoves = (limit: number): Promise<Cached<MoveTrace[]>> =>
  sharedCached<MoveTrace[]>(`moves:${limit}`, { ttlMs: 2000, windowSec: 15, timeoutMs: 25_000, staleAfterMs: 15_000 + GRACE_MS }, () =>
    getGemel().inventoryMoves(limit),
  );
