// Turns recorded orders into the latency result: samples only from complete fills, everything else counted.
import {
  latencySample,
  type ChainKey,
  type LatencyExample,
  type LatencyOther,
  type LatencyPath,
  type LatencyResult,
  type LatencySample,
  type LatencyStats,
  type MoveTrace,
  type OrderTrace,
} from '@gemel/sdk';
import type { OrderRow } from './rows.ts';
import type { Phase } from './scenario.ts';

export const PATHS: readonly LatencyPath[] = ['base-solo', 'base-netted', 'unichain-solo', 'unichain-netted'];
const PHASES: readonly Phase[] = ['A', 'B', 'C', 'D'];
const CHAINS: readonly ChainKey[] = ['base', 'unichain'];
const RESOLUTION: Record<ChainKey, 200 | 1000> = { base: 200, unichain: 1000 };

/** Nearest-rank percentile of an ascending list: the smallest value with at least p% of the list at or below it. */
export function percentile(sortedMs: readonly number[], p: number): number {
  if (sortedMs.length === 0) throw new RangeError('percentile of an empty list');
  if (!(p > 0 && p <= 100)) throw new RangeError(`percentile ${p} outside (0, 100]`);
  return sortedMs[Math.max(0, Math.ceil((p / 100) * sortedMs.length) - 1)];
}

/** The path is the batch's, never the intent's: netted when the clearing that paid the order also paid the other chain. */
export const pathOf = (t: OrderTrace): LatencyPath => `${t.chain}-${t.batch?.crossChain ? 'netted' : 'solo'}`;

const asc = (xs: number[]) => [...xs].sort((a, b) => a - b);
const pct = (xs: number[], p: number) => (xs.length ? percentile(asc(xs), p) : null);
const blockStats = (xs: number[]) => ({ p50: pct(xs, 50), p95: pct(xs, 95), max: xs.length ? Math.max(...xs) : null });

function stats(samples: LatencySample[], resolutionMs: 200 | 1000): LatencyStats {
  const ms = asc(samples.map((s) => s.latencyMs));
  return {
    n: ms.length,
    p50Ms: pct(ms, 50),
    p95Ms: pct(ms, 95),
    p99Ms: ms.length >= 100 ? percentile(ms, 99) : null,
    minMs: ms.length ? ms[0] : null,
    maxMs: ms.length ? ms[ms.length - 1] : null,
    resolutionMs,
    settleBlocks: blockStats(samples.map((s) => s.settleBlocksAfterOrigin)),
    seenToClearBlocks: blockStats(samples.map((s) => s.seenToClearBlocks)),
  };
}

function sampleOf(row: OrderRow, t: OrderTrace, latencyMs: number): LatencySample {
  const { seen, batch, settle } = t;
  if (!seen || !batch || !settle) throw new Error(`${row.key}: a complete fill without all its legs`);
  const s: LatencySample = {
    key: row.key,
    phase: row.phase,
    chain: t.chain,
    side: t.isBuy ? 'buy' : 'sell',
    path: pathOf(t),
    orderId: t.orderId.toString(),
    amountIn: t.amountIn.toString(),
    amountOut: t.amountOut.toString(),
    originTx: t.originTx,
    originBlock: Number(t.originBlock),
    originTsMs: t.originTsMs,
    seenLasnaBlock: Number(seen.lasnaBlock),
    seenLasnaTx: seen.lasnaTx,
    batchId: Number(batch.batchId),
    clearLasnaBlock: Number(batch.lasnaBlock),
    clearLasnaTx: batch.lasnaTx,
    crossChain: batch.crossChain,
    priceX96: batch.priceX96.toString(),
    settleId: Number(settle.settleId),
    settleTx: settle.tx,
    settleBlock: Number(settle.block),
    settleTsMs: settle.tsMs,
    settleBlocksAfterOrigin: Number(settle.block - t.originBlock),
    seenToClearBlocks: Number(batch.lasnaBlock - seen.lasnaBlock),
    skips: t.skips,
    latencyMs,
    resolutionMs: t.resolutionMs,
    clientMs: row.sentAtMs !== undefined && t.observedAtMs !== undefined ? Math.round(t.observedAtMs - row.sentAtMs) : null,
  };
  if (row.group) s.group = row.group;
  return s;
}

function otherOf(row: OrderRow): LatencyOther {
  const t = row.trace;
  const o: LatencyOther = {
    key: row.key,
    phase: row.phase,
    chain: row.chain,
    side: row.side,
    outcome: row.outcome,
    incomplete: !!t?.incomplete,
    orderId: (t?.orderId ?? row.orderId)?.toString() ?? null,
    originTx: t?.originTx ?? row.originTx ?? null,
    settleTx: t?.settle?.tx ?? null,
    refundLatencyMs: t?.refundLatencyMs ?? null,
  };
  if (row.group) o.group = row.group;
  if (row.error) o.error = row.error;
  return o;
}

/** Three samples nearest the path's median, in send order: typical loops, each with its three transactions. */
function examplesOf(samples: LatencySample[], p50: number | null): LatencyExample[] {
  if (p50 === null) return [];
  return [...samples]
    .sort((a, b) => Math.abs(a.latencyMs - p50) - Math.abs(b.latencyMs - p50) || a.originTsMs - b.originTsMs)
    .slice(0, 3)
    .sort((a, b) => a.originTsMs - b.originTsMs)
    .map((s) => ({ orderId: s.orderId, originTx: s.originTx, lasnaTx: s.clearLasnaTx, settleTx: s.settleTx, latencyMs: s.latencyMs }));
}

export interface SummaryMeta {
  generatedAt: string;
  gitSha: string;
  inputs: Record<string, unknown>;
  instance: 'main' | 'ab7';
  batchBlocks: number;
  pollMs: number;
  lreact: LatencyResult['lreact'];
  method: string;
  context: LatencyResult['context'];
}

