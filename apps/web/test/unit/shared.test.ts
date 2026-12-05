import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  exportScoreCache,
  gemelHookAbi,
  loadDeployment,
  newScoreCache,
  readScoreboard,
  scoreCursor,
  type ReadContext,
  type ScoreCache,
} from '@gemel/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPublicClient, custom, getAbiItem, hexToNumber, numberToHex, pad, toEventSelector, type Hex } from 'viem';
import { GRACE_MS, NoData, clock, resetCache, settleRefreshes } from '@/lib/server/cache';
import { loadScoreSnapshot, scoreReader } from '@/lib/server/scoreboard';
import { nextDataCache, resetShared, sharedCached, sharedConfig, type SharedStore, type SharedValue } from '@/lib/server/shared';

let now = 1_000_000;

/**
 * Stands in for Next's data cache with `unstable_cache`'s contract, on the test clock: fresh entries are answered as
 * they are; an entry past its window is answered at once while one regeneration runs in the background (a failure
 * keeps the old entry); with no entry the regeneration runs in the foreground.
 */
function fakeDataCache() {
  const entries = new Map<string, { v: SharedValue; at: number }>();
  const background: Promise<unknown>[] = [];
  const store: SharedStore = async (key, { windowSec }, regenerate) => {
    const e = entries.get(key);
    if (e) {
      if (now - e.at > windowSec * 1000) {
        background.push(regenerate().then((v) => entries.set(key, { v, at: now }), () => undefined));
      }
      return e.v;
    }
    const v = await regenerate();
    entries.set(key, { v, at: now });
    return v;
  };
  const settle = async () => {
    await settleRefreshes();
    while (background.length) await Promise.allSettled(background.splice(0));
    await settleRefreshes();
  };
  return { store, entries, settle };
}

/** A new Vercel instance: nothing in its process cache; the shared store is the same. */
const newInstance = () => {
  resetCache();
  resetShared();
};

beforeEach(() => {
  newInstance();
  now = 1_000_000;
  clock.now = () => now;
});
afterEach(() => {
  sharedConfig.store = nextDataCache;
});

