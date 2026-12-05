import type { BatchView, GemelStatus, MoveTrace, Scoreboard, ScoreSnapshot } from '@gemel/sdk';
import type { Cached } from './cache';
import { getGemel } from './gemel';
import { sharedCached } from './shared';

// The chain reads every page polls, shared by all instances: each is regenerated at most once per window wherever it
// is asked, and each instance asks the shared store at most once per TTL. Values keep their chain-read time.

/** Pool status: ~25 view calls across the three chains. */
export const readStatus = (): Promise<Cached<GemelStatus>> =>
  sharedCached('status', { ttlMs: 1000, windowSec: 5 }, () => getGemel().status());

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
      timeoutMs: 45_000,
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

/** The `limit` newest batches, traced. */
export const readBatches = (limit: number): Promise<Cached<BatchView[]>> =>
  sharedCached<BatchView[]>(
    `batches:${limit}`,
    { ttlMs: 1000, windowSec: 5, timeoutMs: 45_000, onShared: (v) => getGemel().adoptBatches?.(v) },
    () => getGemel().recentBatches(limit),
  );

/** The `limit` newest inventory moves, traced. */
export const readMoves = (limit: number): Promise<Cached<MoveTrace[]>> =>
  sharedCached<MoveTrace[]>(`moves:${limit}`, { ttlMs: 2000, windowSec: 15, timeoutMs: 45_000 }, () => getGemel().inventoryMoves(limit));
