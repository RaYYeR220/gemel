import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrderNotFound, type Gemel } from '@gemel/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toDTO } from '@/lib/dto';
import { GRACE_MS, cacheConfig, cached, cacheSize, clock, negativeSize, resetCache, settleRefreshes } from '@/lib/server/cache';
import { readFixture } from '@/lib/server/gemel';
import { RESULT_NAMES, readResult } from '@/lib/server/results';

const hoisted = vi.hoisted(() => ({ current: undefined as unknown as Partial<Gemel> }));
vi.mock('@/lib/server/gemel', async (orig) => ({
  ...(await orig<typeof import('@/lib/server/gemel')>()),
  getGemel: () => hoisted.current as Gemel,
}));

const { GET: getState } = await import('@/app/api/state/route');
const { GET: getBatches } = await import('@/app/api/batches/route');
const { GET: getMoves } = await import('@/app/api/moves/route');
const { GET: getOrder } = await import('@/app/api/order/[chain]/[id]/route');
const { GET: getResult } = await import('@/app/api/results/[name]/route');

// Large enough that the synthetic order fixtures (ids +1000..+3000) count as placed.
const PLACED = 10_000;
const fixtureGemel = (over: Partial<Gemel> = {}): Partial<Gemel> => ({
  status: async () => readFixture('status'),
  scoreboard: async () => ({ ...readFixture<object>('scoreboard'), orders: PLACED }) as never,
  recentBatches: async (n: number) => readFixture<never[]>('batches').slice(0, n),
  inventoryMoves: async (n: number) => readFixture<never[]>('moves').slice(0, n),
  traceOrder: async (chain, id) => {
    for (const name of ['order-filled', 'order-refunded', 'order-pending', 'order-stuck']) {
      const t = readFixture<{ chain: string; orderId: bigint }>(name);
      if (t.chain === chain && t.orderId === id) return t as never;
    }
    throw new OrderNotFound(chain, id);
  },
  ...over,
});

const req = (path: string) => new Request(`http://x${path}`);
const params = <T>(p: T) => ({ params: Promise.resolve(p) });
let now = 1_000_000;

beforeEach(() => {
  resetCache();
  now = 1_000_000;
  clock.now = () => now;
  hoisted.current = fixtureGemel();
});

describe('state', () => {
  it('state_dto_serializesBigint', async () => {
    const res = await getState();
    const text = await res.text();
    expect(() => JSON.stringify(JSON.parse(text))).not.toThrow();
    const body = JSON.parse(text);
    expect(body.reserves.base).toMatch(/^\d+$/);
    expect(body.rc.batchId).toMatch(/^\d+$/);
    expect(body.stale).toBe(false);
    expect(body.scoreboard.orders).toEqual(expect.any(Number));
    expect(() => JSON.stringify(toDTO(readFixture('status')))).not.toThrow();
    expect(() => JSON.stringify(readFixture('status'))).toThrow(); // the raw value does hold bigints
  });

  it('state_rpcError_returnsStaleFlag', async () => {
    const first = await (await getState()).json();
    expect(first.stale).toBe(false);
    now += 5000;
    hoisted.current = fixtureGemel({ status: async () => Promise.reject(new Error('rpc down')) });
    // The expired value is answered at once while the refresh runs; a failed refresh inside the grace window is a
    // hiccup, not stale data.
    expect((await (await getState()).json()).stale).toBe(false);
    await settleRefreshes();
    expect((await (await getState()).json()).stale).toBe(false);
    // Still failing once the last good read is older than the grace: stale, with the last good figures.
    now = first.asOfMs + GRACE_MS + 1;
    await getState();
    await settleRefreshes();
    const res = await getState();
    expect(res.status).toBe(200);
    const second = await res.json();
    expect(second.stale).toBe(true);
    expect(second.staleSinceMs).toBe(first.asOfMs);
    expect(second.reserves).toEqual(first.reserves);
    expect(second.rc.batchId).toBe(first.rc.batchId);
  });

  it('state_noCache_503', async () => {
    hoisted.current = fixtureGemel({ status: async () => Promise.reject(new Error('rpc down')) });
    const res = await getState();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'rpc-unavailable' });
  });

  it('state_reusesValueWithinTtl', async () => {
    const status = vi.fn(async () => readFixture<never>('status'));
    hoisted.current = fixtureGemel({ status });
    await getState();
    now += 500;
    await getState();
    expect(status).toHaveBeenCalledTimes(1);
    now += 600;
    await getState();
    expect(status).toHaveBeenCalledTimes(2);
  });
});

