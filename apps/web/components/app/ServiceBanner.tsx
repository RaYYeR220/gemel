import type { StateDTO } from '@/lib/dto';
import { formatAgo, formatClock, formatUnits18 } from '@/lib/format';
import styles from './ServiceBanner.module.css';

interface Props {
  state?: StateDTO;
  stale: boolean;
  staleSinceMs?: number;
  /** Why the state request failed, when it did. */
  error?: string;
  /** The lREACT balance below which demo orders stop, in wei. */
  rcFloorWei: string;
  /** Wall clock; 0 while unknown (server render and hydration). */
  nowMs: number;
}

interface Reason {
  key: string;
  text: React.ReactNode;
}

/** Past this, data that has not been refreshed is called what it is: the chains stopped answering. */
export const STOPPED_AFTER_MS = 5 * 60_000;

/** What is wrong with the service right now, each named; nothing renders while everything is in order. */
export function serviceReasons({ state, stale, staleSinceMs, error, rcFloorWei, nowMs }: Props): Reason[] {
  const out: Reason[] = [];
  if (!state) {
    if (error) {
      out.push({
        key: 'no-data',
        text:
          error === 'rpc-unavailable'
            ? 'No chain data yet: the public RPC endpoints did not answer. Asking again every second.'
            : error === 'bad-body'
              ? 'No chain data yet: the data API sent an answer this page cannot read. Asking again every second.'
              : error === 'timeout'
                ? 'No chain data yet: the data API took more than 20 s to answer. Asking again.'
                : 'No chain data yet: the data API did not answer. Asking again every second.',
      });
    }
    return out;
  }
  if (stale) {
    const since = staleSinceMs ?? state.asOfMs;
    // A delay of a minute or two is a public endpoint throttling or catching up, not an outage: said as such.
    const stopped = nowMs > 0 && nowMs - since > STOPPED_AFTER_MS;
    out.push({
      key: 'stale',
      text: stopped ? (
        <>
          Stale since {formatClock(since)} ({formatAgo(since, nowMs)}): the chains stopped answering, so the figures below
          are the last ones read.
        </>
      ) : (
        <>Live reads delayed — showing data from {nowMs ? formatAgo(since, nowMs) : formatClock(since)}.</>
      ),
    });
  }
  if (state.rc.paused) {
    out.push({ key: 'paused', text: 'The pool is paused: every waiting order is refunded instead of cleared.' });
  }
  if (BigInt(state.rc.debt) > 0n) {
    out.push({
      key: 'rc-debt',
      text: `The clearing contract owes ${formatUnits18(state.rc.debt)} lREACT to Reactive: nothing it sends is delivered until that is paid.`,
    });
  }
  if (BigInt(state.rc.balance) < BigInt(rcFloorWei)) {
    out.push({
      key: 'rc-balance',
      text: `The clearing contract's balance is ${formatUnits18(state.rc.balance)} lREACT, under the ${formatUnits18(rcFloorWei)} lREACT floor: demo orders are off until it is topped up.`,
    });
  }
  for (const chain of ['base', 'unichain'] as const) {
    const debt = BigInt(state.chains[chain].proxyDebt);
    if (debt > 0n) {
      out.push({
        key: `proxy-debt-${chain}`,
        text: `The ${chain === 'base' ? 'Base' : 'Unichain'} hook owes the callback proxy ${formatUnits18(debt)} ETH: callbacks to it wait until that is paid.`,
      });
    }
  }
  return out;
}

export function ServiceBanner(props: Props) {
  const reasons = serviceReasons(props);
  if (reasons.length === 0) return null;
  return (
    <div className={styles.banner} role="status" data-testid="service-banner">
      <p className={styles.title}>{reasons.length === 1 ? 'Service notice' : `${reasons.length} service notices`}</p>
      <ul className={styles.list}>
        {reasons.map((r) => (
          <li key={r.key} data-reason={r.key}>
            {r.text}
          </li>
        ))}
      </ul>
    </div>
  );
}
