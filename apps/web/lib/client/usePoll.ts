'use client';

import { useEffect, useState } from 'react';

export interface Poll<T> {
  /** The last good answer; kept through later failures. */
  data?: T;
  /** Why the last request failed (`rpc-unavailable`, `not-found`, `network`, `timeout`, `bad-body`, …), cleared by the next good one. */
  error?: string;
  /** The data shown is not current: the last request failed, or the server itself answered from its last good read. */
  stale: boolean;
  /** When the data shown was last current, set while `stale`. */
  staleSinceMs?: number;
}

interface Fresh {
  asOfMs?: number;
  stale?: boolean;
  staleSinceMs?: number;
}

/** A request that has not answered after this long is abandoned and counts as a failure. */
export const POLL_TIMEOUT_MS = 20_000;

/**
 * Failed requests mark the data shown stale only once its last good read is older than this (the server's own grace):
 * a request or two lost to a public endpoint's hiccup leaves the page live.
 */
export const STALE_GRACE_MS = 45_000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Polls `url` every `intervalMs` (each request starts after the previous one ends) and keeps the last good answer.
 * A 2xx answer counts only when its body is a JSON object that passes `valid`; anything else is an error, never data.
 * Pauses while the tab is hidden and asks again as soon as it is shown. A null url polls nothing.
 */
export function usePoll<T>(
  url: string | null,
  intervalMs: number,
  valid: (body: Record<string, unknown>) => boolean = () => true,
): Poll<T> {
  const [state, setState] = useState<Poll<T> & { url: string | null }>({ stale: false, url });

  // A new url starts from nothing: an answer for another order is not this one's.
  if (state.url !== url) setState({ stale: false, url });

  useEffect(() => {
    if (!url) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ctrl: AbortController | undefined;
    let alive = true;
    let lastGoodMs: number | undefined;

    const fail = (error: string) =>
      setState((s) => {
        const since = s.staleSinceMs ?? lastGoodMs;
        const stale = s.data !== undefined && (s.stale || since === undefined || Date.now() - since > STALE_GRACE_MS);
        return { ...s, url, error, stale, staleSinceMs: stale ? since : undefined };
      });

    const schedule = () => {
      clearTimeout(timer);
      if (alive && !document.hidden) timer = setTimeout(tick, intervalMs);
    };

    async function tick(): Promise<void> {
      ctrl?.abort();
      const mine = new AbortController();
      ctrl = mine;
      let timedOut = false;
      const deadline = setTimeout(() => {
        timedOut = true;
        mine.abort();
      }, POLL_TIMEOUT_MS);
      try {
        const res = await fetch(url!, { cache: 'no-store', signal: mine.signal });
        let body: unknown;
        let parsed = true;
        try {
          body = await res.json();
        } catch {
          parsed = false;
        }
        if (!alive) return;
        if (mine.signal.aborted) {
          // Superseded or hidden while the body was read: that answer is no longer wanted. A timeout is a failure.
          if (!timedOut) return;
          fail('timeout');
        } else if (res.ok) {
          if (!parsed || !isObject(body) || !valid(body)) {
            fail('bad-body');
          } else {
            const b = body as T & Fresh;
            lastGoodMs = b.asOfMs ?? Date.now();
            setState({
              url,
              data: b,
              stale: b.stale === true,
              staleSinceMs: b.stale ? (b.staleSinceMs ?? b.asOfMs) : undefined,
            });
          }
        } else {
          fail(isObject(body) && typeof body.error === 'string' ? body.error : `http-${res.status}`);
        }
      } catch (err) {
        if (!alive) return;
        if (timedOut) fail('timeout');
        else if ((err as Error).name === 'AbortError') return;
        else fail('network');
      } finally {
        clearTimeout(deadline);
      }
      schedule();
    }

    const onVisible = () => {
      if (document.hidden) {
        clearTimeout(timer);
        ctrl?.abort();
      } else {
        void tick();
      }
    };

    document.addEventListener('visibilitychange', onVisible);
    if (!document.hidden) void tick();
    return () => {
      alive = false;
      clearTimeout(timer);
      ctrl?.abort();
      document.removeEventListener('visibilitychange', onVisible);
    };
    // `valid` is a fixed shape check per call site; a new function identity must not restart the poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, intervalMs]);

  return { data: state.data, error: state.error, stale: state.stale, staleSinceMs: state.staleSinceMs };
}

const isChain = (c: unknown): boolean =>
  isObject(c) &&
  typeof c.lastPriceX96 === 'string' &&
  typeof c.lastBatchId === 'string' &&
  typeof c.proxyDebt === 'string' &&
  isObject(c.custody) &&
  isObject(c.owed) &&
  isObject(c.mirror) &&
  isObject(c.mirror.free) &&
  isObject(c.mirror.deficit);

/** Shape checks for the data API's answers: enough that the page never reads through a missing part. */
export const shapes = {
  state: (b: Record<string, unknown>): boolean =>
    isObject(b.rc) &&
    typeof b.rc.balance === 'string' &&
    typeof b.rc.debt === 'string' &&
    isObject(b.chains) &&
    isChain(b.chains.base) &&
    isChain(b.chains.unichain) &&
    isObject(b.scoreboard) &&
    typeof b.scoreboard.orders === 'number' &&
    isObject(b.reserves) &&
    typeof b.midPriceX96 === 'string' &&
    typeof b.asOfMs === 'number',
  batches: (b: Record<string, unknown>): boolean =>
    Array.isArray(b.batches) &&
    b.batches.every((x) => isObject(x) && typeof x.batchId === 'string' && Array.isArray(x.orders) && Array.isArray(x.settles)),
  moves: (b: Record<string, unknown>): boolean => Array.isArray(b.moves),
  order: (b: Record<string, unknown>): boolean =>
    isObject(b.trace) && typeof b.trace.outcome === 'string' && typeof b.trace.orderId === 'string',
};
