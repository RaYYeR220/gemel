'use client';

import { useEffect } from 'react';

/** The class that shows a `[data-reveal]` element. */
export const REVEALED = 'in';

/**
 * Shows every `[data-reveal]` element as it scrolls into view. Content must never stay hidden, so: with no
 * IntersectionObserver everything shows at once, and whatever the observer has not shown after `failsafeMs` shows
 * anyway (a missed callback, a full-page capture, a print). The stylesheet hides these elements only under `html.js`.
 */
export function revealFailsafe(root: ParentNode = document, failsafeMs = 2400): () => void {
  const els = Array.from(root.querySelectorAll<HTMLElement>('[data-reveal]'));
  const show = (el: Element) => el.classList.add(REVEALED);
  if (typeof window === 'undefined' || !('IntersectionObserver' in window) || typeof window.IntersectionObserver !== 'function') {
    els.forEach(show);
    return () => {};
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          show(e.target);
          io.unobserve(e.target);
        }
      }
    },
    { rootMargin: '0px 0px -8% 0px' },
  );
  els.forEach((el) => io.observe(el));
  const t = setTimeout(() => els.forEach(show), failsafeMs);
  return () => {
    clearTimeout(t);
    io.disconnect();
  };
}

/** Runs `revealFailsafe` once the page has mounted. */
export function useRevealFailsafe(): void {
  useEffect(() => revealFailsafe(), []);
}

export function RevealFailsafe(): null {
  useRevealFailsafe();
  return null;
}
