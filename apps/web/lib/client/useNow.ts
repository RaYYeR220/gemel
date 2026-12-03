'use client';

import { useSyncExternalStore } from 'react';

let now = 0;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  if (!timer) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      for (const l of listeners) l();
    }, 1000);
  }
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/** The wall clock, ticking once a second; 0 during the server render and hydration. */
export const useNow = (): number =>
  useSyncExternalStore(
    subscribe,
    () => now,
    () => 0,
  );

const URL_EVENT = 'gemel:url';

function subscribeUrl(cb: () => void): () => void {
  window.addEventListener('popstate', cb);
  window.addEventListener(URL_EVENT, cb);
  return () => {
    window.removeEventListener('popstate', cb);
    window.removeEventListener(URL_EVENT, cb);
  };
}

/** One query parameter of the address bar; '' on the server. */
export const useQueryParam = (name: string): string =>
  useSyncExternalStore(
    subscribeUrl,
    () => new URLSearchParams(window.location.search).get(name) ?? '',
    () => '',
  );

/** Sets (or, with null, removes) a query parameter without a navigation, and tells `useQueryParam` readers. */
export function setQueryParam(name: string, value: string | null): void {
  const url = new URL(window.location.href);
  if (value === null) url.searchParams.delete(name);
  else url.searchParams.set(name, value);
  window.history.replaceState(window.history.state, '', url);
  window.dispatchEvent(new Event(URL_EVENT));
}
