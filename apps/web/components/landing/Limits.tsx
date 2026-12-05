import { REPO_URL } from './Nav';
import s from './Landing.module.css';

export interface Limit {
  title: string;
  body: string;
}

/** What Gemel is worse at, said plainly. */
export function Limits({ items }: { items: Limit[] }) {
  return (
    <section className={s.section} id="limits" aria-labelledby="limits-title" data-reveal>
      <div className={s.head}>
        <h2 id="limits-title" className={s.h2}>
          What it costs
        </h2>
        <p className={s.intro}>
          One price on two chains is paid for in seconds. The full list is in the{' '}
          <a className={s.link} href={`${REPO_URL}#limits`}>
            README
          </a>
          .
        </p>
      </div>
      <ul className={s.limits}>
        {items.map((l) => (
          <li key={l.title}>
            <h3 className={s.h3}>{l.title}</h3>
            <p>{l.body}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
