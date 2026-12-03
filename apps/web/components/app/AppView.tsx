'use client';

import Link from 'next/link';
import { useCallback, useMemo } from 'react';
import type { ChainKey } from '@gemel/sdk';
import type { BatchDTO, Freshness, MoveTraceDTO, StateDTO } from '@/lib/dto';
import { setQueryParam, useNow, useQueryParam } from '@/lib/client/useNow';
import { shapes, usePoll } from '@/lib/client/usePoll';
import { formatAgo, formatClock } from '@/lib/format';
import { BatchRail } from './BatchRail';
import { CustodyPanel } from './CustodyPanel';
import { LatencyPanel, type LatencyResult } from './LatencyPanel';
import { LpStats } from './LpStats';
import { PriceTwice } from './PriceTwice';
import { Scoreboard } from './Scoreboard';
import { ServiceBanner } from './ServiceBanner';
import { TracePanel, type TraceTarget } from './TracePanel';
import styles from './AppView.module.css';

interface Props {
  latency: LatencyResult | null;
  /** The lREACT balance below which demo orders stop, in wei. */
  rcFloorWei: string;
  /** Rendered on the server from the committed results. */
  proof: React.ReactNode;
  /** The judge demo's slot, under the prices. */
  demo?: React.ReactNode;
}

/** `?order=base-12` in the address bar opens that order's trace. */
function parseTarget(raw: string): TraceTarget | null {
  const m = /^(base|unichain)-(\d{1,20})$/.exec(raw);
  return m ? { chain: m[1] as ChainKey, id: m[2] } : null;
}

function Rings() {
  return (
    <svg className={styles.rings} viewBox="0 0 28 16" aria-hidden="true">
      <circle cx="9" cy="8" r="6.25" />
      <circle cx="19" cy="8" r="6.25" />
    </svg>
  );
}

export function AppView({ latency, rcFloorWei, proof, demo }: Props) {
  const state = usePoll<StateDTO>('/api/state', 1000, shapes.state);
  const batches = usePoll<{ batches: BatchDTO[] } & Freshness>('/api/batches?limit=20', 1000, shapes.batches);
  const moves = usePoll<{ moves: MoveTraceDTO[] } & Freshness>('/api/moves?limit=10', 2000, shapes.moves);
  // The clock and the address bar exist only in the browser: both read as empty during the server render.
  const nowMs = useNow();
  const orderParam = useQueryParam('order');
  const target = useMemo(() => parseTarget(orderParam), [orderParam]);

  const trace = useCallback((t: TraceTarget | null) => {
    setQueryParam('order', t ? `${t.chain}-${t.id}` : null);
    if (t) document.getElementById('trace')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  const s = state.data;
  const stale = state.stale || batches.stale;
  const staleSince = Math.min(...[state.staleSinceMs, batches.staleSinceMs].filter((x): x is number => x !== undefined));

  return (
    <main className={styles.page} data-stale={stale ? '' : undefined}>
      <header className={styles.top}>
        <Link href="/" className={styles.brand}>
          <Rings />
          <span>Gemel</span>
        </Link>
        <p className={styles.where}>
          One pool on Base Sepolia and Unichain Sepolia, cleared on Reactive Lasna about once a second
        </p>
        <p className={styles.fresh} aria-live="off">
          {!s ? (
            'Connecting…'
          ) : stale ? (
            <span className={styles.staleWord}>Stale since {formatClock(Number.isFinite(staleSince) ? staleSince : s.asOfMs)}</span>
          ) : (
            <>
              <span className={styles.pulse} aria-hidden="true" />
              Live, read {nowMs ? formatAgo(s.asOfMs, Math.max(nowMs, s.asOfMs)) : 'just now'}
            </>
          )}
        </p>
      </header>

      <div className={styles.banner}>
        <ServiceBanner
          state={s}
          stale={stale}
          staleSinceMs={Number.isFinite(staleSince) ? staleSince : undefined}
          error={state.error}
          rcFloorWei={rcFloorWei}
          nowMs={nowMs}
        />
      </div>

      <div className={styles.live}>
        <PriceTwice state={s} />
      </div>

      <div id="demo" data-slot="demo" className={demo ? styles.block : undefined}>
        {demo}
      </div>

      <div className={styles.block}>
        <TracePanel key={target ? `${target.chain}-${target.id}` : 'none'} target={target} onTarget={trace} nowMs={nowMs} />
      </div>

      <div className={`${styles.block} ${styles.live}`}>
        <BatchRail batches={batches.data?.batches} onTrace={(chain, id) => trace({ chain, id })} />
        {batches.error && !batches.data ? (
          <p className={styles.error}>
            Batches could not be read: {batches.error === 'rpc-unavailable' ? 'the chains did not answer' : 'the data API did not answer'}.
            Asking again every second.
          </p>
        ) : null}
      </div>

      <div className={`${styles.block} ${styles.live}`}>
        <LatencyPanel result={latency} batches={batches.data?.batches} />
      </div>

      <div className={`${styles.block} ${styles.live}`}>
        <CustodyPanel state={s} moves={moves.data?.moves} stuckCallbacks={s?.scoreboard.stuckCallbacks} />
      </div>

      <div className={`${styles.block} ${styles.live}`}>
        <Scoreboard board={s?.scoreboard} />
      </div>

      <div className={styles.block}>{proof}</div>

      <div className={`${styles.block} ${styles.live}`}>
        <LpStats state={s} totalShares={s?.totalShares} />
      </div>

      <footer className={styles.foot}>
        <p>
          Every figure on this page is read from the chains through the data API, or from the committed results of the
          replay. Explorer links open Basescan, Uniscan and Reactscan.
        </p>
      </footer>
    </main>
  );
}
