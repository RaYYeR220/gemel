// The live latency schedule: which order goes to which chain, which side, how big, and when it is handed to the RPC.
import { MIN_BUY_IN, MIN_SELL_IN, type ChainKey, type LatencyPhase, type Side } from '@gemel/sdk';

export type Phase = LatencyPhase;

export interface ScheduledOrder {
  /** Stable across restarts: a run that resumes skips every key its JSONL already holds. */
  key: string;
  /** What the order was sent to exercise: A solo, B cross-chain pair, C burst, D inventory drain. */
  phase: Phase;
  chain: ChainKey;
  side: Side;
  amountIn: bigint;
  /** Local clock (ms) at which the signed swap is handed to the RPC. */
  atMs: number;
  /** Orders sent together (a pair or a burst) share a group. */
  group?: string;
}

/** Order sizes: a little above the hook minimums (0.1 USDC, 0.0001 gETH), about equal in value at the seed price. */
export const SIZES: Record<Side, bigint> = { buy: 200_000n, sell: 120_000_000_000_000n };

export interface ScenarioConfig {
  solo: { count: number; gapMs: number };
  pairs: { count: number; gapMs: number };
  bursts: { count: number; perChain: number; gapMs: number };
  /** Pause between phases. */
  phaseGapMs: number;
  /** First order no sooner than this after `nowMs`. */
  startMs: number;
}

export const FULL: ScenarioConfig = {
  solo: { count: 120, gapMs: 4_000 },
  pairs: { count: 30, gapMs: 6_000 },
  bursts: { count: 5, perChain: 5, gapMs: 15_000 },
  phaseGapMs: 10_000,
  startMs: 5_000,
};

/** 4 solo + 1 pair + 1 burst of 4 (2 per chain): every path once, 10 orders. */
export const PILOT: ScenarioConfig = {
  solo: { count: 4, gapMs: 4_000 },
  pairs: { count: 1, gapMs: 6_000 },
  bursts: { count: 1, perChain: 2, gapMs: 15_000 },
  phaseGapMs: 10_000,
  startMs: 5_000,
};

/**
 * Co-arrival timing for orders meant to share a batch (the deployment checks: 5 of 5 pairs seen in one Lasna block):
 * Unichain seals a block each whole second, so its swap goes 50 ms after a second boundary; Base seals every 200 ms
 * and its swap goes 700 ms later, so both blocks land at about the same moment.
 */
export const UNICHAIN_OFFSET_MS = 50;
export const BASE_AFTER_UNICHAIN_MS = 700;

const flip = (s: Side): Side => (s === 'buy' ? 'sell' : 'buy');
/** The next whole second at or after `ms`, plus the Unichain offset. */
const unichainSlot = (ms: number) => Math.ceil((ms - UNICHAIN_OFFSET_MS) / 1000) * 1000 + UNICHAIN_OFFSET_MS;

function order(key: string, phase: Phase, chain: ChainKey, side: Side, atMs: number, group?: string): ScheduledOrder {
  const o: ScheduledOrder = { key, phase, chain, side, amountIn: SIZES[side], atMs };
  if (group) o.group = group;
  return o;
}

/**
 * The run, in send order. A: solo orders alternating chains, each chain alternating sides. B: pairs of opposite
 * sides on the two chains (which chain buys alternates), timed to co-arrive. C: bursts of `perChain` orders on each
 * chain with the same timing, sides alternating within a chain and opposite across chains, so a burst that lands
 * in one batch nets out. Buys and sells alternate everywhere so the trader's inventory recirculates.
 *
 * Phase D (orders big enough to drain one chain's inventory and force a move) is sized from live custody at run
 * time and is not part of this schedule; moves are read from the chain over the run's window instead.
 */
export function buildScenario(nowMs: number, cfg: ScenarioConfig = FULL): ScheduledOrder[] {
  const out: ScheduledOrder[] = [];
  let t = nowMs + cfg.startMs;

  const next: Record<ChainKey, Side> = { base: 'buy', unichain: 'buy' };
  for (let i = 0; i < cfg.solo.count; i++) {
    const chain: ChainKey = i % 2 === 0 ? 'base' : 'unichain';
    out.push(order(`A-${i}`, 'A', chain, next[chain], t));
    next[chain] = flip(next[chain]);
    t += cfg.solo.gapMs;
  }
  if (cfg.solo.count > 0) t += cfg.phaseGapMs - cfg.solo.gapMs;

  for (let j = 0; j < cfg.pairs.count; j++) {
    const u = unichainSlot(t);
    const buyer: ChainKey = j % 2 === 0 ? 'base' : 'unichain';
    const group = `B-${j}`;
    out.push(order(`${group}-u`, 'B', 'unichain', buyer === 'unichain' ? 'buy' : 'sell', u, group));
    out.push(order(`${group}-b`, 'B', 'base', buyer === 'base' ? 'buy' : 'sell', u + BASE_AFTER_UNICHAIN_MS, group));
    t = u + cfg.pairs.gapMs;
  }
  if (cfg.pairs.count > 0) t += cfg.phaseGapMs - cfg.pairs.gapMs;

  for (let k = 0; k < cfg.bursts.count; k++) {
    const u = unichainSlot(t);
    const group = `C-${k}`;
    const baseFirst: Side = k % 2 === 0 ? 'buy' : 'sell';
    for (const chain of ['unichain', 'base'] as const) {
      let side = chain === 'base' ? baseFirst : flip(baseFirst);
      const at = chain === 'unichain' ? u : u + BASE_AFTER_UNICHAIN_MS;
      for (let i = 0; i < cfg.bursts.perChain; i++) {
        out.push(order(`${group}-${chain[0]}${i}`, 'C', chain, side, at, group));
        side = flip(side);
      }
    }
    t = u + cfg.bursts.gapMs;
  }
  return out;
}

export const buildPilot = (nowMs: number): ScheduledOrder[] =>
  buildScenario(nowMs, PILOT).map((o) => ({ ...o, key: `pilot-${o.key}`, ...(o.group ? { group: `pilot-${o.group}` } : {}) }));

/** The hook's minimum for a side. */
export const minimumFor = (side: Side): bigint => (side === 'buy' ? MIN_BUY_IN : MIN_SELL_IN);

/** Orders of one group (or one solo order) in send order. */
export function groupsOf(plan: readonly ScheduledOrder[]): ScheduledOrder[][] {
  const groups: ScheduledOrder[][] = [];
  const byId = new Map<string, ScheduledOrder[]>();
  for (const o of [...plan].sort((a, b) => a.atMs - b.atMs)) {
    const id = o.group ?? o.key;
    let g = byId.get(id);
    if (!g) {
      g = [];
      byId.set(id, g);
      groups.push(g);
    }
    g.push(o);
  }
  return groups;
}
