import s from './Hero.module.css';

export const REPO_URL = 'https://github.com/RaYYeR220/gemel';

/** The gemel ring as a mark: two hoops on one hinge. */
export function Mark({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={(size * 20) / 24} viewBox="0 0 24 20" aria-hidden="true">
      <ellipse cx="12" cy="10" rx="5" ry="8.2" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <ellipse cx="12" cy="10" rx="9.5" ry="8.2" fill="none" stroke="currentColor" strokeWidth="1.6" opacity=".45" />
    </svg>
  );
}

export function Nav() {
  return (
    <header className={`${s.nav} ${s.reveal}`} style={{ '--i': 0 } as React.CSSProperties}>
      <a className={s.mark} href="#top" aria-label="Gemel, back to the top">
        <Mark />
        <span>Gemel</span>
      </a>
      <nav className={s.links} aria-label="Primary">
        <a href="#how" className={s.hideSm}>
          How it clears
        </a>
        <a href={REPO_URL}>GitHub</a>
        <a href="/app" className={s.app}>
          App
        </a>
      </nav>
    </header>
  );
}
