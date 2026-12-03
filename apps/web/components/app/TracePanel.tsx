'use client';

import { useState } from 'react';
import type { ChainKey } from '@gemel/sdk';
import type { Freshness, OrderTraceDTO } from '@/lib/dto';
import { shapes, usePoll } from '@/lib/client/usePoll';
import { OrderTimeline } from './OrderTimeline';
import styles from './TracePanel.module.css';

export interface TraceTarget {
  chain: ChainKey;
  id: string;
}

const NAME = { base: 'Base Sepolia', unichain: 'Unichain Sepolia' } as const;
const TERMINAL = new Set(['filled', 'refunded', 'reclaimed', 'stuck']);

function errorText(error: string, t: TraceTarget): string {
  if (error === 'not-found') return `No order #${t.id} on ${NAME[t.chain]} yet. Order ids count up from 1 on each chain.`;
  if (error === 'bad-request') return 'That is not an order id: use the whole number the hook gave the order.';
  if (error === 'rpc-unavailable') return 'The chains did not answer this read. Asking again every second.';
  if (error === 'bad-body') return 'The data API sent an answer this page cannot read. Asking again every second.';
  if (error === 'timeout') return 'The data API took more than 20 s to answer. Asking again.';
  return 'The data API did not answer. Asking again every second.';
}

/** Follow one order from its chain through Reactive and back: chosen from a batch below, or by chain and id. */
export function TracePanel({
  target,
  onTarget,
  nowMs,
}: {
  target: TraceTarget | null;
  onTarget: (t: TraceTarget | null) => void;
  nowMs: number;
}) {
  const [chain, setChain] = useState<ChainKey>(target?.chain ?? 'base');
  const [id, setId] = useState(target?.id ?? '');
  const [settled, setSettled] = useState(false);
  const url = target ? `/api/order/${target.chain}/${target.id}` : null;
  const poll = usePoll<{ trace: OrderTraceDTO } & Freshness>(url, settled ? 30_000 : 1000, shapes.order);
  const trace = poll.data?.trace;
  const done = !!trace && TERMINAL.has(trace.outcome) && !trace.incomplete;
  if (done !== settled) setSettled(done);

  return (
    <section className={styles.section} aria-labelledby="trace-title" id="trace">
      <div className={styles.head}>
        <h2 id="trace-title" className={styles.title}>
          Follow an order
        </h2>
        <form
          className={styles.form}
          onSubmit={(e) => {
            e.preventDefault();
            const clean = id.trim();
            if (/^\d{1,20}$/.test(clean)) onTarget({ chain, id: clean });
          }}
        >
          <label className={styles.field}>
            <span className="visually-hidden">Chain</span>
            <select value={chain} onChange={(e) => setChain(e.target.value as ChainKey)}>
              <option value="base">Base Sepolia</option>
              <option value="unichain">Unichain Sepolia</option>
            </select>
          </label>
          <label className={styles.field}>
            <span className="visually-hidden">Order id</span>
            <input
              inputMode="numeric"
              pattern="[0-9]*"
              placeholder="Order id"
              value={id}
              onChange={(e) => setId(e.target.value)}
              size={9}
            />
          </label>
          <button type="submit" className={styles.button}>
            Trace
          </button>
          {target ? (
            <button type="button" className={styles.clear} onClick={() => onTarget(null)}>
              Clear
            </button>
          ) : null}
        </form>
      </div>
      {!target ? (
        <p className={styles.empty}>
          Pick an order from a batch below, or enter its chain and id. The trace follows it from its own chain to Reactive
          Lasna and back, with every transaction linked.
        </p>
      ) : trace ? (
        <>
          <OrderTimeline trace={trace} nowMs={nowMs} />
          {poll.stale ? <p className={styles.note}>Last read before the chains stopped answering; asking again.</p> : null}
        </>
      ) : poll.error ? (
        <p className={styles.note} data-testid="trace-error">
          {errorText(poll.error, target)}
        </p>
      ) : (
        <p className={styles.empty}>
          Reading order #{target.id} on {NAME[target.chain]}…
        </p>
      )}
    </section>
  );
}
