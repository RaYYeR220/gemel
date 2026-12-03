import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LatencyResult,
  MIN_BUY_IN,
  MIN_SELL_IN,
  type ChainKey,
  type Hex,
  type OrderTrace,
  type PlacedOrder,
  type Quote,
  type SwapParams,
} from '@gemel/sdk';
import { appendRow, readRows, rowFromLine, rowToLine, type OrderRow } from '../src/latency/rows.ts';
import { RcFloorReached, runScenario, type LatencyClient } from '../src/latency/runner.ts';
import { BASE_AFTER_UNICHAIN_MS, buildPilot, buildScenario, minimumFor, type ScheduledOrder } from '../src/latency/scenario.ts';
import { percentile, summarize, type SummaryMeta } from '../src/latency/summary.ts';
import { renderLatencyDoc, sec } from '../src/latency/render.ts';

const LREACT = 10n ** 18n;
const tx = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

/** A trace as the joiner returns it; `over` picks the outcome and the batch. */
function trace(chain: ChainKey, id: number, over: Partial<OrderTrace> & { cross?: boolean; batchId?: bigint } = {}): OrderTrace {
  const origin = 1_000_000 + id * 10_000;
  const latency = 2_000 + id * 100;
  const { cross, batchId, ...rest } = over;
  return {
    chain,
    orderId: BigInt(id),
    isBuy: id % 2 === 0,
    amountIn: 200_000n,
    originTx: tx(id),
    originBlock: 100n + BigInt(id),
    originTsMs: origin,
    seen: { lasnaBlock: 500n + BigInt(id), lasnaTx: tx(1000 + id) },
    batch: { batchId: batchId ?? BigInt(id), lasnaBlock: 501n + BigInt(id), lasnaTx: tx(2000 + id), priceX96: 7n << 96n, crossChain: !!cross },
    settle: { settleId: BigInt(id), tx: tx(3000 + id), block: 110n + BigInt(id), tsMs: origin + latency },
    skips: 0,
    outcome: 'filled',
    amountOut: 123n,
    latencyMs: latency,
    resolutionMs: chain === 'base' ? 200 : 1000,
    ...rest,
  };
}

const row = (key: string, phase: OrderRow['phase'], t: OrderTrace, group?: string): OrderRow => ({
  key,
  phase,
  chain: t.chain,
  side: t.isBuy ? 'buy' : 'sell',
  amountIn: t.amountIn,
  outcome: t.outcome,
  trace: t,
  orderId: t.orderId,
  originTx: t.originTx,
  sentAtMs: t.originTsMs - 500,
  ...(group ? { group } : {}),
});

const META: SummaryMeta = {
  generatedAt: '2026-12-03T00:00:00.000Z',
  gitSha: 'test',
  inputs: {},
  instance: 'main',
  batchBlocks: 1,
  pollMs: 500,
  lreact: { startWei: '0', endWei: '0', spentWei: '0', orders: 0, perOrder: null, pilot: null },
  method: 'test',
  context: { keeper: { ms: 1, source: 'test' }, legacyBlockSec: 7, text: 'test' },
};

