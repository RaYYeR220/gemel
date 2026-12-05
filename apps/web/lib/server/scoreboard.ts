import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  exportScoreCache,
  importScoreCache,
  newScoreCache,
  readScoreboard,
  scoreCacheCovers,
  scoreTotals,
  type ReadContext,
  type ScoreCache,
  type ScoreSnapshot,
  type Scoreboard,
  type ScoreboardOptions,
} from '@gemel/sdk';

/** `data/scoreboard.json`, written by `scripts/sync-data.ts`: the counts and where each source was counted to. */
export interface ScoreboardFile {
  generatedAt: string;
  counts: Scoreboard;
  /** The last block each source was scanned to, as decimal strings. */
  scannedTo: { base: string; unichain: string; lasna: string };
  snapshot: ScoreSnapshot;
}

export const scoreboardFile = (cwd = process.cwd()): string => join(cwd, 'data', 'scoreboard.json');

/**
 * The committed snapshot's cache (from `file`, default the app's own `data/scoreboard.json`), or undefined when there
 * is none or it counted other contracts.
 */
export function loadScoreSnapshot(ctx: Pick<ReadContext, 'deployment'>, file?: string): ScoreCache | undefined {
  try {
    const text = file
      ? readFileSync(/*turbopackIgnore: true*/ file, 'utf8')
      : readFileSync(join(process.cwd(), 'data', 'scoreboard.json'), 'utf8');
    return importScoreCache(ctx, (JSON.parse(text) as Partial<ScoreboardFile>).snapshot);
  } catch {
    return undefined;
  }
}

/**
 * Bounds per regeneration, per source: with the public endpoints' widest windows (Base 50k, Lasna 10k; Unichain 50k
 * on recent blocks, 1k behind them) a regeneration makes at most ~20-40 getLogs calls, and a source further behind
 * catches up over the next ones.
 */
export const SCORE_MAX_BLOCKS: ScoreboardOptions['maxBlocks'] = { base: 1_000_000n, unichain: 40_000n, lasna: 400_000n };

export interface ScoreState {
  board: Scoreboard;
  snapshot: ScoreSnapshot;
}

export interface ScoreReader {
  /** Counts forward from the furthest cursor known in this process; one scan at a time. */
  state(): Promise<ScoreState>;
  /** Takes a cursor another instance reached (from the shared value), if it is ahead of this one. */
  adopt(snapshot: unknown): void;
  current(): ScoreCache;
}

/**
 * The scoreboard without ever rescanning from deployment: it starts at the committed snapshot (or, with none, the
 * deploy blocks), scans only forward in bounded windows, and moves its cursor to any further one it is shown.
 */
export function scoreReader(ctx: ReadContext, seed: ScoreCache | undefined, opts: ScoreboardOptions = { maxBlocks: SCORE_MAX_BLOCKS }): ScoreReader {
  let best = seed ?? newScoreCache(ctx);
  let running: Promise<ScoreState> | undefined;
  return {
    current: () => best,
    adopt(snapshot) {
      const c = importScoreCache(ctx, snapshot);
      if (c && scoreCacheCovers(c, best) && !scoreCacheCovers(best, c)) best = c;
    },
    state() {
      running ??= (async () => {
        // A caller that just took a shared value adopts its cursor in the same tick; start after it has.
        await new Promise((r) => setTimeout(r, 0));
        const cache = best;
        const board = await readScoreboard(ctx, cache, opts);
        if (cache !== best && scoreCacheCovers(best, cache)) return { board: scoreTotals(best), snapshot: exportScoreCache(ctx, best) };
        best = cache;
        return { board, snapshot: exportScoreCache(ctx, cache) };
      })().finally(() => (running = undefined));
      return running;
    },
  };
}
