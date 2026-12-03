'use client';

import { useEffect, useState } from 'react';

export interface Poll<T> {
  /** The last good answer; kept through later failures. */
  data?: T;
  /** Why the last request failed (`rpc-unavailable`, `not-found`, `network`, …), cleared by the next good one. */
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

/**
 * Polls `url` every `intervalMs` (each request starts after the previous one ends) and keeps the last good answer.
 * Pauses while the tab is hidden and asks again as soon as it is shown. A null url polls nothing.
 */
export function usePoll<T>(url: string | null, intervalMs: number): Poll<T> {
  const [state, setState] = useState<Poll<T> & { url: string | null }>({ stale: false, url });

  // A new url starts from nothing: an answer for another order is not this one's.
  if (state.url !== url) setState({ stale: false, url });

  useEffect(() => {
    if (!url) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ctrl: AbortController | undefined;
    let alive = true;
    let lastGoodMs: number | undefined;

    const schedule = () => {
      clearTimeout(timer);
      if (alive && !document.hidden) timer = setTimeout(tick, intervalMs);
    };

    async function tick(): Promise<void> {
      ctrl?.abort();
      ctrl = new AbortController();
      try {
        const res = await fetch(url!, { cache: 'no-store', signal: ctrl.signal });
        const body = (await res.json().catch(() => ({}))) as T & Fresh & { error?: string };
        if (!alive) return;
        if (res.ok) {
          lastGoodMs = body.asOfMs ?? Date.now();
          setState({
            url,
            data: body,
            stale: body.stale === true,
            staleSinceMs: body.stale ? (body.staleSinceMs ?? body.asOfMs) : undefined,
          });
        } else {
          const error = body.error ?? `http-${res.status}`;
          setState((s) => ({ ...s, url, error, stale: s.data !== undefined, staleSinceMs: s.data ? (s.staleSinceMs ?? lastGoodMs) : undefined }));
        }
      } catch (err) {
        if (!alive || (err as Error).name === 'AbortError') return;
        setState((s) => ({ ...s, url, error: 'network', stale: s.data !== undefined, staleSinceMs: s.data ? (s.staleSinceMs ?? lastGoodMs) : undefined }));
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
  }, [url, intervalMs]);

  return { data: state.data, error: state.error, stale: state.stale, staleSinceMs: state.staleSinceMs };
}