describe('shared cache', () => {
  it('shared_oneRegenerationPerWindow_acrossInstances', async () => {
    const dc = fakeDataCache();
    sharedConfig.store = dc.store;
    const read = vi.fn(async () => ({ n: 7n, at: now }));
    const opts = { ttlMs: 1000, windowSec: 5 };

    const a = await sharedCached('k', opts, read);
    expect(a).toMatchObject({ value: { n: 7n }, asOfMs: 1_000_000, stale: false });
    // Other instances within the window: the shared value, no chain read, the first read's time.
    for (let i = 0; i < 3; i++) {
      newInstance();
      now += 1000;
      expect(await sharedCached('k', opts, read)).toMatchObject({ value: { n: 7n, at: 1_000_000 }, asOfMs: 1_000_000, stale: false });
    }
    expect(read).toHaveBeenCalledTimes(1);

    // Past the window, with a slow chain: the old value is answered at once while one regeneration runs; then the
    // value every instance shares is the new one.
    now = 1_000_000 + 6000;
    newInstance();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    read.mockImplementationOnce(async () => {
      await gate;
      return { n: 8n, at: now };
    });
    expect((await sharedCached('k', opts, read)).asOfMs).toBe(1_000_000);
    // Asked again here meanwhile: the same old value, and no second regeneration in this instance.
    now += 1500;
    expect((await sharedCached('k', opts, read)).asOfMs).toBe(1_000_000);
    expect(read).toHaveBeenCalledTimes(2);
    release();
    await dc.settle();
    expect(read).toHaveBeenCalledTimes(2);
    newInstance();
    now += 500;
    const b = await sharedCached('k', opts, read);
    expect(b).toMatchObject({ value: { n: 8n }, asOfMs: 1_007_500, stale: false });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('shared_regenerationsKeepFailing_lastGoodServedStale_neverFabricated', async () => {
    const dc = fakeDataCache();
    sharedConfig.store = dc.store;
    const opts = { ttlMs: 1000, windowSec: 5 };
    await sharedCached('k', opts, async () => 'good');
    const down = vi.fn(async (): Promise<string> => Promise.reject(new Error('HTTP request failed. URL: https://rpc.example/v2/SECRETKEY')));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // Regenerations failing again and again inside the grace, in this instance and others: a hiccup, never stale.
    for (const step of [6000, 10_000, 20_000]) {
      now = 1_000_000 + step;
      expect(await sharedCached('k', opts, down)).toMatchObject({ value: 'good', stale: false });
      await dc.settle();
      expect(await sharedCached('k', opts, down)).toMatchObject({ value: 'good', stale: false });
    }
    now = 1_000_000 + GRACE_MS - 1000;
    newInstance();
    expect(await sharedCached('k', opts, down)).toMatchObject({ value: 'good', stale: false });
    await dc.settle();
    // Past it, every regeneration having failed: the last good value, flagged, with when it was read.
    now += 2000;
    newInstance();
    const r = await sharedCached('k', opts, down);
    expect(r).toMatchObject({ value: 'good', asOfMs: 1_000_000, stale: true, staleSinceMs: 1_000_000 });
    await dc.settle();
    expect(down).toHaveBeenCalled();
    // The failure was logged with the endpoint's origin only.
    const lines = logged.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('https://rpc.example'))).toBe(true);
    expect(lines.some((l) => l.includes('SECRETKEY'))).toBe(false);
    logged.mockRestore();
  });

  it('shared_noValueAnywhere_andReadFails_NoData', async () => {
    sharedConfig.store = fakeDataCache().store;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const err = await sharedCached('k', { ttlMs: 1000, windowSec: 5 }, async () => Promise.reject(new Error('rpc down'))).catch((e) => e);
    expect(err).toBeInstanceOf(NoData);
    logged.mockRestore();
  });

  it('shared_onShared_seesTheStoredValue_beforeAnyRegeneration', async () => {
    const dc = fakeDataCache();
    sharedConfig.store = dc.store;
    await sharedCached('k', { ttlMs: 1000, windowSec: 5 }, async () => ({ cursor: 1 }));
    now += 10_000;
    newInstance();
    const seen: number[] = [];
    const order: string[] = [];
    await sharedCached(
      'k',
      { ttlMs: 1000, windowSec: 5, onShared: (v: { cursor: number }) => (seen.push(v.cursor), order.push('adopt')) },
      async () => {
        await new Promise((r) => setTimeout(r, 0));
        order.push('read');
        return { cursor: 2 };
      },
    );
    await dc.settle();
    expect(seen[0]).toBe(1);
    expect(order).toEqual(['adopt', 'read']);
  });

  it('shared_outsideNext_readsThrough', async () => {
    // No data cache in a unit test or script: each in-process refresh reads, nothing else changes.
    const read = vi.fn(async () => 1);
    expect((await sharedCached('k', { ttlMs: 1000, windowSec: 5 }, read)).value).toBe(1);
    now += 1500;
    await sharedCached('k', { ttlMs: 1000, windowSec: 5 }, read);
    await settleRefreshes();
    expect(read).toHaveBeenCalledTimes(2);
  });
});

