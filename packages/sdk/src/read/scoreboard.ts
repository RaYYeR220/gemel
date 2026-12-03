import type { Log } from 'viem';
import { gemelClearingAbi, gemelHookAbi } from '../abi/index.ts';
import type { ChainKey } from '../results.ts';
import { CHAIN_KEYS, decode, hookEvent, latestBlock, rangeOf, rcEvent, type ReadContext } from './context.ts';
import { getLogsChunked } from './logs.ts';
import { blocksIn } from './time.ts';
import type { Scoreboard } from './types.ts';

/**
 * Every scan reaches back this far behind the block the last one counted to: a balanced endpoint can answer
 * `eth_blockNumber` from a node a few blocks ahead of the one answering `eth_getLogs`, which then silently leaves out
 * the newest blocks. Logs seen before are recognised by transaction and position and counted once.
 */
export const RESCAN_SEC = 30;

interface Seen {
  /** Logs already counted in the rescanned tail, by `tx:logIndex`, with their block. */
  tail: Map<string, bigint>;
}

interface HookTally extends Seen {
  /** Last block scanned. */
  to: bigint;
  orders: number;
  filled: number;
  refunded: number;
  reclaimed: number;
  skipped: number;
  /** Settlements already counted: a resend repeats `SettlementApplied`, which must count once. */
  settles: Set<bigint>;
}

interface RcTally extends Seen {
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
    tail: new Map(),
  });
  return {
    hooks: { base: hook('base'), unichain: hook('unichain') },
    rc: { to: ctx.deployment.lasna.deployBlock - 1n, stuckOrders: 0, stuckCallbacks: 0, clearFailed: 0, batches: 0, tail: new Map() },
  };
}

const HOOK_EVENTS = ['OrderPlaced', 'SettlementApplied', 'FillSkipped', 'OrderReclaimed'];
const RC_EVENTS = ['OrderStuck', 'CallbackStuck', 'ClearFailed', 'BatchCleared'];

/** Adds the hook events in `logs` to `t`, in place. */
export function tallyHook(t: Omit<HookTally, 'to' | 'tail'>, logs: readonly Log[]): void {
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
export function tallyRc(t: Omit<RcTally, 'to' | 'tail'>, logs: readonly Log[]): void {
  for (const l of logs) {
    const name = decode(gemelClearingAbi, l)?.eventName;
    if (name === 'OrderStuck') t.stuckOrders++;
    else if (name === 'CallbackStuck') t.stuckCallbacks++;
    else if (name === 'ClearFailed') t.clearFailed++;
    else if (name === 'BatchCleared') t.batches++;
  }
}

/**
 * Scans `[to − rescan + 1, head]` (never before `deployBlock`) and returns the logs not counted before, with the
 * tail and the new `to` to keep: the tail holds what was counted in the blocks the next scan will see again.
 */
async function scanTail(
  ctx: ReadContext,
  net: ChainKey | 'lasna',
  q: { address: `0x${string}`; topics: `0x${string}`[] },
  deployBlock: bigint,
  prev: Seen & { to: bigint },
): Promise<{ fresh: Log[]; tail: Map<string, bigint>; to: bigint } | undefined> {
  const client = ctx.clients[net];
  const head = await latestBlock(client);
  if (head <= prev.to) return undefined;
  const rescan = blocksIn(net, RESCAN_SEC);
  const from = prev.to - rescan + 1n > deployBlock ? prev.to - rescan + 1n : deployBlock;
  const logs = await getLogsChunked(
    client,
    { address: q.address, topics: [q.topics], fromBlock: from, toBlock: head },
    { maxRange: rangeOf(ctx, net), concurrency: ctx.concurrency ?? 4 },
  );
  const tail = new Map(prev.tail);
  const fresh: Log[] = [];
  for (const l of logs) {
    const id = `${l.transactionHash}:${l.logIndex}`;
    if (tail.has(id)) continue;
    tail.set(id, l.blockNumber!);
    fresh.push(l);
  }
  const keepFrom = head - rescan + 1n;
  for (const [id, block] of tail) if (block < keepFrom) tail.delete(id);
  return { fresh, tail, to: head };
}

async function scanHook(ctx: ReadContext, chain: ChainKey, t: HookTally): Promise<HookTally> {
  const hook = ctx.deployment.chains[chain];
  const r = await scanTail(ctx, chain, { address: hook.hook, topics: HOOK_EVENTS.map(hookEvent) }, hook.deployBlock, t);
  if (!r) return t;
  const next = { ...t, settles: new Set(t.settles), tail: r.tail, to: r.to };
  tallyHook(next, r.fresh);
  return next;
}

async function scanRc(ctx: ReadContext, t: RcTally): Promise<RcTally> {
  const lasna = ctx.deployment.lasna;
  const r = await scanTail(ctx, 'lasna', { address: lasna.rc, topics: RC_EVENTS.map(rcEvent) }, lasna.deployBlock, t);
  if (!r) return t;
  const next = { ...t, tail: r.tail, to: r.to };
  tallyRc(next, r.fresh);
  return next;
}

/**
 * Event counts since each contract's deploy block, across both hooks and the clearing contract. Pass the same
 * `cache` again to count only what happened since (each source rescans its last `RESCAN_SEC` of blocks, so a log
 * a trailing endpoint left out is counted on the next call, and only once); the cache is updated only once every
 * scan has succeeded.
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
