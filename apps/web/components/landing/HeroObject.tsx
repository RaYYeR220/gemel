'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { PlayBatch, PlayMove } from '@/lib/heroModel';
import { GemelHero } from './gemel/heroEngine';
import { useLive } from './LiveData';
import s from './Hero.module.css';

interface Props {
  batches: PlayBatch[];
  moves: PlayMove[];
  source: 'live' | 'recorded';
  /** Hold the first batch back until the live API has answered, so the source does not switch mid-play. */
  ready: boolean;
  reducedMotion: boolean;
}

/**
 * The gemel ring, replaying real batches. The canvas covers the whole hero section (its parent); the object centres
 * on the element marked `data-stage` inside it. Labels are HTML that rides the object.
 */
export function HeroObject({ batches, moves, source, ready, reducedMotion }: Props) {
  const layer = useRef<HTMLDivElement>(null);
  const engine = useRef<GemelHero | null>(null);

  useEffect(() => {
    const el = layer.current;
    const hero = el?.parentElement;
    const stage = hero?.querySelector<HTMLElement>('[data-stage]');
    if (!el || !hero || !stage) return;
    const q = <T extends HTMLElement>(k: string) => el.querySelector<T>(`[data-k="${k}"]`)!;
    let g: GemelHero;
    try {
      g = new GemelHero(
        {
          hero,
          stage,
          canvas: q<HTMLCanvasElement>('canvas'),
          tags: [q('tag0'), q('tag1')],
          stamp: q('stamp'),
          stampCap: q('cap'),
          stampPrice: q('price'),
          stampSub: q('sub'),
          moveTags: [q('move0'), q('move1')],
          tip: q('tip'),
          pin: q('pin'),
          summary: q('summary'),
        },
        { accent: s.accent, roll: s.roll, on: s.on },
        reducedMotion,
      );
    } catch {
      return;
    }
    engine.current = g;
    g.start();
    let rt: ReturnType<typeof setTimeout> | undefined;
    const onResize = () => {
      clearTimeout(rt);
      rt = setTimeout(() => g.layout(), 80);
    };
    window.addEventListener('resize', onResize);
    const ro = new ResizeObserver(onResize);
    ro.observe(stage);
    document.fonts?.ready.then(() => g.layout());
    return () => {
      window.removeEventListener('resize', onResize);
      ro.disconnect();
      clearTimeout(rt);
      g.destroy();
      engine.current = null;
    };
  }, [reducedMotion]);

  useEffect(() => {
    if (ready) engine.current?.setData(batches, moves, source);
  }, [batches, moves, source, ready, reducedMotion]);

  return (
    <div ref={layer} className={s.layer} data-hero-source={ready ? source : undefined}>
      <canvas
        data-k="canvas"
        className={s.canvas}
        role="img"
        aria-label="Two dotted hoops, Base Sepolia and Unichain Sepolia, carry real orders as beads. Each batch they glide to the clasp where the hoops meet, the buys and sells cancel, one price is stamped over the clasp, and the fills glide back to their own chains."
      />
      <div className={s.grain} aria-hidden="true" />
      <div className={s.ov} aria-hidden="true">
        <div data-k="tag0" className={`${s.tag} ${s.tagA}`}>
          <b>Base Sepolia</b>
          <span>&nbsp;</span>
          <span />
        </div>
        <div data-k="tag1" className={`${s.tag} ${s.tagB}`}>
          <b>Unichain Sepolia</b>
          <span>&nbsp;</span>
          <span />
        </div>
        <div data-k="stamp" className={s.stamp} data-testid="hero-stamp">
          <span data-k="cap" className={s.cap}>
            &nbsp;
          </span>
          <span data-k="price" className={s.px} data-testid="hero-price">
            &nbsp;
          </span>
          <span className={s.unit}>USDC per gETH</span>
          <span data-k="sub" className={s.sub} />
        </div>
        <div data-k="pin" className={s.pin}>
          Reactive Lasna · one pool
        </div>
        <div data-k="move0" className={s.move}>
          <b />
          <span />
        </div>
        <div data-k="move1" className={s.move}>
          <b />
          <span />
        </div>
      </div>
      <div data-k="tip" className={s.tip} aria-hidden="true" />
      <p data-k="summary" className="visually-hidden" aria-live="off" />
    </div>
  );
}

const REDUCE = '(prefers-reduced-motion: reduce)';

function subscribeMotion(cb: () => void): () => void {
  const mq = window.matchMedia(REDUCE);
  mq.addEventListener('change', cb);
  return () => mq.removeEventListener('change', cb);
}

/** The viewer's reduced-motion setting; false on the server. */
const useReducedMotion = (): boolean =>
  useSyncExternalStore(
    subscribeMotion,
    () => window.matchMedia(REDUCE).matches,
    () => false,
  );

/** Wires the hero object to the landing's live data and the viewer's motion setting. */
export function LiveHeroObject() {
  const live = useLive();
  const reduced = useReducedMotion();
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    // If the API is slow, start on the recorded batches rather than keep the ring empty.
    const t = setTimeout(() => setTimedOut(true), 2500);
    return () => clearTimeout(t);
  }, []);
  return (
    <HeroObject
      batches={live.batches}
      moves={live.moves}
      source={live.source}
      ready={live.settled || timedOut}
      reducedMotion={reduced}
    />
  );
}