// The scoreboard as the app counts it: from the committed snapshot forward, never from the deploy blocks.
describe('scoreboard from snapshot', () => {
  const deployment = loadDeployment('main');
  const hookSel = toEventSelector(getAbiItem({ abi: gemelHookAbi, name: 'OrderReclaimed' }) as never);

  function chainWorld() {
    type Net = 'base' | 'unichain' | 'lasna';
    const deployOf = (n: Net) => Number(n === 'lasna' ? deployment.lasna.deployBlock : deployment.chains[n].deployBlock);
    const state: Record<Net, { head: number; events: number[]; asked: [number, number][] }> = {
      base: { head: deployOf('base') + 1000, events: [], asked: [] },
      unichain: { head: deployOf('unichain') + 1000, events: [], asked: [] },
      lasna: { head: deployOf('lasna') + 1000, events: [], asked: [] },
    };
    const client = (n: Net) =>
      createPublicClient({
        transport: custom({
          async request({ method, params }: { method: string; params?: [{ fromBlock: Hex; toBlock: Hex }] }) {
            if (method === 'eth_blockNumber') return numberToHex(state[n].head);
            const from = hexToNumber(params![0].fromBlock);
            const to = hexToNumber(params![0].toBlock);
            state[n].asked.push([from, to]);
            return n === 'lasna'
              ? []
              : state[n].events
                  .filter((b) => b >= from && b <= to)
                  .map((b) => ({
                    address: deployment.chains[n].hook,
                    topics: [hookSel, pad(numberToHex(b), { size: 32 })],
                    data: '0x',
                    blockNumber: numberToHex(b),
                    blockHash: `0x${'22'.repeat(32)}`,
                    transactionHash: pad(numberToHex(b), { size: 32 }),
                    transactionIndex: '0x0',
                    logIndex: '0x0',
                    removed: false,
                  }));
          },
        }),
      }) as never;
    const ctx: ReadContext = {
      deployment,
      clients: { base: client('base'), unichain: client('unichain'), lasna: client('lasna') },
      logRange: { base: 50_000n, unichain: 50_000n, lasna: 10_000n },
    };
    return { state, ctx, deployOf };
  }

  const writeSnapshot = (ctx: ReadContext, cache: ScoreCache): string => {
    const dir = mkdtempSync(join(tmpdir(), 'gemel-score-'));
    const file = join(dir, 'scoreboard.json');
    writeFileSync(file, JSON.stringify({ generatedAt: 'x', counts: {}, scannedTo: {}, snapshot: exportScoreCache(ctx, cache) }));
    return file;
  };

  it('scoreReader_coldStart_scansOnlyForwardFromTheSnapshot', async () => {
    const { state, ctx, deployOf } = chainWorld();
    state.base.events.push(deployOf('base') + 10);
    // Build time: counted to the head then, and written to the file.
    const built = newScoreCache(ctx);
    await readScoreboard(ctx, built);
    const file = writeSnapshot(ctx, built);

    // Much later, a cold instance: the chains moved on, one more reclaim.
    for (const n of ['base', 'unichain', 'lasna'] as const) {
      state[n].head += 500_000;
      state[n].asked.length = 0;
    }
    state.base.events.push(deployOf('base') + 400_000);
    const seed = loadScoreSnapshot(ctx, file);
    expect(seed).toBeDefined();
    const reader = scoreReader(ctx, seed, { maxBlocks: { base: 1_000_000n, unichain: 1_000_000n, lasna: 1_000_000n } });
    const s = await reader.state();
    expect(s.board.reclaimed).toBe(2);
    for (const n of ['base', 'unichain', 'lasna'] as const) {
      const from = Math.min(...state[n].asked.map(([f]) => f));
      expect(from, n).toBeGreaterThan(deployOf(n) + 500);
    }
    // The cursor it hands to other instances is where it counted to.
    expect(s.snapshot.hooks.base.to).toBe(String(state.base.head));
  });

  it('scoreReader_adoptsOnlyACursorFurtherAhead', async () => {
    const { state, ctx, deployOf } = chainWorld();
    const reader = scoreReader(ctx, undefined);
    const behind = newScoreCache(ctx);
    const ahead = newScoreCache(ctx);
    await readScoreboard(ctx, ahead);
    reader.adopt(exportScoreCache(ctx, ahead));
    expect(scoreCursor(reader.current())).toEqual(scoreCursor(ahead));
    reader.adopt(exportScoreCache(ctx, behind));
    expect(scoreCursor(reader.current())).toEqual(scoreCursor(ahead));
    // Resumes from the adopted cursor: nothing before it is asked again.
    state.base.head += 10;
    state.base.asked.length = 0;
    await reader.state();
    expect(Math.min(...state.base.asked.map(([f]) => f))).toBeGreaterThan(deployOf('base') + 500);
    // A snapshot of other contracts is never taken.
    reader.adopt({ ...exportScoreCache(ctx, ahead), contracts: { rc: '0x1', base: '0x2', unichain: '0x3' } });
    expect(scoreCursor(reader.current()).base).toBe(BigInt(state.base.head));
  });
});