describe('batches and moves', () => {
  it('batches_limitClamped', async () => {
    const seen: number[] = [];
    hoisted.current = fixtureGemel({
      recentBatches: async (n) => {
        seen.push(n);
        return readFixture<never[]>('batches').slice(0, n);
      },
    });
    const big = await (await getBatches(req('/api/batches?limit=500'))).json();
    expect(seen).toEqual([50]);
    expect(big.batches.length).toBeLessThanOrEqual(50);
    const dflt = await getBatches(req('/api/batches'));
    expect(dflt.status).toBe(200);
    expect(seen).toEqual([50, 20]);
    const bad = await getBatches(req('/api/batches?limit=abc'));
    expect(bad.status).toBe(400);
    const one = await (await getBatches(req('/api/batches?limit=0'))).json();
    expect(one.batches.length).toBe(1);
  });

  it('batches_dtoCarriesNoRawBigint', async () => {
    const body = await (await getBatches(req('/api/batches?limit=3'))).json();
    expect(body.batches[0].batchId).toMatch(/^\d+$/);
    expect(body.batches[0].orders[0].orderId).toMatch(/^\d+$/);
  });

  it('moves_limitValidated', async () => {
    expect((await getMoves(req('/api/moves?limit=x'))).status).toBe(400);
    expect((await getMoves(req('/api/moves?limit=5'))).status).toBe(200);
  });
});

