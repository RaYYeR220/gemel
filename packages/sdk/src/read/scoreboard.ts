import type { Log } from 'viem';
import { gemelClearingAbi, gemelHookAbi } from '../abi/index.ts';
import type { ChainKey } from '../results.ts';
import { CHAIN_KEYS, decode, hookEvent, latestBlock, rangeOf, rcEvent, type ReadContext } from './context.ts';
import { getLogsChunked } from './logs.ts';
import type { Scoreboard } from './types.ts';

interface HookTally {
  /** Last block counted. */
  to: bigint;
  orders: number;
  filled: number;
  refunded: number;
  reclaimed: number;
  skipped: number;
  /** Settlements already counted: a resend repeats `SettlementApplied`, which must count once. */
  settles: Set<bigint>;
}

interface RcTally {
  to: bigint;
  stuckOrders: number;
  stuckCallbacks: number;
  clearFailed: number;
  batches: number;
}

/** Counts so far and the block each source was counted to, so a later call scans only the blocks since. */
export interface ScoreCache {
  hooks: Record<ChainKey, HookTally>;
  rc: RcTally;
}

export function newScoreCache(ctx: ReadContext): ScoreCache {
  const hook = (chain: ChainKey): HookTally => ({
    to: ctx.deployment.chains[chain].deployBlock - 1n,
    orders: 0,
    filled: 0,
    refunded: 0,
    reclaimed: 0,
    skipped: 0,
    settles: new Set(),
  });
  return {
    hooks: { base: hook('base'), unichain: hook('unichain') },
    rc: { to: ctx.deployment.lasna.deployBlock - 1n, stuckOrders: 0, stuckCallbacks: 0, clearFailed: 0, batches: 0 },
  };
}

const HOOK_EVENTS = ['OrderPlaced', 'SettlementApplied', 'FillSkipped', 'OrderReclaimed'];
const RC_EVENTS = ['OrderStuck', 'CallbackStuck', 'ClearFailed', 'BatchCleared'];

/** Adds the hook events in `logs` to `t`, in place. */
export function tallyHook(t: Omit<HookTally, 'to'>, logs: readonly Log[]): void {
  for (const l of logs) {
    const d = decode(gemelHookAbi, l);
    if (!d) continue;
    if (d.eventName === 'OrderPlaced') t.orders++;
    else if (d.eventName === 'OrderReclaimed') t.reclaimed++;
    else if (d.eventName === 'FillSkipped') t.skipped++;
    else if (d.eventName === 'SettlementApplied') {
      const id = d.args.settleId as bigint;
      if (t.settles.has(id)) continue;
      t.settles.add(id);
      t.filled += Number(d.args.filled);
      t.refunded += Number(d.args.refunded);
    }
  }
}

/** Adds the clearing contract events in `logs` to `t`, in place. */
export function tallyRc(t: Omit<RcTally, 'to'>, logs: readonly Log[]): void {
  for (const l of logs) {
    const name = decode(gemelClearingAbi, l)?.eventName;
    if (name === 'OrderStuck') t.stuckOrders++;
    else if (name === 'CallbackStuck') t.stuckCallbacks++;
    else if (name === 'ClearFailed') t.clearFailed++;
    else if (name === 'BatchCleared') t.batches++;
  }
}

async function scanHook(ctx: ReadContext, chain: ChainKey, t: HookTally): Promise<HookTally> {
  const client = ctx.clients[chain];
  const head = await latestBlock(client);
  if (head <= t.to) return t;
  const logs = await getLogsChunked(
    client,
    { address: ctx.deployment.chains[chain].hook, topics: [HOOK_EVENTS.map(hookEvent)], fromBlock: t.to + 1n, toBlock: head },
    { maxRange: rangeOf(ctx, chain), concurrency: ctx.concurrency ?? 4 },
  );
  const next = { ...t, settles: new Set(t.settles), to: head };
  tallyHook(next, logs);
  return next;
}

async function scanRc(ctx: ReadContext, t: RcTally): Promise<RcTally> {
  const lasna = ctx.clients.lasna;
  const head = await latestBlock(lasna);
  if (head <= t.to) return t;
  const logs = await getLogsChunked(
    lasna,
    { address: ctx.deployment.lasna.rc, topics: [RC_EVENTS.map(rcEvent)], fromBlock: t.to + 1n, toBlock: head },
    { maxRange: rangeOf(ctx, 'lasna'), concurrency: ctx.concurrency ?? 4 },
  );
  const next = { ...t, to: head };
  tallyRc(next, logs);
  return next;
}

/**
 * Event counts since each contract's deploy block, across both hooks and the clearing contract. Pass the same
 * `cache` again to count only what happened since; it is updated only once every scan has succeeded.
 */
export async function scoreboard(ctx: ReadContext, cache: ScoreCache = newScoreCache(ctx)): Promise<Scoreboard> {
  const [base, unichain, rc] = await Promise.all([
    scanHook(ctx, CHAIN_KEYS[0], cache.hooks.base),
    scanHook(ctx, CHAIN_KEYS[1], cache.hooks.unichain),
    scanRc(ctx, cache.rc),
  ]);
  cache.hooks = { base, unichain };
  cache.rc = rc;
  const sum = (k: 'orders' | 'filled' | 'refunded' | 'reclaimed' | 'skipped') => base[k] + unichain[k];
  return {
    orders: sum('orders'),
    filled: sum('filled'),
    refunded: sum('refunded'),
    reclaimed: sum('reclaimed'),
    skipped: sum('skipped'),
    stuckOrders: rc.stuckOrders,
    stuckCallbacks: rc.stuckCallbacks,
    clearFailed: rc.clearFailed,
    batches: rc.batches,
  };
}
