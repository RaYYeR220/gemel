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
}

const MAX_ENTRIES = 500;
const store = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();

export const clock = { now: (): number => Date.now() };

/** Test hook: forget everything. */
export function resetCache(): void {
  store.clear();
  inflight.clear();
  negatives.clear();
}

/**
 * `fn`'s value, reused for `ttlMs` (a function of the value lets terminal results live longer). Concurrent callers
 * share one read. When the read fails the last good value comes back flagged `stale`; with none, `NoData` is thrown.
 */
export async function cached<T>(
  key: string,
  ttlMs: number | ((value: T) => number),
  fn: () => Promise<T>,
): Promise<Cached<T>> {
  const hit = store.get(key);
  if (hit && clock.now() < hit.expiresMs) return { value: hit.value as T, asOfMs: hit.asOfMs, stale: false };

  let pending = inflight.get(key) as Promise<Cached<T>> | undefined;
  if (!pending) {
    pending = (async (): Promise<Cached<T>> => {
      try {
        const value = await fn();
        const asOfMs = clock.now();
        const ttl = typeof ttlMs === 'function' ? ttlMs(value) : ttlMs;
        store.delete(key);
        store.set(key, { value, asOfMs, expiresMs: asOfMs + ttl });
        while (store.size > MAX_ENTRIES) store.delete(store.keys().next().value as string);
        return { value, asOfMs, stale: false };
      } catch (err) {
        const last = store.get(key);
        if (!last) throw new NoData(key, err);
        return { value: last.value as T, asOfMs: last.asOfMs, stale: true, staleSinceMs: last.asOfMs };
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, pending);
  }
  return pending;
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