describe('order', () => {
  const id = (name: string) => String(readFixture<{ orderId: bigint }>(name).orderId);
  const chain = (name: string) => readFixture<{ chain: string }>(name).chain;

  it('order_badChain_400', async () => {
    const res = await getOrder(req('/x'), params({ chain: 'solana', id: '1' }));
    expect(res.status).toBe(400);
    const res2 = await getOrder(req('/x'), params({ chain: 'base', id: '-1' }));
    expect(res2.status).toBe(400);
  });

  it('order_unknown_404', async () => {
    const res = await getOrder(req('/x'), params({ chain: 'base', id: '999999999' }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not-found' });
  });

  it('order_latencyOnlyForCompleteFills', async () => {
    const get = async (name: string) =>
      (await (await getOrder(req('/x'), params({ chain: chain(name), id: id(name) }))).json()).trace;
    const filled = await get('order-filled');
    expect(filled.latencyMs).toEqual(expect.any(Number));
    expect(filled.orderId).toMatch(/^\d+$/);
    const refunded = await get('order-refunded');
    expect(refunded.outcome).toBe('refunded');
    expect(refunded).not.toHaveProperty('latencyMs');
    expect((await get('order-pending')).outcome).toBe('pending');
    expect((await get('order-stuck')).outcome).toBe('stuck');
  });

  it('order_incompleteFill_hasNoLatency', async () => {
    const t = readFixture<{ chain: string; orderId: bigint }>('order-filled');
    hoisted.current = fixtureGemel({ traceOrder: async () => ({ ...t, incomplete: true }) as never });
    const body = await (await getOrder(req('/x'), params({ chain: t.chain, id: String(t.orderId) }))).json();
    expect(body.trace.incomplete).toBe(true);
    expect(body.trace).not.toHaveProperty('latencyMs');
  });

  it('order_terminalCachedAnHour_pendingHalfSecond', async () => {
    const traceOrder = vi.fn(fixtureGemel().traceOrder!);
    hoisted.current = fixtureGemel({ traceOrder });
    const call = (name: string) => getOrder(req('/x'), params({ chain: chain(name), id: id(name) }));
    await call('order-filled');
    now += 3_000_000;
    await call('order-filled');
    expect(traceOrder).toHaveBeenCalledTimes(1);
    await call('order-pending');
    now += 600;
    await call('order-pending');
    expect(traceOrder).toHaveBeenCalledTimes(3);
  });
});

describe('results', () => {
  it('results_unknownName_404', async () => {
    const res = await getResult(req('/x'), params({ name: 'nope' }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'unknown' });
  });

  it('results_controlSlice_servedFromTheSyncedFile', async () => {
    const res = await getResult(req('/x'), params({ name: 'control-slice' }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { schema: string; keptMet: boolean; summary: { keptPairs: number } };
    expect(body.schema).toBe('gemel.controlslice/1');
    expect(body.summary.keptPairs).toBeGreaterThan(0);
    expect(body.keptMet).toBe(false);
  });

  it('results_knownButMissing_notMeasured', async () => {
    const missing = RESULT_NAMES.find((n) => readResult(n) === undefined);
    if (missing) {
      const res = await getResult(req('/x'), params({ name: missing }));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not-measured' });
    }
    // Every result may be synced by now: a known name with no file still reads as not measured.
    expect(readResult('safety', join(tmpdir(), 'gemel-no-results'))).toBeUndefined();
  });

  it('results_synced_servedWithMaxAge', async () => {
    const res = await getResult(req('/x'), params({ name: 'replay' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    expect(await res.json()).toHaveProperty('schema');
  });
});

describe('cache', () => {
  it('cached_sharesOneInflightRead', async () => {
    let calls = 0;
    const fn = async () => ++calls;
    const [a, b] = await Promise.all([cached('k', 1000, fn), cached('k', 1000, fn)]);
    expect(calls).toBe(1);
    expect(a.value).toBe(b.value);
  });
});

describe('cache more', () => {
  it('state_twoFailures_keepFirstStaleSince_thenRecovers', async () => {
    const first = await (await getState()).json();
    const down = fixtureGemel({ status: async () => Promise.reject(new Error('x')) });
    hoisted.current = down;
    now += 2000;
    await getState();
    await settleRefreshes();
    // Two failures inside the grace window: not stale.
    expect((await (await getState()).json()).stale).toBe(false);
    now = first.asOfMs + GRACE_MS + 1_000;
    await getState();
    await settleRefreshes();
    const a = await (await getState()).json();
    now += 2000;
    await getState();
    await settleRefreshes();
    const b = await (await getState()).json();
    expect(a.stale && b.stale).toBe(true);
    expect(a.staleSinceMs).toBe(first.asOfMs);
    expect(b.staleSinceMs).toBe(first.asOfMs);
    // The refresh b set off (still failing) runs through the shared layer; let it finish before the chain recovers.
    await settleRefreshes();
    hoisted.current = fixtureGemel();
    now += 2000;
    await getState();
    await settleRefreshes();
    const c = await (await getState()).json();
    expect(c.stale).toBe(false);
    expect(c).not.toHaveProperty('staleSinceMs');
  });

  it('cache_evictsPast500Entries', async () => {
    for (let i = 0; i < 520; i++) await cached(`k${i}`, 1000, async () => i);
    expect(cacheSize()).toBe(500);
  });

  it('order_incompleteFill_gets500msTtl', async () => {
    const t = readFixture<{ chain: string; orderId: bigint }>('order-filled');
    const traceOrder = vi.fn(async () => ({ ...t, incomplete: true }) as never);
    hoisted.current = fixtureGemel({ traceOrder });
    const call = () => getOrder(req('/x'), params({ chain: t.chain, id: String(t.orderId) }));
    await call();
    now += 600;
    await call();
    expect(traceOrder).toHaveBeenCalledTimes(2);
  });

  it('order_unknownId_remembered10s_outsideSharedCache_noStore', async () => {
    const traceOrder = vi.fn(async (c: string, id: bigint) => Promise.reject(new OrderNotFound(c as never, id)));
    hoisted.current = fixtureGemel({ traceOrder });
    const call = () => getOrder(req('/x'), params({ chain: 'base', id: '3' }));
    const a = await call();
    expect(a.status).toBe(404);
    expect(a.headers.get('cache-control')).toBe('no-store');
    const shared = cacheSize();
    now += 9000;
    expect((await call()).status).toBe(404);
    expect(traceOrder).toHaveBeenCalledTimes(1);
    expect(negativeSize()).toBe(1);
    expect(cacheSize()).toBe(shared);
  });

  it('order_expiredNegative_rpcFailure_503', async () => {
    const id = '3';
    hoisted.current = fixtureGemel({ traceOrder: async (c, i) => Promise.reject(new OrderNotFound(c, i)) });
    await getOrder(req('/x'), params({ chain: 'base', id }));
    now += 11_000;
    hoisted.current = fixtureGemel({ traceOrder: async () => Promise.reject(new Error('rpc down')) });
    const res = await getOrder(req('/x'), params({ chain: 'base', id }));
    expect(res.status).toBe(503);
  });

  it('order_beyondPlacedCount_404_noTraceRead', async () => {
    const traceOrder = vi.fn(fixtureGemel().traceOrder!);
    hoisted.current = fixtureGemel({ traceOrder });
    const orders = PLACED;
    const res = await getOrder(req('/x'), params({ chain: 'base', id: String(orders + 101) }));
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(traceOrder).not.toHaveBeenCalled();
    expect(negativeSize()).toBe(0);
  });

  it('order_scoreboardDown_fallsThroughToTrace', async () => {
    const traceOrder = vi.fn(async (c: string, id: bigint) => Promise.reject(new OrderNotFound(c as never, id)));
    hoisted.current = fixtureGemel({ traceOrder, scoreboard: async () => Promise.reject(new Error('x')) });
    expect((await getOrder(req('/x'), params({ chain: 'base', id: '99999' }))).status).toBe(404);
    expect(traceOrder).toHaveBeenCalledTimes(1);
  });

  it('negatives_capped200_andNeverEvictState', async () => {
    await getState();
    const before = cacheSize();
    hoisted.current = fixtureGemel({ traceOrder: async (c, i) => Promise.reject(new OrderNotFound(c, i)) });
    const orders = PLACED;
    for (let i = 0; i < 250; i++) await getOrder(req('/x'), params({ chain: 'base', id: String(orders + 1 + (i % 100)) }));
    // ids within slack reach the trace; vary the chain/id space to exceed the cap
    for (let i = 0; i < 250; i++) {
      now += 0;
      await getOrder(req('/x'), params({ chain: i % 2 ? 'base' : 'unichain', id: String(Math.max(1, orders - (i % 100))) }));
    }
    expect(negativeSize()).toBeLessThanOrEqual(200);
    expect(cacheSize()).toBeLessThanOrEqual(before + 1);
  });

  it('order_idAboveUint64_400', async () => {
    const res = await getOrder(req('/x'), params({ chain: 'base', id: '18446744073709551616' }));
    expect(res.status).toBe(400);
  });
});

describe('cache headers', () => {
  it('readRoutes_cacheHeaders', async () => {
    const want = 'public, s-maxage=1, stale-while-revalidate=5';
    expect((await getState()).headers.get('cache-control')).toBe(want);
    expect((await getBatches(req('/api/batches'))).headers.get('cache-control')).toBe(want);
    expect((await getMoves(req('/api/moves'))).headers.get('cache-control')).toBe(want);
    const t = readFixture<{ chain: string; orderId: bigint }>('order-filled');
    const o = await getOrder(req('/x'), params({ chain: t.chain, id: String(t.orderId) }));
    expect(o.headers.get('cache-control')).toBe(want);
    hoisted.current = fixtureGemel({ status: async () => Promise.reject(new Error('x')) });
    resetCache();
    expect((await getState()).headers.get('cache-control')).toBe('no-store');
  });
});

describe('fixtures', () => {
  it('fixture_revivesNegativeBigints', async () => {
    const [b] = readFixture<{ ammQuoteDelta: bigint }[]>('batches');
    expect(b.ammQuoteDelta).toBe(-154908n);
    const body = await (await getBatches(req('/api/batches?limit=1'))).json();
    expect(body.batches[0].ammQuoteDelta).toBe('-154908');
  });

  it('state_carriesTotalSharesWhenRead', async () => {
    hoisted.current = fixtureGemel({ lpShares: async () => readFixture<never>('lp') });
    expect((await (await getState()).json()).totalShares).toMatch(/^\d+$/);
    resetCache();
    hoisted.current = fixtureGemel({ lpShares: async () => Promise.reject(new Error('lasna down')) });
    const body = await (await getState()).json();
    expect(body.stale).toBe(false);
    expect(body).not.toHaveProperty('totalShares');
  });
});

describe('background refresh', () => {
  const deferred = <T>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
    return { promise, resolve, reject };
  };

  it('cache_expiredValueAnsweredAtOnce_oneRefreshInBackground', async () => {
    await cached('k', 1000, async () => 'v1');
    now += 1500;
    const next = deferred<string>();
    const fn = vi.fn(() => next.promise);
    const [a, b] = await Promise.all([cached('k', 1000, fn), cached('k', 1000, fn)]);
    expect(a).toMatchObject({ value: 'v1', stale: false });
    expect(b.value).toBe('v1');
    expect(fn).toHaveBeenCalledTimes(1);
    next.resolve('v2');
    await settleRefreshes();
    const c = await cached('k', 1000, fn);
    expect(c).toMatchObject({ value: 'v2', stale: false });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('cache_slowRefreshPastGrace_marksStale', async () => {
    const first = await cached('k', 1000, async () => 'v1');
    const hang = deferred<string>();
    now += GRACE_MS + 1;
    const r = await cached('k', 1000, () => hang.promise);
    expect(r).toMatchObject({ value: 'v1', stale: true, staleSinceMs: first.asOfMs });
    hang.resolve('v2');
    await settleRefreshes();
    expect(await cached('k', 1000, () => hang.promise)).toMatchObject({ value: 'v2', stale: false });
  });

  it('cache_failedRefresh_staleOnlyPastGrace_untilARefreshSucceeds', async () => {
    const first = await cached('k', 1000, async () => 'v1');
    now += 1500;
    await cached('k', 1000, async () => Promise.reject(new Error('rpc down')));
    await settleRefreshes();
    // One failed refresh inside the grace window: the last good value, not stale, and the next call tries again.
    const down = vi.fn(async (): Promise<string> => Promise.reject(new Error('rpc down')));
    expect(await cached('k', 1000, down)).toMatchObject({ value: 'v1', stale: false });
    await settleRefreshes();
    expect(down).toHaveBeenCalledTimes(1);
    // Past the grace with every refresh failing: stale since the last good read.
    now = first.asOfMs + GRACE_MS + 1;
    const failing = await cached('k', 1000, async () => 'v2');
    expect(failing).toMatchObject({ value: 'v1', stale: true, staleSinceMs: first.asOfMs });
    await settleRefreshes();
    expect(await cached('k', 1000, async () => 'v3')).toMatchObject({ value: 'v2', stale: false });
  });

  it('batches_warmAnswerDoesNotWaitForTheChain', async () => {
    await getBatches(req('/api/batches?limit=3'));
    now += 1500;
    const slow = deferred<never[]>();
    hoisted.current = fixtureGemel({ recentBatches: () => slow.promise });
    const res = await getBatches(req('/api/batches?limit=3'));
    expect(res.status).toBe(200);
    expect((await res.json()).batches.length).toBe(3);
    slow.resolve([]);
    await settleRefreshes();
  });
});

describe('cache edge', () => {
  it('cache_syncThrow_doesNotWedgeTheKey', async () => {
    await expect(
      cached('k', 1000, () => {
        throw new Error('thrown before any await');
      }),
    ).rejects.toBeInstanceOf(Error);
    expect(await cached('k', 1000, async () => 'ok')).toMatchObject({ value: 'ok', stale: false });
  });
});

describe('refresh timeout', () => {
  it('cache_hungRefresh_timesOut_marksStale_andFreesTheSlot', async () => {
    const before = cacheConfig.refreshTimeoutMs;
    cacheConfig.refreshTimeoutMs = 20;
    try {
      const first = await cached('k', 1000, async () => 'v1');
      now += 1500;
      const hang = vi.fn(() => new Promise<string>(() => undefined));
      await cached('k', 1000, hang);
      await settleRefreshes();
      now = first.asOfMs + GRACE_MS + 1;
      const after = await cached('k', 1000, async () => 'v2');
      expect(after).toMatchObject({ value: 'v1', stale: true, staleSinceMs: first.asOfMs });
      await settleRefreshes();
      expect(await cached('k', 1000, hang)).toMatchObject({ value: 'v2', stale: false });
      expect(hang).toHaveBeenCalledTimes(1);
      // With nothing stored, a hung first read ends as NoData instead of waiting forever.
      await expect(cached('cold', 1000, () => new Promise<string>(() => undefined))).rejects.toThrow(/no data/);
    } finally {
      cacheConfig.refreshTimeoutMs = before;
    }
  });
});
