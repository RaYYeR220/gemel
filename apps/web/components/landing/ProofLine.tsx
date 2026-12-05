'use client';

import { formatClock } from '@/lib/format';
import { useLive } from './LiveData';
import s from './Landing.module.css';

interface Props {
  /** Median order-to-fill per chain over the latency run, as "2.4". */
  baseSec: string;
  unichainSec: string;
}

/** The live line under the calls to action: where it runs, the batch the clearing contract is on, how fast fills land. */
export function ProofLine({ baseSec, unichainSec }: Props) {
  const { latestBatchId, stateStale, stateStaleSinceMs } = useLive();
  return (
    <p className={s.proof} data-testid="proof-line">
      <span className={s.live} data-stale={stateStale ? '' : undefined}>
        Live on Reactive Lasna · Base Sepolia · Unichain Sepolia
      </span>
      {latestBatchId ? (
        <span className={s.num} data-testid="proof-batch">
          batch #{latestBatchId}
        </span>
      ) : null}
      <span className={s.num} data-testid="proof-median">
        median {baseSec} s on Base, {unichainSec} s on Unichain
      </span>
      {stateStale && stateStaleSinceMs ? <span className={s.stale}>stale since {formatClock(stateStaleSinceMs)}</span> : null}
    </p>
  );
}
