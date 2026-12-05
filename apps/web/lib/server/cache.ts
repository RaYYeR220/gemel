import { after } from 'next/server';
import { logReadFailure } from './log';

export interface Cached<T> {
  value: T;
  /** When the value was read from the chain. */
  asOfMs: number;
  stale: boolean;
  /** When the last good read was taken; set only while `stale`. */
  staleSinceMs?: number;
}

/** A read failed and there is no earlier value to show. `cause` is the underlying error. */
export class NoData extends Error {
  constructor(key: string, cause?: unknown) {
    super(`no data for ${key}`, { cause });
    this.name = 'NoData';
  }
}

interface Entry {
  value: unknown;
  asOfMs: number;
  expiresMs: number;
  /** The latest refresh failed; cleared by the next good read. */
  failed?: true;
}

const MAX_ENTRIES = 500;
/**
 * Past its TTL a value is still served at once while a refresh runs; only once the last good value is older than this
 * is it marked stale. A failed refresh or two inside the window (a public endpoint's 429) is not "stale".
 */
export const GRACE_MS = 45_000;
const store = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();

export const clock = { now: (): number => Date.now() };

/** A read that has not answered after this long counts as failed and frees its slot for the next refresh. */
export const cacheConfig = { refreshTimeoutMs: 25_000 };

class ReadTimeout extends Error {
  constructor(key: string, ms: number) {
    super(`${key}: no answer after ${ms} ms`);
    this.name = 'ReadTimeout';
  }
}

/** `p`, or a ReadTimeout once `ms` have passed. */
function withTimeout<T>(key: string, p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadTimeout(key, ms)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const resets: (() => void)[] = [];
/** Other per-process caches register here, so `resetCache` forgets them too. */
export const onReset = (fn: () => void): void => void resets.push(fn);

/** Test hook: forget everything. */
export function resetCache(): void {
  store.clear();
  inflight.clear();
  negatives.clear();
  tracked.clear();
  for (const r of resets) r();
}

const tracked = new Set<Promise<unknown>>();
/** Background work other caches start, so `settleRefreshes` waits for it too. */
export function track(p: Promise<unknown>): void {
  const q = p.then(
    () => undefined,
    () => undefined,
  );
  tracked.add(q);
  void q.finally(() => tracked.delete(q));
}

/** Test hook: wait for every refresh in flight to finish. */
export async function settleRefreshes(): Promise<void> {
  for (let i = 0; i < 100 && (inflight.size || tracked.size); i++) await Promise.allSettled([...inflight.values(), ...tracked]);
}

/**
 * Keeps the function alive until `p` settles. On Vercel, work still running after the response is frozen until the
 * next request (a background refresh then "hangs" and times out); `after` hands it to `waitUntil`. Outside a request
 * (tests, scripts) there is nothing to keep alive.
 */
export function keepAlive(p: Promise<unknown> | undefined): void {
  if (!p) return;
  try {
    after(
      p.then(
        () => undefined,
        () => undefined,
      ),
    );
  } catch {
    // Not in a request scope.
  }
}

/** One read of `key` at a time: the value is stored on success, the stored entry flagged on failure. */
function refresh<T>(
  key: string,
  ttlMs: number | ((value: T) => number),
  fn: () => Promise<T>,
  timeoutMs: number = cacheConfig.refreshTimeoutMs,
): Promise<Cached<T>> {
  let pending = inflight.get(key) as Promise<Cached<T>> | undefined;
  if (!pending) {
    pending = (async (): Promise<Cached<T>> => {
      try {
        // Through an async wrapper, so even a synchronous throw settles after the entry below is registered. A read
        // that hangs is given up after the timeout; its late answer, if any, is dropped.
        const value = await withTimeout(key, (async () => fn())(), timeoutMs);
        const asOfMs = clock.now();
        const ttl = typeof ttlMs === 'function' ? ttlMs(value) : ttlMs;
        store.delete(key);
        store.set(key, { value, asOfMs, expiresMs: asOfMs + ttl });
        while (store.size > MAX_ENTRIES) store.delete(store.keys().next().value as string);
        return { value, asOfMs, stale: false };
      } catch (err) {
        const last = store.get(key);
        if (last) last.failed = true;
        throw err;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, pending);
  }
  return pending;
}

/**
 * `fn`'s value, reused for `ttlMs` (a function of the value lets terminal results live longer). Once the TTL has
 * passed, the last value is answered at once and one refresh runs in the background (a failed one is tried again on
 * the next call); the answer is flagged `stale` only once that value is older than `graceMs`, however many refreshes
 * failed before then. With no value yet the caller waits for the read
 * (concurrent callers share it); if it fails, `NoData` is thrown. A failed background refresh is logged (redacted).
 * `timeoutMs` overrides `cacheConfig.refreshTimeoutMs` for a read known to be slow.
 */
export async function cached<T>(
  key: string,
  ttlMs: number | ((value: T) => number),
  fn: () => Promise<T>,
  graceMs: number = GRACE_MS,
  timeoutMs?: number,
): Promise<Cached<T>> {
  const hit = store.get(key);
  const now = clock.now();
  if (hit && now < hit.expiresMs && !hit.failed) return { value: hit.value as T, asOfMs: hit.asOfMs, stale: false };
  if (hit) {
    const p = refresh(key, ttlMs, fn, timeoutMs);
    p.catch((err) => logReadFailure(`refresh ${key}`, err, clock.now()));
    keepAlive(p);
    const stale = now - hit.asOfMs > graceMs;
    return { value: hit.value as T, asOfMs: hit.asOfMs, stale, ...(stale ? { staleSinceMs: hit.asOfMs } : {}) };
  }
  try {
    return await refresh(key, ttlMs, fn, timeoutMs);
  } catch (err) {
    throw new NoData(key, err);
  }
}

/** Drops `key`'s value, so the next read waits for a fresh one (used after a write changes what it holds). */
export function forget(key: string): void {
  store.delete(key);
}

/** Test hook: number of stored entries. */
export const cacheSize = (): number => store.size;

const NEGATIVE_MAX = 200;
const NEGATIVE_TTL_MS = 10_000;
const negatives = new Map<string, number>();

/** Whether `key` was answered "does not exist" within the last 10 s. Kept apart from `cached` so floods of unknown keys never evict real data. */
export function isKnownMissing(key: string): boolean {
  const until = negatives.get(key);
  if (until === undefined) return false;
  if (clock.now() < until) return true;
  negatives.delete(key);
  return false;
}

export function rememberMissing(key: string): void {
  negatives.delete(key);
  negatives.set(key, clock.now() + NEGATIVE_TTL_MS);
  while (negatives.size > NEGATIVE_MAX) negatives.delete(negatives.keys().next().value as string);
}

export const negativeSize = (): number => negatives.size;
