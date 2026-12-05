import { LiveHeroObject } from './HeroObject';
import { Nav, REPO_URL } from './Nav';
import { ProofLine } from './ProofLine';
import s from './Hero.module.css';

const Arrow = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
    <path d="M1 7h11M8 3l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);

const i = (n: number) => ({ '--i': n }) as React.CSSProperties;

export function Hero({ baseSec, unichainSec }: { baseSec: string; unichainSec: string }) {
  return (
    <section className={s.hero} id="top" data-testid="hero">
      <LiveHeroObject />
      <Nav />
      <div className={s.wrap}>
        <div>
          <h1 className={`${s.h1} ${s.reveal}`} style={i(1)}>
            <span className={s.ln}>One pool on</span>
            <span className={s.ln}>two chains.</span>
            <span className={s.ln}>One price</span>
            <span className={s.ln}>every second.</span>
          </h1>
          <p className={`${s.lede} ${s.reveal}`} style={i(2)}>
            Swap on Base or Unichain. Every second, all orders from both chains clear together at one price, against
            one pool, and each is paid back on its own chain. No gap between chains, no race inside the second.
          </p>
          <div className={`${s.actions} ${s.reveal}`} style={i(3)}>
            <a className={`${s.btn} ${s.primary}`} href="/app">
              Open the live exchange
              <Arrow />
            </a>
            <a className={`${s.btn} ${s.ghost}`} href={`${REPO_URL}#proof`}>
              Read the proof
            </a>
          </div>
          <div className={s.reveal} style={i(4)}>
            <ProofLine baseSec={baseSec} unichainSec={unichainSec} />
          </div>
        </div>
        <div className={s.stageCol}>
          <div className={s.stage} data-stage aria-hidden="true" />
          <p className={`${s.hint} ${s.reveal}`} style={i(5)}>
            <span className={s.key}>
              <i className={s.dot} /> buy
            </span>{' '}
            ·{' '}
            <span className={s.key}>
              <i className={s.ring} /> sell
            </span>{' '}
            · real batches, replayed · drag to turn, hover a bead
          </p>
        </div>
      </div>
    </section>
  );
}