describe('scenario', () => {
  it('scenario_counts', () => {
    const plan = buildScenario(1_000_000);
    const by = (p: string) => plan.filter((o) => o.phase === p).length;
    expect([by('A'), by('B'), by('C')]).toEqual([120, 60, 50]);
    // Drain orders are sized from live custody when they are sent; the schedule holds none.
    expect(by('D')).toBe(0);
    expect(new Set(plan.map((o) => o.key)).size).toBe(plan.length);
    for (const o of plan) expect(o.amountIn).toBeGreaterThanOrEqual(minimumFor(o.side));
    expect(minimumFor('buy')).toBe(MIN_BUY_IN);
    expect(minimumFor('sell')).toBe(MIN_SELL_IN);
    // Each chain alternates sides in the solo phase, and the whole run is close to balanced per chain.
    for (const chain of ['base', 'unichain'] as const) {
      const solo = plan.filter((o) => o.phase === 'A' && o.chain === chain).map((o) => o.side);
      for (let i = 1; i < solo.length; i++) expect(solo[i]).not.toBe(solo[i - 1]);
      const buys = plan.filter((o) => o.chain === chain && o.side === 'buy').length;
      const sells = plan.filter((o) => o.chain === chain && o.side === 'sell').length;
      expect(Math.abs(buys - sells)).toBeLessThanOrEqual(1);
    }
    const pilot = buildPilot(1_000_000);
    expect(pilot.length).toBe(10);
    expect(new Set(pilot.map((o) => o.phase))).toEqual(new Set(['A', 'B', 'C']));
  });

  it('scenario_pairTiming', () => {
    const plan = buildScenario(1_234_567);
    const pairs = new Map<string, ScheduledOrder[]>();
    for (const o of plan.filter((o) => o.phase === 'B')) pairs.set(o.group!, [...(pairs.get(o.group!) ?? []), o]);
    expect(pairs.size).toBe(30);
    for (const [, [a, b]] of pairs) {
      const u = a.chain === 'unichain' ? a : b;
      const base = a.chain === 'base' ? a : b;
      expect(u.atMs % 1000).toBe(50);
      expect(base.atMs).toBe(u.atMs + BASE_AFTER_UNICHAIN_MS);
      expect(u.side).not.toBe(base.side);
    }
    // Bursts follow the same rule, and each burst nets out across the two chains.
    const bursts = new Map<string, ScheduledOrder[]>();
    for (const o of plan.filter((o) => o.phase === 'C')) bursts.set(o.group!, [...(bursts.get(o.group!) ?? []), o]);
    for (const [, g] of bursts) {
      expect(g.length).toBe(10);
      for (const o of g) expect(o.atMs % 1000).toBe(o.chain === 'unichain' ? 50 : 750);
      expect(g.filter((o) => o.side === 'buy').length).toBe(5);
    }
  });
});

describe('summary', () => {
  it('percentile_nearestRank', () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(xs, 50)).toBe(50);
    expect(percentile(xs, 95)).toBe(95);
    expect(percentile(xs, 99)).toBe(99);
    expect(percentile([7], 50)).toBe(7);
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(() => percentile([], 50)).toThrow(RangeError);

    const rows = Array.from({ length: 99 }, (_, i) => row(`A-${i}`, 'A', trace('base', i + 1)));
    const r = summarize(rows, [], META);
    expect(r.paths['base-solo'].n).toBe(99);
    expect(r.paths['base-solo'].p99Ms).toBeNull();
    const r100 = summarize([...rows, row('A-99', 'A', trace('base', 100))], [], META);
    expect(r100.paths['base-solo'].p99Ms).toBe(2_000 + 99 * 100);
  });

  it('summary_countsRefundsSeparately', () => {
    const refunded = trace('base', 4, { outcome: 'refunded', latencyMs: undefined, refundLatencyMs: 31_000, amountOut: 0n });
    const stuck = trace('base', 5, { outcome: 'stuck', latencyMs: undefined, settle: undefined, batch: undefined });
    const rows = [1, 2, 3].map((i) => row(`A-${i}`, 'A', trace('base', i))).concat([row('A-4', 'A', refunded), row('A-5', 'A', stuck)]);
    const r = summarize(rows, [], META);
    expect(r.n).toBe(3);
    expect(r.outcomes).toEqual({ filled: 3, refunded: 1, reclaimed: 0, stuck: 1, pending: 0 });
    expect(r.paths['base-solo'].n).toBe(3);
    expect(r.paths['base-solo'].minMs).toBe(2_100);
    expect(r.paths['base-solo'].maxMs).toBe(2_300);
    expect(r.others.map((o) => [o.key, o.outcome, o.refundLatencyMs])).toEqual([
      ['A-4', 'refunded', 31_000],
      ['A-5', 'stuck', null],
    ]);
    // An incomplete fill is counted as filled but never sampled.
    const inc = summarize([...rows, row('A-6', 'A', trace('base', 6, { incomplete: true }))], [], META);
    expect(inc.n).toBe(3);
    expect(inc.outcomes.filled).toBe(4);
    expect(inc.incomplete).toBe(1);
    expect(LatencyResult.parse(inc).n).toBe(3);
  });

  it('summary_pathFromBatchNotIntent', () => {
    // Sent as a cross-chain pair, but each order cleared in a batch of its own chain only.
    const b = row('B-0-b', 'B', trace('base', 1, { batchId: 10n }), 'B-0');
    const u = row('B-0-u', 'B', trace('unichain', 2, { batchId: 11n }), 'B-0');
    // A solo order that happened to share a batch with the other chain is netted.
    const a = row('A-0', 'A', trace('unichain', 3, { cross: true, batchId: 12n }));
    const r = summarize([b, u, a], [], META);
    expect(r.samples.find((s) => s.key === 'B-0-b')!.path).toBe('base-solo');
    expect(r.samples.find((s) => s.key === 'B-0-u')!.path).toBe('unichain-solo');
    expect(r.samples.find((s) => s.key === 'A-0')!.path).toBe('unichain-netted');
    expect(r.samples.find((s) => s.key === 'B-0-b')!.phase).toBe('B');
    expect(r.pairs).toEqual({ sent: 1, bothFilled: 1, sameLasnaBlock: 0, sameBatch: 0, split: ['B-0'] });
    expect(r.paths['unichain-netted'].resolutionMs).toBe(1000);
    expect(r.examples['unichain-netted'].map((e) => e.lasnaTx)).toEqual([tx(2003)]);
  });
});

