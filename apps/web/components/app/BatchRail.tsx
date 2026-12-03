'use client';

import { useState } from 'react';
import type { ChainKey } from '@gemel/sdk';
import type { BatchDTO, OrderTraceDTO } from '@/lib/dto';
import { formatMs, formatPriceX96, formatUnits18, formatUnits6, splitVolume } from '@/lib/format';
import { TxLink } from './Links';
import styles from './BatchRail.module.css';

const SIDES: { key: ChainKey; name: string }[] = [
  { key: 'base', name: 'Base Sepolia' },
  { key: 'unichain', name: 'Unichain Sepolia' },
];

const OUTCOME_WORD: Record<OrderTraceDTO['outcome'], string> = {
  filled: 'filled',
  refunded: 'refunded',
  reclaimed: 'reclaimed',
  stuck: 'stuck',
  pending: 'waiting',
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function sideWords(orders: OrderTraceDTO[]): string {
  const buys = orders.filter((o) => o.isBuy).length;
  const sells = orders.length - buys;
  return [buys ? plural(buys, 'buy') : '', sells ? plural(sells, 'sell') : ''].filter(Boolean).join(', ');
}

function ChainCell({ batch, chain, name }: { batch: BatchDTO; chain: ChainKey; name: string }) {
  const orders = batch.orders.filter((o) => o.chain === chain);
  const settle = batch.settles.find((s) => s.chain === chain);
  return (
    <div role="cell" className={styles.chainCell} data-col={chain}>
      <span className={styles.mobileLabel} aria-hidden="true">
        {name}
      </span>
      {orders.length === 0 && !settle ? (
        <span className={styles.none}>no orders</span>
      ) : (
        <>
          <span className={styles.count}>{orders.length ? sideWords(orders) : 'no orders in the trace'}</span>
          {settle ? (
            settle.appliedTx ? (
              <span className={styles.sub}>
                settled <TxLink chain={chain} hash={settle.appliedTx} />
              </span>
            ) : (
              <span className={styles.sub}>settlement #{settle.settleId} sent, not landed yet</span>
            )
          ) : (
            <span className={styles.sub}>no settlement found</span>
          )}
        </>
      )}
    </div>
  );
}

function Split({ batch }: { batch: BatchDTO }) {
  const { nettedQuote, ammQuote } = splitVolume(batch);
  const total = nettedQuote + ammQuote;
  const nettedPct = total > 0n ? Number((nettedQuote * 1000n) / total) / 10 : 0;
  return (
    <div role="cell" className={styles.split}>
      <span className={styles.mobileLabel} aria-hidden="true">
        Netted and to the curve, USDC
      </span>
      <span
        className={styles.bar}
        role="img"
        aria-label={`${formatUnits6(nettedQuote)} USDC netted between buyers and sellers, ${formatUnits6(ammQuote)} USDC traded against the curve`}
      >
        {nettedPct > 0 ? <span className={styles.netted} style={{ width: `${nettedPct}%` }} /> : null}
        {nettedPct < 100 && total > 0n ? <span className={styles.amm} /> : null}
      </span>
      <span className={styles.splitFigures}>
        <span>
          <span className="num">{formatUnits6(nettedQuote)}</span> netted
        </span>
        <span>
          <span className="num">{formatUnits6(ammQuote)}</span> curve
        </span>
      </span>
    </div>
  );
}

function StateCell({ batch }: { batch: BatchDTO }) {
  const refunded = batch.orders.filter((o) => o.outcome === 'refunded').length;
  const skips = batch.orders.reduce((n, o) => n + o.skips, 0);
  const notes: { text: string; alert?: boolean }[] = [];
  if (batch.waiting > 0) notes.push({ text: `${batch.waiting} waiting` });
  if (refunded > 0) notes.push({ text: `${refunded} refunded` });
  if (skips > 0) notes.push({ text: plural(skips, 'skip'), alert: true });
  if (batch.undecodedRequests) notes.push({ text: `${batch.undecodedRequests} not decoded`, alert: true });
  if (batch.incomplete) notes.push({ text: 'trace incomplete' });
  return (
    <div role="cell" className={styles.state}>
      <span className="num">{batch.filled} filled</span>
      {notes.map((n) => (
        <span key={n.text} className={n.alert ? styles.alertNote : styles.sub}>
          {n.text}
        </span>
      ))}
    </div>
  );
}

function OrderList({ batch, onTrace }: { batch: BatchDTO; onTrace: (chain: ChainKey, id: string) => void }) {
  return (
    <div className={styles.orders}>
      {SIDES.map(({ key, name }) => {
        const orders = batch.orders.filter((o) => o.chain === key);
        return (
          <div key={key} className={styles.orderSide} data-side={key}>
            <p className={styles.orderSideTitle}>{name}</p>
            {orders.length === 0 ? (
              <p className={styles.none}>No orders from this chain.</p>
            ) : (
              <ul className={styles.orderItems}>
                {orders.map((o) => (
                  <li key={`${o.chain}-${o.orderId}`} className={styles.orderItem}>
                    <span className="mono">#{o.orderId}</span>
                    <span>
                      {o.isBuy ? `buy with ${formatUnits6(o.amountIn)} USDC` : `sell ${formatUnits18(o.amountIn)} gETH`}
                    </span>
                    <span className={o.outcome === 'stuck' ? styles.alertNote : styles.sub}>
                      {OUTCOME_WORD[o.outcome]}
                      {o.latencyMs !== undefined ? ` in ${formatMs(o.latencyMs)}` : ''}
                    </span>
                    <TxLink chain={o.chain} hash={o.originTx} />
                    <button type="button" className={styles.traceButton} onClick={() => onTrace(o.chain, o.orderId)}>
                      Trace
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}

function BatchRow({ batch, fresh, onTrace }: { batch: BatchDTO; fresh: boolean; onTrace: (chain: ChainKey, id: string) => void }) {
  const [open, setOpen] = useState(false);
  const panelId = `batch-${batch.batchId}-orders`;
  return (
    <>
      <div
        role="row"
        className={`${styles.row} ${fresh ? styles.fresh : ''} ${open ? styles.rowOpen : ''}`}
        data-testid="batch-row"
        data-batch-id={batch.batchId}
      >
        <ChainCell batch={batch} chain="base" name="Base Sepolia" />
        <div role="cell" className={styles.id}>
          <TxLink chain="lasna" hash={batch.lasnaTx}>
            <span className="num">#{batch.batchId}</span>
          </TxLink>
        </div>
        <div role="cell" className={styles.priceCell}>
          <span className={styles.price} data-price>
            {formatPriceX96(batch.priceX96)}
          </span>
        </div>
        <div role="cell" className={styles.flow}>
          <span className={styles.mobileLabel} aria-hidden="true">
            In
          </span>
          <span>
            <span className="num">{formatUnits6(batch.buyQuoteIn)}</span> USDC buying
          </span>
          <span>
            <span className="num">{formatUnits18(batch.sellBaseIn)}</span> gETH selling
          </span>
        </div>
        <Split batch={batch} />
        <StateCell batch={batch} />
        <ChainCell batch={batch} chain="unichain" name="Unichain Sepolia" />
        <div role="cell" className={styles.toggle}>
          <button
            type="button"
            className={styles.toggleButton}
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? 'Hide orders' : 'Orders'}
          </button>
        </div>
      </div>
      {open ? (
        <div role="row" className={styles.panelRow}>
          <div role="cell" aria-colspan={8} id={panelId}>
            <OrderList batch={batch} onTrace={onTrace} />
          </div>
        </div>
      ) : null}
    </>
  );
}

/** Every recent batch, newest first: Base on the left, the batch and its one price in the middle, Unichain on the right. */
export function BatchRail({
  batches,
  onTrace,
}: {
  batches?: BatchDTO[];
  onTrace: (chain: ChainKey, id: string) => void;
}) {
  // Rows present on the first answer appear at once; later batches slide in as they clear.
  const [seen, setSeen] = useState<Set<string> | null>(null);
  if (batches && !seen) setSeen(new Set(batches.map((b) => b.batchId)));
  const sorted = batches ? [...batches].sort((a, b) => (BigInt(b.batchId) > BigInt(a.batchId) ? 1 : -1)) : undefined;

  return (
    <section className={styles.section} aria-labelledby="rail-title">
      <div className={styles.head}>
        <h2 id="rail-title" className={styles.title}>
          Batches
        </h2>
        <p className={styles.lede}>
          Orders from both chains, cleared together on Reactive Lasna at one price. Netted volume met the other side
          inside the batch; only the rest traded against the curve.
        </p>
      </div>
      {!sorted ? (
        <p className={styles.empty}>Reading recent batches from Reactive Lasna…</p>
      ) : sorted.length === 0 ? (
        <p className={styles.empty}>No batch has cleared yet. One clears in the second after the first swap on either chain.</p>
      ) : (
        <div role="table" aria-labelledby="rail-title">
          <div role="rowgroup">
            <div role="row" className={styles.header}>
              <span role="columnheader">Base Sepolia</span>
              <span role="columnheader">Batch</span>
              <span role="columnheader">Price, USDC per gETH</span>
              <span role="columnheader">In</span>
              <span role="columnheader">Netted, curve (USDC)</span>
              <span role="columnheader">Outcome</span>
              <span role="columnheader" className={styles.right}>
                Unichain Sepolia
              </span>
              <span role="columnheader">
                <span className="visually-hidden">Orders</span>
              </span>
            </div>
          </div>
          <div role="rowgroup" className={styles.rail}>
            {sorted.map((b) => (
              <BatchRow key={b.batchId} batch={b} fresh={!!seen && !seen.has(b.batchId)} onTrace={onTrace} />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
