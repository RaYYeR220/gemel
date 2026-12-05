import { unstable_cache } from 'next/cache';
import { GRACE_MS, NoData, cacheConfig, cached, clock, keepAlive, onReset, track, type Cached } from './cache';
import { describeError, logReadFailure } from './log';

/** A value as the shared store holds it: JSON (bigints as "123n"), and when it was read from the chain. */
export interface SharedValue {
  asOfMs: number;
  body: string;
}

/** How long a shared value is fresh everywhere (`windowSec`) and in this process (`ttlMs`). */
export interface Windows {
  windowSec: number;
  ttlMs: number;
}

/**
 * Where values shared by every instance live. Same contract as Next's `unstable_cache`: a fresh value is answered as
 * is; a value past its window is answered at once while `regenerate` runs in the background (a failed regeneration
 * keeps the old value); with no value, `regenerate` runs in the foreground and its failure is thrown.
 */
export type SharedStore = (key: string, w: Windows, regenerate: () => Promise<SharedValue>) => Promise<SharedValue>;

/**
 * Outside a Next server (unit tests, scripts) there is no data cache: the same contract in this process, fresh for
 * the in-process TTL, so the app behaves as a single instance.
 */
export const localStore: SharedStore = async (key, w, regenerate) => {
  const r = await cached(`local:${key}`, w.ttlMs, regenerate);
  return r.value;
};

const regenerators = new Map<string, () => Promise<SharedValue>>();
const wrappers = new Map<string, () => Promise<SharedValue>>();

/**
 * Next's data cache: Vercel's Data Cache in a deployment (one entry for every instance), `.next/cache` under
 * `next start`. A stale entry's regeneration is registered with the request, so Next keeps the function alive for it.
 */
export const nextDataCache: SharedStore = async (key, w, regenerate) => {
  regenerators.set(key, regenerate);
  let fn = wrappers.get(key);
  if (!fn) {
    // One stable callback per key; the read it runs is looked up at call time.
    fn = unstable_cache(() => regenerators.get(key)!(), ['gemel-shared-v1', key], { revalidate: w.windowSec, tags: [`gemel:${key}`] });
    wrappers.set(key, fn);
  }
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Error && /incrementalCache missing/.test(err.message)) return localStore(key, w, regenerate);
    throw err;
  }
};

export const sharedConfig: { store: SharedStore } = { store: nextDataCache };

/** A shared regeneration failed. Carries only a redacted line: Next logs this error as it is. */
export class SharedReadFailed extends Error {
  constructor(key: string, line: string) {
    super(`${key}: ${line}`);
    this.name = 'SharedReadFailed';
  }
}

const encode = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x));
const revive = (_k: string, v: unknown): unknown => (typeof v === 'string' && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v);
export const decodeShared = <T>(body: string): T => JSON.parse(body, revive) as T;
export const encodeShared = encode;

interface Held {
  value: unknown;
  /** When it was read from the chain. */
  asOfMs: number;
  /** When this process last took it from the store. */
  fetchedMs: number;
}

/** This process's copy of each shared value. */
const held = new Map<string, Held>();
/** Store asks in flight, one per key. */
const asking = new Map<string, Promise<void>>();
/** Regenerations running in this process, one per key. */
const regenerating = new Map<string, Promise<SharedValue>>();
/** When this process's latest regeneration of a key failed; cleared by a good one. */
const failedAt = new Map<string, number>();

/** Test hook (also run by `resetCache`): a new instance. */
export function resetShared(): void {
  held.clear();
  asking.clear();
  regenerating.clear();
  failedAt.clear();
}
onReset(resetShared);

const keep = (key: string, value: unknown, asOfMs: number): void => {
  const h = held.get(key);
  if (!h || asOfMs >= h.asOfMs) held.set(key, { value, asOfMs, fetchedMs: clock.now() });
  else h.fetchedMs = clock.now();
};

export interface SharedOptions<S, T> {
  /** How long this instance reuses what it got from the shared store before asking it again. */
  ttlMs: number;
  /** How long the shared value is fresh: at most one regeneration per window across all instances. */
  windowSec: number;
  /** For a slow read: how long a caller with nothing cached waits for it (default `cacheConfig.refreshTimeoutMs`). */
  timeoutMs?: number;
  /** What the caller gets out of the stored value. */
  pick?: (stored: S) => T;
  /** Called with every value this instance takes from the shared store, before any regeneration it set off reads on. */
  onShared?: (stored: S) => void;
}

/**
 * `read`'s value, shared by every instance through `sharedConfig.store`: one regeneration per `windowSec` across
 * instances, and this instance asks the store at most once per `ttlMs`. The store is asked inside the request (a
 * stale entry comes back at once, its regeneration registered with the request so the function stays alive for it);
 * only a key no instance has read yet waits for the chain. `asOfMs` is when the value was read from the chain,
 * wherever that happened. The answer is `stale` (with `staleSinceMs`, that same time) when the value is older than its
 * window plus `GRACE_MS`, or when this instance's latest attempt to replace it failed: the last good value, never a
 * made-up one. With no value anywhere and a failing read, `NoData` is thrown.
 */
export async function sharedCached<S, T = S>(key: string, o: SharedOptions<S, T>, read: () => Promise<S>): Promise<Cached<T>> {
  const regenerate = (): Promise<SharedValue> => {
    let p = regenerating.get(key);
    if (!p) {
      p = (async () => {
        try {
          const value = await read();
          const asOfMs = clock.now();
          failedAt.delete(key);
          keep(key, value, asOfMs);
          return { asOfMs, body: encode(value) };
        } catch (err) {
          failedAt.set(key, clock.now());
          const line = describeError(err);
          console.error(`[gemel] shared ${key}: ${line}`);
          throw new SharedReadFailed(key, line);
        }
      })().finally(() => regenerating.delete(key));
      regenerating.set(key, p);
      track(p);
    }
    return p;
  };

  const ask = (): Promise<void> => {
    let p = asking.get(key);
    if (!p) {
      p = (async () => {
        const sv = await withTimeout(key, sharedConfig.store(key, { windowSec: o.windowSec, ttlMs: o.ttlMs }, regenerate), o.timeoutMs ?? cacheConfig.refreshTimeoutMs);
        const value = decodeShared<S>(sv.body);
        o.onShared?.(value);
        keep(key, value, sv.asOfMs);
      })().finally(() => asking.delete(key));
      asking.set(key, p);
    }
    return p;
  };

  const h = held.get(key);
  // A regeneration this request sets off and that fails shows on the next answer, as with any background refresh.
  let failedSince = failedAt.get(key) ?? -Infinity;
  if (!h || clock.now() - h.fetchedMs >= o.ttlMs) {
    try {
      await ask();
    } catch (err) {
      if (!h) throw new NoData(key, err);
      failedSince = clock.now();
      failedAt.set(key, failedSince);
      logReadFailure(`shared ${key}`, err, clock.now());
    } finally {
      // A regeneration this request set off (or timed out waiting for) runs on after the response.
      keepAlive(regenerating.get(key));
    }
  }
  const cur = held.get(key)!;
  const failed = failedSince >= cur.asOfMs;
  const stale = failed || clock.now() - cur.asOfMs > o.windowSec * 1000 + GRACE_MS;
  return {
    value: o.pick ? o.pick(cur.value as S) : (cur.value as T),
    asOfMs: cur.asOfMs,
    stale,
    ...(stale ? { staleSinceMs: cur.asOfMs } : {}),
  };
}

function withTimeout<T>(key: string, p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${key}: no answer from the shared store after ${ms} ms`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