describe('render', () => {
  it('render_numbersFromResult', () => {
    const rows = [1, 2, 3].map((i) => row(`A-${i}`, 'A', trace('base', i, { cross: i === 2, observedAtMs: 1_000_000 + i * 10_000 + 2_500 })));
    const r = summarize(rows, [], META);
    const md = renderLatencyDoc(r, { resultPath: 'results/latency.json', script: 'apps/bench/src/latency/cli.ts' });
    expect(sec(1243)).toBe('1.24 s');
    expect(sec(null)).toBe('–');
    expect(md).toContain(`| Base, batch of Base orders only | 2 | ${sec(r.paths['base-solo'].p50Ms)} |`);
    expect(md).toContain('https://sepolia.basescan.org/tx/' + tx(2));
    expect(md).toContain('https://lasna.reactscan.net/tx/' + tx(2002));
    expect(md).toContain(r.method);
    expect(r.client.byChain!.base).toEqual({ n: 3, p50Ms: 3_000, p95Ms: 3_000 });
    expect(r.client.byChain!.unichain.p50Ms).toBeNull();
    const cut = renderLatencyDoc({ ...r, sent: 3, inputs: { planned: 5, rcFloorLreact: '4' }, lreact: { ...r.lreact, endWei: '3208524600000000000' } }, { resultPath: 'r', script: 's' });
    expect(cut).toContain('3 of the 5 planned orders were sent. The runner sends no further group once the clearing contract holds under 4 lREACT; it held 3.2085 lREACT at the end.');
    expect(renderLatencyDoc(r, { resultPath: 'results/latency.json', script: 'x' })).toBe(renderLatencyDoc(r, { resultPath: 'results/latency.json', script: 'x' }));
  });
});

