'use client';

import { useEffect, useRef } from 'react';
import type { ArrivalWindow } from '@/lib/landing';
import { OmniRing } from './gemel/omniRing';
import s from './Landing.module.css';

export interface OmniCard {
  dtSec: number;
  title: string;
  rows: { label: string; value: string }[];
}

interface Props {
  window: ArrivalWindow;
  cards: [OmniCard, OmniCard];
  /** How many real orders the stream holds, and over how many seconds. */
  footnote: string;
}

/** When the static frame is drawn: just after the burst, when the 1 s ring has cleared it and the 7 s ring still holds it. */
const STATIC_AT = (w: ArrivalWindow) => {
  const burst = w.arrivals.reduce((m, a, i, xs) => (i > 0 && a.t - xs[i - 1].t < 400 ? Math.max(m, a.t) : m), 0);
  return Math.min(w.lengthMs - 1, burst + 1500);
};

function Ring({ window: w, dtSec }: { window: ArrivalWindow; dtSec: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const count = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let ring: OmniRing;
    const onWaiting = (n: number) => {
      if (count.current) count.current.textContent = String(n);
    };
    try {
      ring = new OmniRing(el, w.arrivals, w.lengthMs, dtSec * 1000, onWaiting);
    } catch {
      return;
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const still = () => ring.draw(STATIC_AT(w), 0, false);
    if (reduced) {
      still();
      const onResize = () => {
        ring.layout();
        still();
      };
      window.addEventListener('resize', onResize);
      return () => window.removeEventListener('resize', onResize);
    }
    // one frame now, so the ring is there even before it scrolls into view (or in a full-page capture)
    still();
    let raf = 0;
    let visible = !('IntersectionObserver' in window);
    const t0 = performance.now() - STATIC_AT(w) + 4000;
    const tick = (now: number) => {
      if (visible && !document.hidden) ring.draw((now - t0) % w.lengthMs, now, true);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    let io: IntersectionObserver | undefined;
    if ('IntersectionObserver' in window) {
      io = new IntersectionObserver(([e]) => {
        visible = e.isIntersecting;
      });
      io.observe(el);
    }
    // a resize clears the canvas: draw the still frame again until the loop takes over
    const onResize = () => {
      ring.layout();
      still();
    };
    window.addEventListener('resize', onResize);
    return () => {
      cancelAnimationFrame(raf);
      io?.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, [w, dtSec]);
  return (
    <>
      <canvas ref={canvas} className={s.omniCanvas} aria-hidden="true" />
      <p className={s.waiting}>
        Orders waiting for the batch: <span ref={count} className={s.num}>0</span>
      </p>
    </>
  );
}

export function WhyOmni({ window: w, cards, footnote }: Props) {
  return (
    <section className={s.section} id="why-omni" aria-labelledby="omni-title" data-reveal>
      <div className={s.head}>
        <h2 id="omni-title" className={s.h2}>
          Why Reactive Omni
        </h2>
        <blockquote className={s.quote}>
          “Every loop runs from an event, through Reactive, to a callback, and every second in it counts.”
        </blockquote>
        <p className={s.intro}>
          Gemel&rsquo;s batch is the Reactive block. Here is the same stream of real orders, batched on Omni&rsquo;s blocks
          about a second apart, and on the seven-second blocks Reactive ran before.
        </p>
      </div>
      <div className={s.omniGrid}>
        {cards.map((c) => (
          <figure key={c.dtSec} className={s.omniCard} data-testid={`omni-${c.dtSec}s`}>
            <figcaption className={s.omniTitle}>{c.title}</figcaption>
            <Ring window={w} dtSec={c.dtSec} />
            <dl className={s.omniRows}>
              {c.rows.map((r) => (
                <div key={r.label}>
                  <dt>{r.label}</dt>
                  <dd>{r.value}</dd>
                </div>
              ))}
            </dl>
          </figure>
        ))}
      </div>
      <p className={s.foot}>{footnote}</p>
    </section>
  );
}
