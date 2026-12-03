import { FEE_PIPS } from '@gemel/sdk';
import type { StateDTO } from '@/lib/dto';
import { formatPriceX96, formatUnits18, formatUnits6 } from '@/lib/format';
import styles from './LpStats.module.css';

const FEE = `${(FEE_PIPS / 10_000).toFixed(2)}%`;

const group = (s: string) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** The pool LPs own: its reserves on the clearing contract, the shares outstanding, and what it charges. */
export function LpStats({ state, totalShares }: { state?: StateDTO; totalShares?: string }) {
  return (
    <section className={styles.section} aria-labelledby="lp-title">
      <h2 id="lp-title" className={styles.title}>
        The pool
      </h2>
      <dl className={styles.stats}>
        <div>
          <dt>Reserves</dt>
          <dd>
            {state ? (
              <>
                <span className="num">{formatUnits18(state.reserves.base)}</span> gETH
                <br />
                <span className="num">{formatUnits6(state.reserves.quote)}</span> USDC
              </>
            ) : (
              '—'
            )}
          </dd>
        </div>
        <div>
          <dt>Curve mid price</dt>
          <dd>{state ? <><span className="num">{formatPriceX96(state.midPriceX96)}</span> USDC per gETH</> : '—'}</dd>
        </div>
        <div>
          <dt>LP shares outstanding</dt>
          <dd>{totalShares ? <span className="num">{group(totalShares)}</span> : state ? 'not read' : '—'}</dd>
        </div>
        <div>
          <dt>Fee</dt>
          <dd>{FEE} on the residual only</dd>
        </div>
      </dl>
      <p className={styles.note}>
        Buyers and sellers who meet inside a batch pay no curve fee. Only what is left over trades against the curve, and
        that pays {FEE} to the LPs. One pool backs both chains: the reserves above are the whole of it.
      </p>
    </section>
  );
}