describe('tails', () => {
  it('summary_tailFromOneBatch', () => {
    // 40 quick fills in their own batches, and one burst batch of 3 slow ones that carries the p95 alone.
    const quick = Array.from({ length: 40 }, (_, i) => row(`A-${i}`, 'A', trace('base', i + 1, { cross: true })));
    const slow = [41, 42, 43].map((id) =>
      row(`C-0-b${id}`, 'C', trace('base', id, { cross: true, batchId: 900n, latencyMs: 7_200, settle: { settleId: 9n, tx: tx(9), block: 177n + BigInt(id), tsMs: 1_000_000 + id * 10_000 + 7_200 } }), 'C-0'),
    );
    const retraced = { ...row('B-1-u', 'B', trace('unichain', 50, { cross: true, batchId: 60n }), 'B-1'), retrace: true as const };
    const pairMate = row('B-1-b', 'B', trace('base', 51, { cross: true, batchId: 61n }), 'B-1');
    const r = summarize([...quick, ...slow, retraced, pairMate], [], { ...META, inputs: { watchTimeoutMs: 120_000 } });
    const t = r.paths['base-netted'].tail!;
    expect(t).toMatchObject({ batchId: 900, group: 'C-0', orderIds: ['41', '42', '43'], latencyMs: 7_200 });
    expect(t.nWithout).toBe(41);
    expect(t.p95WithoutMs).toBe(percentile([...Array.from({ length: 40 }, (_, i) => 2_000 + (i + 1) * 100), 7_100].sort((a, b) => a - b), 95));
    expect(r.pairs.split).toEqual(['B-1']);
    expect(r.samples.find((s) => s.key === 'B-1-u')!.retraced).toBe(true);
    const md = renderLatencyDoc(LatencyResult.parse(r), { resultPath: 'r', script: 's' });
    expect(md).toContain('is one batch (batch 900, the Base half of burst C-0): 3 orders, #41–#43');
    expect(md).toContain(`Without that batch: p95 ${sec(t.p95WithoutMs)} (n 41).`);
    expect(md).toContain('Seen in different Lasna blocks: B-1.');
    expect(md).toContain('1 fills (1 on Unichain) were still served as pending by the public read endpoint when the watch (120 s) gave up');
    expect(md).toMatch(/only \d+(–\d+)? samples lie above it/);
  });
});

describe('rows', () => {
  it('rows_roundTripBigints', () => {
    const r = row('C-0-b0', 'C', trace('base', 7, { cross: true }), 'C-0');
    const back = rowFromLine(rowToLine(r));
    expect(back).toEqual(r);
    expect(typeof back.trace!.batch!.priceX96).toBe('bigint');
  });
});

/** A client that answers instantly, on a clock that only moves when the runner sleeps. */
function fakeClient(opts: { balance?: bigint; failSendOn?: number } = {}) {
  let clock = 1_000_000;
  const sends: { chain: ChainKey; nonce: number; atMs: number }[] = [];
  let next = 1;
  const nonceOf = new Map<Hex, number>();
  const client: LatencyClient = {
    status: async () => ({ rc: { balance: opts.balance ?? 9n * LREACT, debt: 0n } }),
    quote: async () => ({ amountOut: 1_000n, filled: true }) as Quote,
    pendingNonce: async (chain) => (chain === 'base' ? 40 : 70),
    signSwap: async (p: SwapParams, nonce: number) => {
      const raw = tx(nonce * 10 + (p.chain === 'base' ? 1 : 2));
      nonceOf.set(raw, nonce);
      return raw;
    },
    sendSigned: async (chain, raw, sentAtMs) => {
      sends.push({ chain, nonce: nonceOf.get(raw)!, atMs: sentAtMs! });
      if (opts.failSendOn === sends.length) throw new Error('rpc refused');
      const id = next++;
      return { chain, orderId: BigInt(id), txHash: raw, blockNumber: 1n, originTsMs: clock, resolutionMs: 200, sentAtMs: sentAtMs! } as PlacedOrder;
    },
    watchFill: async (chain, orderId) => trace(chain, Number(orderId), { observedAtMs: clock + 2_500 }),
  };
  return { client, sends, now: () => clock, sleep: async (ms: number) => void (clock += ms) };
}

