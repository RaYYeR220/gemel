import type { Scoreboard as Board } from '@gemel/sdk';
import styles from './Scoreboard.module.css';

const FLOW: { key: keyof Board; label: string; hint: string }[] = [
  { key: 'orders', label: 'Orders', hint: 'placed on both hooks' },
  { key: 'filled', label: 'Filled', hint: 'paid as fills' },
  { key: 'batches', label: 'Batches', hint: 'cleared on Lasna' },
];

const ENFORCEMENT: { key: keyof Board; label: string; hint: string }[] = [
  { key: 'refunded', label: 'Refunded', hint: 'input sent back in full' },
  { key: 'reclaimed', label: 'Reclaimed', hint: 'taken back by the trader' },
  { key: 'skipped', label: 'Skipped', hint: 'fills a hook refused' },
  { key: 'stuckOrders', label: 'Stuck orders', hint: 'given up, input reclaimable' },
  { key: 'stuckCallbacks', label: 'Stuck callbacks', hint: 'gave up after resends' },
  { key: 'clearFailed', label: 'Clear failures', hint: 'clearing steps that reverted' },
];

function Tile({ label, hint, value, watch }: { label: string; hint: string; value?: number; watch?: boolean }) {
  return (
    <div className={styles.tile} data-quiet={watch && value === 0 ? '' : undefined}>
      <dt className={styles.label}>{label}</dt>
      <dd className={styles.value}>{value === undefined ? '—' : value.toLocaleString('en-US')}</dd>
      <dd className={styles.hint}>{hint}</dd>
    </div>
  );
}

/** Event counts since deployment, the enforcement ones apart: these are the cases the contracts handle instead of failing. */
export function Scoreboard({ board }: { board?: Board }) {
  return (
    <section className={styles.section} aria-labelledby="score-title">
      <div className={styles.head}>
        <h2 id="score-title" className={styles.title}>
          Since deployment
        </h2>
        <p className={styles.lede}>Counted from the contracts&apos; own events on all three chains.</p>
      </div>
      <div className={styles.groups}>
        <dl className={styles.group} aria-label="Flow">
          {FLOW.map((t) => (
            <Tile key={t.key} label={t.label} hint={t.hint} value={board?.[t.key]} />
          ))}
        </dl>
        <dl className={`${styles.group} ${styles.enforcement}`} aria-label="Enforcement">
          {ENFORCEMENT.map((t) => (
            <Tile key={t.key} label={t.label} hint={t.hint} value={board?.[t.key]} watch />
          ))}
        </dl>
      </div>
    </section>
  );
}
