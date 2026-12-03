import type { OrderTraceDTO } from '@/lib/dto';
import { formatClock, formatMs, formatPriceX96, formatUnits18, formatUnits6 } from '@/lib/format';
import { TxLink } from './Links';
import styles from './OrderTimeline.module.css';

const NAME = { base: 'Base Sepolia', unichain: 'Unichain Sepolia' } as const;

/** The hook opens `reclaim` this long after a market order is placed (RECLAIM_DELAY 300 s + RECLAIM_GRACE 120 s). */
const MARKET_RECLAIM_AFTER_MS = 420_000;
/** A market order waits at most 30 s for a fill; past a minute the timeline stops waiting and says so. */
const OVERDUE_MS = 60_000;

type StepState = 'done' | 'waiting' | 'end' | 'alert';

interface Step {
  key: string;
  title: React.ReactNode;
  state: StepState;
  body?: React.ReactNode;
}

const paidAmount = (t: OrderTraceDTO) => (t.isBuy ? `${formatUnits18(t.amountOut)} gETH` : `${formatUnits6(t.amountOut)} USDC`);
const inputAmount = (t: OrderTraceDTO) => (t.isBuy ? `${formatUnits6(t.amountIn)} USDC` : `${formatUnits18(t.amountIn)} gETH`);

function stepsOf(t: OrderTraceDTO, nowMs: number): { steps: Step[]; note?: React.ReactNode; noteAlert?: boolean } {
  const chain = NAME[t.chain];
  const steps: Step[] = [
    {
      key: 'placed',
      state: 'done',
      title: `Placed on ${chain}`,
      body: (
        <>
          <span className="num">block {t.originBlock}</span>
          <span className="num">{formatClock(t.originTsMs)}</span>
          <TxLink chain={t.chain} hash={t.originTx} />
        </>
      ),
    },
  ];

  if (t.seen) {
    steps.push({
      key: 'seen',
      state: 'done',
      title: 'Seen on Reactive Lasna',
      body: (
        <>
          <span className="num">Lasna block {t.seen.lasnaBlock}</span>
          <TxLink chain="lasna" hash={t.seen.lasnaTx} />
        </>
      ),
    });
  }

  if (t.batch) {
    const after = t.seen ? Number(BigInt(t.batch.lasnaBlock) - BigInt(t.seen.lasnaBlock)) : undefined;
    steps.push({
      key: 'cleared',
      state: 'done',
      title: (
        <>
          Cleared in batch <span className="num">#{t.batch.batchId}</span> at one price,{' '}
          <span className={styles.price}>{formatPriceX96(t.batch.priceX96)}</span> USDC per gETH
        </>
      ),
      body: (
        <>
          <span className="num">Lasna block {t.batch.lasnaBlock}</span>
          {after !== undefined ? <span>{after === 1 ? '1 block' : `${after} blocks`} after it was seen</span> : null}
          {t.batch.crossChain ? <span>with orders from both chains</span> : null}
          <TxLink chain="lasna" hash={t.batch.lasnaTx} />
        </>
      ),
    });
  }

  const settledBody = t.settle ? (
    <>
      <span className="num">block {t.settle.block}</span>
      <span className="num">{formatClock(t.settle.tsMs)}</span>
      <TxLink chain={t.chain} hash={t.settle.tx} />
    </>
  ) : null;

  switch (t.outcome) {
    case 'filled': {
      steps.push({ key: 'settled', state: 'done', title: `Settled on ${chain}`, body: settledBody });
      steps.push({ key: 'paid', state: 'end', title: `Paid ${paidAmount(t)}` });
      return {
        steps,
        note: t.incomplete
          ? 'Trace incomplete: an endpoint trailed the chain, so this fill is not counted as a latency sample. It is traced again on the next read.'
          : undefined,
      };
    }
    case 'refunded': {
      steps.push({ key: 'refunded', state: 'end', title: `Refunded on ${chain}`, body: settledBody });
      return {
        steps,
        note: (
          <>
            Refunded: the input went back in full ({inputAmount(t)})
            {t.refundLatencyMs !== undefined ? <>, {formatMs(t.refundLatencyMs)} after the order</> : null}. The clearing
            contract refunds a market order that waited 30 s, a limit order at its deadline, and every waiting order
            while the pool is paused.
          </>
        ),
      };
    }
    case 'reclaimed': {
      steps.push({ key: 'reclaimed', state: 'end', title: `Reclaimed on ${chain}` });
      return { steps, note: `The trader took the input (${inputAmount(t)}) back with reclaim on ${chain}; the order is closed.` };
    }
    case 'stuck': {
      const opensMs = t.originTsMs + MARKET_RECLAIM_AFTER_MS;
      const open = nowMs >= opensMs;
      steps.push({ key: 'stuck', state: 'alert', title: 'Stuck' });
      return {
        noteAlert: true,
        steps,
        note: (
          <>
            The clearing contract gave this order up after {chain} refused its fill. The input ({inputAmount(t)}) stays in
            the hook and is reclaimable by the trader{' '}
            {open ? (
              <>now</>
            ) : (
              <>
                from <span className="num">{formatClock(opensMs)}</span>
              </>
            )}{' '}
            (7 min after placement for a market order, 2 min after the deadline for a limit order):{' '}
            <code className="mono">
              gemel reclaim --chain {t.chain} {t.orderId}
            </code>
          </>
        ),
      };
    }
    case 'pending': {
      const ageMs = nowMs - t.originTsMs;
      if (ageMs > OVERDUE_MS) {
        steps.push({ key: 'waiting', state: 'alert', title: 'Not settled yet' });
        return {
          noteAlert: true,
          steps,
          note: (
            <>
              Placed {Math.round(ageMs / 1000)} s ago and still waiting — market orders refund after 30 s. A limit order
              waits for its deadline. If nothing arrives, the input is reclaimable from{' '}
              <span className="num">{formatClock(t.originTsMs + MARKET_RECLAIM_AFTER_MS)}</span>.
            </>
          ),
        };
      }
      steps.push({
        key: 'waiting',
        state: 'waiting',
        title: t.seen ? 'Waiting for its batch' : 'Waiting for Reactive to see it',
        body: <span className="num">{Math.max(0, Math.round(ageMs / 1000))} s since it was placed</span>,
      });
      return { steps };
    }
  }
}