describe('runner', () => {
  let dir: string;
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));
  const jsonl = () => join((dir = mkdtempSync(join(tmpdir(), 'gemel-lat-'))), 'orders.jsonl');

  it('runner_stopsBelowRcFloor', async () => {
    const f = fakeClient({ balance: 29n * 10n ** 17n });
    const path = jsonl();
    await expect(
      runScenario(f.client, buildPilot(f.now()), { pilot: true, jsonl: path, rcFloorWei: 3n * LREACT, now: f.now, sleep: f.sleep }),
    ).rejects.toBeInstanceOf(RcFloorReached);
    expect(f.sends).toHaveLength(0);
    expect(readRows(path)).toHaveLength(0);
  });

  it('runner_resumesFromJsonl', async () => {
    const f = fakeClient();
    const path = jsonl();
    const plan = buildPilot(f.now());
    for (const o of plan.slice(0, 5)) {
      appendRow(path, row(o.key, o.phase, trace(o.chain, 90 + plan.indexOf(o)), o.group));
    }
    const report = await runScenario(f.client, plan, { pilot: true, jsonl: path, rcFloorWei: 3n * LREACT, now: f.now, sleep: f.sleep });
    expect(report.skipped).toBe(5);
    expect(f.sends).toHaveLength(5);
    const rows = readRows(path);
    expect(rows).toHaveLength(10);
    expect(new Set(rows.map((r) => r.key))).toEqual(new Set(plan.map((o) => o.key)));
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(10);
  });

  it('runner_noncesInOrderAndTimingKept', async () => {
    const f = fakeClient();
    const path = jsonl();
    const plan = buildPilot(f.now());
    await runScenario(f.client, plan, { pilot: true, jsonl: path, rcFloorWei: 3n * LREACT, now: f.now, sleep: f.sleep });
    for (const chain of ['base', 'unichain'] as const) {
      const n = f.sends.filter((s) => s.chain === chain).map((s) => s.nonce);
      const start = chain === 'base' ? 40 : 70;
      expect(n).toEqual(Array.from({ length: n.length }, (_, i) => start + i));
    }
    // Each order goes at its slot; the pair's Base swap 700 ms after its Unichain swap, which sits at :050.
    const pairSends = f.sends.slice(4, 6);
    expect(pairSends.map((s) => s.chain)).toEqual(['unichain', 'base']);
    expect(pairSends[0].atMs % 1000).toBe(50);
    expect(pairSends[1].atMs - pairSends[0].atMs).toBe(BASE_AFTER_UNICHAIN_MS);
    const rows = readRows(path);
    expect(rows.every((r) => r.outcome === 'filled' && r.trace)).toBe(true);
  });

  it('runner_lateStartKeepsSpacing', async () => {
    const f = fakeClient();
    const path = jsonl();
    // Built 12 s before the run starts: every group is late.
    const plan = buildPilot(f.now() - 12_000);
    await runScenario(f.client, plan, { pilot: true, jsonl: path, rcFloorWei: 3n * LREACT, now: f.now, sleep: f.sleep });
    const sentAt = new Map(readRows(path).map((r) => [r.key, r.sentAtMs!]));
    const gaps = (a: string, b: string) => sentAt.get(b)! - sentAt.get(a)!;
    const planned = (a: string, b: string) => plan.find((o) => o.key === b)!.atMs - plan.find((o) => o.key === a)!.atMs;
    for (const [a, b] of [['pilot-A-0', 'pilot-A-1'], ['pilot-A-3', 'pilot-B-0-u'], ['pilot-B-0-u', 'pilot-B-0-b'], ['pilot-B-0-u', 'pilot-C-0-u0']]) {
      expect(gaps(a, b), `${a} → ${b}`).toBe(planned(a, b));
    }
    expect(sentAt.get('pilot-B-0-u')! % 1000).toBe(50);
    expect(sentAt.get('pilot-A-0')! - f.now()).toBeLessThan(0);
  });

  it('runner_refusedSendRereadsNonce', async () => {
    const f = fakeClient({ failSendOn: 1 });
    const path = jsonl();
    await runScenario(f.client, buildPilot(f.now()), { pilot: true, jsonl: path, rcFloorWei: 3n * LREACT, now: f.now, sleep: f.sleep });
    const rows = readRows(path);
    expect(rows.filter((r) => r.outcome === 'send-failed')).toHaveLength(1);
    // The next Base order is signed at the pending count again (40), not at 41.
    const base = f.sends.filter((s) => s.chain === 'base').map((s) => s.nonce);
    expect(base.slice(0, 2)).toEqual([40, 40]);
  });
});
