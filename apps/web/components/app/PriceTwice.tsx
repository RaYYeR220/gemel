import type { StateDTO } from '@/lib/dto';
import { formatPriceX96 } from '@/lib/format';
import styles from './PriceTwice.module.css';

const CHAINS = [
  { key: 'base', name: 'Base Sepolia' },
  { key: 'unichain', name: 'Unichain Sepolia' },
] as const;

/** Two interlocked rings: the two chains held by one pool. */
function Rings() {
  return (
    <svg className={styles.rings} viewBox="0 0 28 16" aria-hidden="true">
      <circle cx="9" cy="8" r="6.25" />
      <circle cx="19" cy="8" r="6.25" />
    </svg>
  );
}

/**
 * The price each hook last settled at, read from each chain on its own: Base on the left, Unichain on the right.
 * The badge says "match" only when both hooks report the same batch.
 */
export function PriceTwice({ state }: { state?: StateDTO }) {
  const base = state?.chains.base;
  const uni = state?.chains.unichain;
  const settledAny = !!base && !!uni && (base.lastBatchId !== '0' || uni.lastBatchId !== '0');
  const sameBatch = settledAny && base.lastBatchId === uni.lastBatchId;
  const samePrice = sameBatch && base.lastPriceX96 === uni.lastPriceX96;

  return (
    <section className={styles.section} aria-labelledby="price-twice-title">
      <h2 id="price-twice-title" className="visually-hidden">
        Last clearing price on each chain
      </h2>
      <div className={styles.twice}>
        {CHAINS.map(({ key, name }) => {
          const c = state?.chains[key];
          return (
            <div key={key} className={styles.pane} data-side={key} data-testid={`price-pane-${key}`}>
              <p className={styles.chain}>{name}</p>
              <p className={styles.price}>
                {c && c.lastBatchId !== '0' ? (
                  <span key={c.lastBatchId} className={styles.value} data-price>
                    {formatPriceX96(c.lastPriceX96)}
                  </span>
                ) : (
                  <span className={styles.empty}>—</span>
                )}
              </p>
              <p className={styles.meta}>
                {!c ? (
                  'USDC per gETH, reading the hook…'
                ) : c.lastBatchId === '0' ? (
                  'no batch settled yet'
                ) : (
                  <>
                    USDC per gETH, paid in batch <span className="num">#{c.lastBatchId}</span>
                  </>
                )}
              </p>
            </div>
          );
        })}
        <div className={styles.seam} aria-live="polite">
          {sameBatch && samePrice ? (
            <span className={styles.match} data-testid="price-match">
              <Rings />
              <span>match</span>
            </span>
          ) : null}
          {sameBatch && !samePrice ? (
            <span className={styles.mismatch} data-testid="price-mismatch">
              Same batch, different prices
            </span>
          ) : null}
        </div>
      </div>
      <p className={styles.caption}>
        {base && uni && !settledAny
          ? 'No batch has settled on either chain yet.'
          : sameBatch && samePrice
          ? `Both hooks last settled batch #${base.lastBatchId} at the same price. One batch clears both chains at one price.`
          : base && uni && !sameBatch
            ? `The hooks last settled different batches (Base #${base.lastBatchId}, Unichain #${uni.lastBatchId}): a chain with no orders in a batch keeps the price it was last paid at.`
            : 'Each hook records the price its last settlement paid. One batch clears both chains at one price.'}
      </p>
    </section>
  );
}
