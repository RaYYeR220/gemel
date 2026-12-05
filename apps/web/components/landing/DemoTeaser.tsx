import s from './Landing.module.css';

/** The judge demo, one click away: what the live exchange lets a visitor send. */
export function DemoTeaser() {
  return (
    <section className={`${s.section} ${s.demo}`} id="try" aria-labelledby="try-title" data-reveal>
      <div className={s.demoText}>
        <h2 id="try-title" className={s.h2}>
          Send a real order yourself
        </h2>
        <p className={s.intro}>
          The live exchange signs real testnet orders from a demo wallet, no wallet of yours needed: a swap on Base, a swap
          on Unichain, a burst across both, and one that empties Base&rsquo;s gETH so inventory has to move. Follow each
          one from the swap to the callback, with every transaction linked. The plain-pool comparison is recorded live, not
          sent on click, and it is linked in the exchange with its transactions.
        </p>
      </div>
      <a className={s.demoBtn} href="/app">
        Open the live exchange
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M1 7h11M8 3l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </a>
    </section>
  );
}