/** One order's loop: placed on its chain, seen and cleared on Reactive, settled and paid back on its chain. */
export function OrderTimeline({ trace, nowMs }: { trace: OrderTraceDTO; /** Wall clock; 0 while unknown. */ nowMs: number }) {
  const { steps, note, noteAlert } = stepsOf(trace, nowMs);
  const legBlocks =
    trace.seen && trace.batch ? Number(BigInt(trace.batch.lasnaBlock) - BigInt(trace.seen.lasnaBlock)) : undefined;

  return (
    <article className={styles.timeline} data-testid="timeline" data-outcome={trace.outcome}>
      <header className={styles.head}>
        <div>
          <p className={styles.order}>
            Order <span className="mono">#{trace.orderId}</span> on {NAME[trace.chain]}
          </p>
          <p className={styles.what}>
            {trace.isBuy ? `Buy gETH with ${inputAmount(trace)}` : `Sell ${inputAmount(trace)} for USDC`}
          </p>
        </div>
        <div className={styles.total}>
          {trace.latencyMs !== undefined ? (
            <>
              <p className={styles.totalValue}>{formatMs(trace.latencyMs)}</p>
              <p className={styles.totalLabel}>
                order to fill, block times
                {legBlocks !== undefined ? `; Lasna leg ${legBlocks === 1 ? '1 block' : `${legBlocks} blocks`}` : ''}
              </p>
            </>
          ) : (
            <p className={styles.totalLabel}>
              {trace.outcome === 'filled' && trace.incomplete
                ? 'No latency: trace incomplete'
                : trace.outcome === 'pending'
                  ? 'Not filled yet'
                  : 'No fill, so no fill latency'}
            </p>
          )}
        </div>
      </header>
      <ol className={styles.steps}>
        {steps.map((s) => (
          <li key={s.key} className={styles.step} data-state={s.state}>
            <span className={styles.dot} aria-hidden="true">
              {s.state === 'waiting' ? <span className={styles.spinner} data-spinner /> : null}
            </span>
            <div className={styles.stepText}>
              <p className={styles.stepTitle}>{s.title}</p>
              {s.body ? <p className={styles.stepBody}>{s.body}</p> : null}
            </div>
          </li>
        ))}
      </ol>
      {trace.skips > 0 ? (
        <p className={styles.alertNote}>
          {NAME[trace.chain]} refused {trace.skips === 1 ? '1 earlier settlement item' : `${trace.skips} earlier settlement items`}{' '}
          for this order before the one that paid it.
        </p>
      ) : null}
      {note ? <p className={noteAlert ? styles.alertNote : styles.note}>{note}</p> : null}
      <p className={styles.fine}>
        Times are block times on {NAME[trace.chain]} ({trace.resolutionMs === 200 ? 'to 200 ms' : 'to the second'}); the
        Reactive legs are counted in Lasna blocks.
      </p>
    </article>
  );
}
