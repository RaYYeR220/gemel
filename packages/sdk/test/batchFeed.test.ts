import type { Log } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { batchFeedFrom, batchIsFinal, type BatchSource } from '../src/read/batches.ts';
import type { BatchView, OrderTrace } from '../src/read/types.ts';

/** A `BatchCleared` log for batch `id` in Lasna block `block`. */
const log = (id: number, block: number): Log =>
  ({ blockNumber: BigInt(block), logIndex: 0, topics: ['0x00', `0x${id.toString(16).padStart(64, '0')}`] }) as unknown as Log;

const order = (outcome: OrderTrace['outcome']) => ({ outcome }) as OrderTrace;
const view = (id: number, settled: boolean): BatchView =>
  ({
    batchId: BigInt(id),
    settles: [{ chain: 'base', settleId: BigInt(id), ...(settled ? { appliedTx: '0xab' } : {}) }],
    orders: [order(settled ? 'filled' : 'pending')],
  }) as unknown as BatchView;

/** A chain holding `chainLogs`, its head at `head.n`; `settled(id)` says whether a batch's view is final yet. */
function chain(chainLogs: Log[], settled: (id: number) => boolean) {
  const head = { n: 1000n };
  let t = 0;
  const src: BatchSource = {
    deployBlock: 100n,
    head: vi.fn(async () => head.n),
    backward: vi.fn(async (from: bigint, to: bigint, enough: (l: Log[]) => boolean) => {
      const out: Log[] = [];
      for (let hi = to; hi >= from; hi -= 100n) {
        const lo = hi - 99n > from ? hi - 99n : from;
        out.unshift(...chainLogs.filter((l) => l.blockNumber! >= lo && l.blockNumber! <= hi));
        if (enough(out)) break;
      }
      return out;
    }),
    forward: vi.fn(async (from: bigint, to: bigint) => chainLogs.filter((l) => l.blockNumber! >= from && l.blockNumber! <= to)),
    view: vi.fn(async (l: Log) => {
      const id = Number(BigInt(l.topics[1]!));
      return view(id, settled(id));
    }),
    now: () => t,
  };
  return { src, head, tick: (ms: number) => (t += ms) };
}

const ids = (vs: BatchView[]) => vs.map((v) => Number(v.batchId));

describe('batch feed', () => {
  it('batchFeed_sameAnswerAsAFullRead_newestFirst', async () => {
    const c = chain([log(1, 150), log(2, 400), log(3, 990)], () => true);
    const feed = batchFeedFrom(c.src);
    expect(ids(await feed.recent(2))).toEqual([3, 2]);
    expect(ids(await feed.recent(5))).toEqual([3, 2, 1]);
  });

  it('batchFeed_laterCallsScanOnlyNewBlocks_andReuseFinalViews', async () => {
    const all = [log(1, 150), log(2, 400), log(3, 990)];
    const c = chain(all, () => true);
    const feed = batchFeedFrom(c.src);
    await feed.recent(3);
    expect(c.src.view).toHaveBeenCalledTimes(3);
    all.push(log(4, 1005));
    c.head.n = 1010n;
    expect(ids(await feed.recent(3))).toEqual([4, 3, 2]);
    expect(c.src.forward).toHaveBeenCalledTimes(1);
    expect(c.src.forward).toHaveBeenLastCalledWith(1001n, 1010n);
    expect(c.src.backward).toHaveBeenCalledTimes(1);
    // Only the new batch was traced; 3 and 2 were final.
    expect(c.src.view).toHaveBeenCalledTimes(4);
    // Nothing new: no scan beyond the head, no trace at all.
    await feed.recent(3);
    expect(c.src.view).toHaveBeenCalledTimes(4);
  });

  it('batchFeed_retracesUnsettledBatchUntilFinal', async () => {
    const done = new Set<number>();
    const c = chain([log(1, 995)], (id) => done.has(id));
    const feed = batchFeedFrom(c.src);
    const [first] = await feed.recent(1);
    expect(batchIsFinal(first)).toBe(false);
    await feed.recent(1);
    expect(c.src.view).toHaveBeenCalledTimes(2);
    done.add(1);
    const [settled] = await feed.recent(1);
    expect(batchIsFinal(settled)).toBe(true);
    await feed.recent(1);
    expect(c.src.view).toHaveBeenCalledTimes(3);
  });

  it('batchFeed_oldUnsettledBatchRecheckedAtMostEvery30s', async () => {
    const c = chain([log(1, 200)], () => false);
    const feed = batchFeedFrom(c.src);
    await feed.recent(1);
    c.tick(10_000);
    await feed.recent(1);
    expect(c.src.view).toHaveBeenCalledTimes(1);
    c.tick(25_000);
    await feed.recent(1);
    expect(c.src.view).toHaveBeenCalledTimes(2);
  });

  it('batchFeed_largerLimitReadsFurtherBack', async () => {
    const c = chain([log(1, 120), log(2, 950), log(3, 990)], () => true);
    const feed = batchFeedFrom(c.src);
    expect(ids(await feed.recent(2))).toEqual([3, 2]);
    expect(ids(await feed.recent(3))).toEqual([3, 2, 1]);
    expect(c.src.backward).toHaveBeenCalledTimes(2);
  });

  it('batchFeed_callsRunOneAtATime', async () => {
    const c = chain([log(1, 990)], () => true);
    const feed = batchFeedFrom(c.src);
    const [a, b] = await Promise.all([feed.recent(1), feed.recent(1)]);
    expect(ids(a)).toEqual([1]);
    expect(ids(b)).toEqual([1]);
    expect(c.src.view).toHaveBeenCalledTimes(1);
    expect(c.src.backward).toHaveBeenCalledTimes(1);
  });
});