/**
 * The latency result for `rows`. A sample is `latencySample(trace)`: a fill with every leg found, measured from the
 * origin block to the settle block on the order's own chain. Refunds, reclaims, stuck, pending and incomplete traces
 * and orders never placed are counted and listed, never sampled. Moves count only once landed.
 */
export function summarize(rows: OrderRow[], moves: MoveTrace[], meta: SummaryMeta): LatencyResult {
  const samples: LatencySample[] = [];
  const others: LatencyOther[] = [];
  const outcomes = { filled: 0, refunded: 0, reclaimed: 0, stuck: 0, pending: 0 };
  const notPlaced = { reverted: 0, sendFailed: 0, signFailed: 0 };
  let incomplete = 0;
  let sent = 0;

  for (const row of rows) {
    if (row.outcome === 'sign-failed') notPlaced.signFailed++;
    else sent++;
    if (row.outcome === 'reverted') notPlaced.reverted++;
    else if (row.outcome === 'send-failed') notPlaced.sendFailed++;
    else if (row.outcome !== 'sign-failed') outcomes[row.outcome]++;

    const t = row.trace;
    if (t?.incomplete) incomplete++;
    const ms = t ? latencySample(t) : undefined;
    if (t && ms !== undefined) samples.push(sampleOf(row, t, ms));
    else others.push(otherOf(row));
  }
  samples.sort((a, b) => a.originTsMs - b.originTsMs);

  const paths = Object.fromEntries(
    PATHS.map((p) => [p, stats(samples.filter((s) => s.path === p), RESOLUTION[p.startsWith('base') ? 'base' : 'unichain'])]),
  ) as LatencyResult['paths'];
  const byPhase = PHASES.flatMap((phase) =>
    CHAINS.flatMap((chain) => {
      const mine = samples.filter((s) => s.phase === phase && s.chain === chain);
      return mine.length ? [{ phase, chain, ...stats(mine, RESOLUTION[chain]) }] : [];
    }),
  );

  const groups = new Map<string, OrderRow[]>();
  for (const r of rows) if (r.group) groups.set(r.group, [...(groups.get(r.group) ?? []), r]);
  const pairs = { sent: 0, bothFilled: 0, sameLasnaBlock: 0, sameBatch: 0 };
  const bursts: LatencyResult['bursts'] = [];
  for (const [group, members] of groups) {
    const filled = members.filter((m) => m.trace && latencySample(m.trace) !== undefined).map((m) => m.trace!);
    if (members[0].phase === 'B') {
      pairs.sent++;
      if (filled.length === 2) {
        pairs.bothFilled++;
        if (filled[0].seen!.lasnaBlock === filled[1].seen!.lasnaBlock) pairs.sameLasnaBlock++;
        if (filled[0].batch!.batchId === filled[1].batch!.batchId) pairs.sameBatch++;
      }
    } else if (members[0].phase === 'C') {
      const batches = new Map<bigint, boolean>();
      for (const t of filled) batches.set(t.batch!.batchId, t.batch!.crossChain);
      bursts.push({
        group,
        sent: members.filter((m) => m.outcome !== 'sign-failed').length,
        filled: filled.length,
        batches: batches.size,
        crossChainBatches: [...batches.values()].filter(Boolean).length,
      });
    }
  }

  const clientOf = (xs: LatencySample[]) => xs.map((s) => s.clientMs).filter((x): x is number => x !== null);
  const client = clientOf(samples);
  const clientChain = (chain: ChainKey) => {
    const ms = clientOf(samples.filter((s) => s.chain === chain));
    return { n: ms.length, p50Ms: pct(ms, 50), p95Ms: pct(ms, 95) };
  };
  const landed = (asset: MoveTrace['asset']) => moves.filter((m) => m.asset === asset && m.status === 'in' && m.latencyMs !== undefined).map((m) => m.latencyMs!);
  const firstMs = Math.min(...rows.flatMap((r) => (r.trace ? [r.trace.originTsMs] : [])));
  const lastMs = Math.max(...rows.flatMap((r) => (r.trace ? [r.trace.settle?.tsMs ?? r.trace.originTsMs] : [])));
  const window = Number.isFinite(firstMs) ? { fromSec: Math.floor(firstMs / 1000), toSec: Math.ceil(lastMs / 1000) } : { fromSec: 0, toSec: 0 };

  return {
    schema: 'gemel.latency/1',
    generatedAt: meta.generatedAt,
    gitSha: meta.gitSha,
    inputs: meta.inputs,
    instance: meta.instance,
    batchBlocks: meta.batchBlocks,
    window,
    n: samples.length,
    sent,
    outcomes,
    incomplete,
    notPlaced,
    paths,
    byPhase,
    pairs,
    bursts,
    lasna: { seenToClearBlocks: blockStats(samples.map((s) => s.seenToClearBlocks)) },
    client: {
      n: client.length,
      p50Ms: pct(client, 50),
      p95Ms: pct(client, 95),
      pollMs: meta.pollMs,
      byChain: { base: clientChain('base'), unichain: clientChain('unichain') },
    },
    moves: {
      gETH: { n: landed('gETH').length, p50Ms: pct(landed('gETH'), 50) },
      USDC: { n: landed('USDC').length, p50Ms: pct(landed('USDC'), 50) },
    },
    lreact: meta.lreact,
    examples: Object.fromEntries(PATHS.map((p) => [p, examplesOf(samples.filter((s) => s.path === p), paths[p].p50Ms)])) as LatencyResult['examples'],
    samples,
    others,
    method: meta.method,
    context: meta.context,
  };
}
