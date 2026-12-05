import type { Gemel, GemelStatus, Holdings } from '@gemel/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GRACE_MS, clock, resetCache, settleRefreshes } from '@/lib/server/cache';
import { readFixture } from '@/lib/server/gemel';

// A transient public-RPC hiccup must not show as stale data or switch the demo off: only a status older than the grace
// does, and real problems (paused, debt, balance under the floor) always do.

const hoisted = vi.hoisted(() => ({
  current: undefined as unknown as Partial<Gemel> & Record<string, unknown>,
  holdings: undefined as unknown as (chain: string) => Promise<Holdings>,
}));
vi.mock('@/lib/server/gemel', async (orig) => ({
  ...(await orig<typeof import('@/lib/server/gemel')>()),
  getGemel: () => hoisted.current,
}));
vi.mock('@/lib/server/demo/signer', async (orig) => ({
  ...(await orig<typeof import('@/lib/server/demo/signer')>()),
  getDemoSigner: () => ({ holdings: (c: string) => hoisted.holdings(c) }),
}));

const { GET: getState } = await import('@/app/api/state/route');
const { GET: getBatches } = await import('@/app/api/batches/route');
const { demoStatus, serviceGuard, signerHoldings } = await import('@/lib/server/demo/guard');

const status = (): GemelStatus => readFixture<GemelStatus>('status');
const HOLD: Holdings = { eth: 10n ** 18n, usdc: 100_000_000n, gEth: 10n ** 17n } as Holdings;
const down = () => Promise.reject(new Error('Your IP has exceeded its request rate limit.'));
const FLOOR = 1n;

let now = 1_000_000;
beforeEach(() => {
  resetCache();
  now = 1_000_000;
  clock.now = () => now;
  hoisted.current = {
    status: async () => status(),
    scoreboard: async () => readFixture('scoreboard') as never,
    recentBatches: async (n: number) => readFixture<never[]>('batches').slice(0, n),
  };
  hoisted.holdings = async () => HOLD;
});

describe('state freshness', () => {
  it('state_freshnessIsTheStatusAlone_scoreboardCarriesItsOwnTime', async () => {
    const first = await (await getState()).json();
    expect(first).toMatchObject({ stale: false, scoreboardAsOfMs: 1_000_000 });
    // The scoreboard stops answering; the status keeps answering. Two minutes on, the state is live.
    hoisted.current.scoreboard = down;
    for (let t = 20_000; t <= 120_000; t += 20_000) {
      now = 1_000_000 + t;
      await getState();
      await settleRefreshes();
    }
    const later = await (await getState()).json();
    expect(later.stale).toBe(false);
    expect(later).not.toHaveProperty('staleSinceMs');
    expect(later.asOfMs).toBeGreaterThan(1_000_000);
    expect(later.scoreboardAsOfMs).toBe(1_000_000);
    expect(later.scoreboardStale).toBe(true);
    expect(later.scoreboard.orders).toBe(first.scoreboard.orders);
  });

  it('state_statusFailing_staleOnlyPastTheGrace', async () => {
    await getState();
    hoisted.current.status = down;
    now += 10_000;
    await getState();
    await settleRefreshes();
    now += 10_000;
    expect((await (await getState()).json()).stale).toBe(false);
    now = 1_000_000 + GRACE_MS + 1;
    await getState();
    await settleRefreshes();
    const late = await (await getState()).json();
    expect(late).toMatchObject({ stale: true, staleSinceMs: 1_000_000, asOfMs: 1_000_000 });
  });
});

describe('demo guard grace', () => {
  it('guard_oneSlowRead_keepsTheDemoOn_pastTheGrace_refuses', async () => {
    const s0 = await demoStatus();
    expect(serviceGuard({ ...s0, rcFloorWei: FLOOR }, 'both')).toEqual({ ok: true });
    await signerHoldings('base');

    // A 429 on the status and on the signer's balances inside the grace: the demo stays on.
    hoisted.current.status = down;
    hoisted.holdings = down;
    now += 5_000;
    await demoStatus();
    await signerHoldings('base');
    await settleRefreshes();
    const s1 = await demoStatus();
    const h1 = await signerHoldings('base');
    expect(s1.stale || h1.stale).toBe(false);
    expect(serviceGuard({ ...s1, rcFloorWei: FLOOR }, 'both')).toEqual({ ok: true });

    // Past the grace with nothing new: fail closed.
    now = 1_000_000 + GRACE_MS + 1;
    await demoStatus();
    await settleRefreshes();
    const s2 = await demoStatus();
    expect(s2.stale).toBe(true);
    expect(serviceGuard({ ...s2, rcFloorWei: FLOOR }, 'both')).toEqual({ ok: false, reason: 'stale' });
    expect((await signerHoldings('base')).stale).toBe(true);
  });

  it('guard_realProblems_refuseOnFreshReads', async () => {
    const fresh = (await demoStatus()).status;
    const guard = (s: GemelStatus, floor = FLOOR) => serviceGuard({ status: s, stale: false, rcFloorWei: floor }, 'both');
    expect(guard({ ...fresh, rc: { ...fresh.rc, paused: true } })).toEqual({ ok: false, reason: 'paused' });
    expect(guard({ ...fresh, rc: { ...fresh.rc, debt: 1n } })).toEqual({ ok: false, reason: 'rc-debt' });
    expect(guard(fresh, fresh.rc.balance + 1n)).toEqual({ ok: false, reason: 'rc-balance' });
  });
});

describe('batches cold path', () => {
  it('batches_partialWhenTracingRanOutOfTime', async () => {
    const all = readFixture<never[]>('batches');
    const within = vi.fn(async (n: number, budgetMs: number) => ({ batches: all.slice(0, budgetMs > 0 ? Math.min(n, 1) : 0), partial: true }));
    hoisted.current.recentBatchesWithin = within;
    const body = await (await getBatches(new Request('http://x/api/batches?limit=3'))).json();
    expect(body.partial).toBe(true);
    expect(body.batches).toHaveLength(1);
    expect(body.stale).toBe(false);
    expect(within).toHaveBeenCalledWith(3, expect.any(Number));
    expect(within.mock.calls[0][1]).toBeLessThan(15_000);
  });

  it('batches_wholeAnswer_hasNoPartialFlag', async () => {
    hoisted.current.recentBatchesWithin = async (n: number) => ({ batches: readFixture<never[]>('batches').slice(0, n), partial: false });
    const body = await (await getBatches(new Request('http://x/api/batches?limit=2'))).json();
    expect(body).not.toHaveProperty('partial');
    expect(body.batches).toHaveLength(2);
  });
});
