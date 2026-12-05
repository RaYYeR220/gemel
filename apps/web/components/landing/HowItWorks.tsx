'use client';

import { explorerTx } from '@gemel/sdk';
import type { PlayBatch } from '@/lib/heroModel';
import { useLive } from './LiveData';
import s from './Landing.module.css';

const sec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The latest batch that cleared orders from both chains together, else the latest batch. */
function example(list: PlayBatch[]): PlayBatch | undefined {
  return [...list].reverse().find((b) => b.counts[0] > 0 && b.counts[1] > 0) ?? list[list.length - 1];
}

export function HowItWorks() {
  const { batches, source } = useLive();
  const b = example(batches);
  const batchLink = b ? (
    <a href={explorerTx('lasna', b.lasnaTx as `0x${string}`)} target="_blank" rel="noreferrer" className={s.link}>
      Batch #{b.id}
    </a>
  ) : null;
  const paid = b
    ? ([0, 1] as const)
        .filter((c) => b.paidMs[c] !== undefined)
        .map((c) => `${sec(b.paidMs[c]!)} on ${c === 0 ? 'Base' : 'Unichain'}`)
    : [];
  return (
    <section className={s.section} id="how" aria-labelledby="how-title" data-reveal>
      <div className={s.head}>
        <h2 id="how-title" className={s.h2}>
          How it clears
        </h2>
        <p className={s.intro}>
          A swap on either chain becomes an order. A contract on Reactive Lasna clears every waiting order from both chains
          at once, block by block, and a callback pays each order on the chain it came from.
        </p>
      </div>
      <ol className={s.steps}>
        <li className={s.step}>
          <h3 className={s.h3}>Swap on either chain</h3>
          <p>Trade gETH for USDC on Base Sepolia or Unichain Sepolia, through the same Uniswap v4 pool on both.</p>
          {b ? (
            <p className={s.detail} data-testid="how-detail">
              {source === 'recorded' ? 'Recorded on testnet: ' : null}
              {batchLink} took {plural(b.counts[0], 'order')} on Base and {b.counts[1]} on Unichain.
            </p>
          ) : null}
        </li>
        <li className={s.step}>
          <h3 className={s.h3}>Clear at one price</h3>
          <p>
            Buys and sells that meet inside the batch net against each other. Only the rest trades against the one curve,
            and every order in the batch gets the same price.
          </p>
          {b ? (
            <p className={s.detail}>
              All {b.orders.length} at <span className={s.price}>{b.priceText}</span> USDC per gETH
              {b.blocks !== undefined ? `, ${plural(b.blocks, 'Lasna block')} after Reactive saw them` : ''}.
            </p>
          ) : null}
        </li>
        <li className={s.step}>
          <h3 className={s.h3}>Get paid on your chain</h3>
          <p>
            The clearing contract calls back to each chain it owes, and the hook pays the fill there. When a chain runs short,
            inventory moves itself across.
          </p>
          {b && paid.length ? <p className={s.detail}>Paid {paid.join(', ')} after the order.</p> : null}
        </li>
      </ol>
    </section>
  );
}
