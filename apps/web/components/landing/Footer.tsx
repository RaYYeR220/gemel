import { explorerAddress } from '@gemel/sdk';
import { shortHex } from '@/lib/format';
import { Mark, REPO_URL } from './Nav';
import s from './Landing.module.css';

/** Replaced with the video's address when it is published. */
const VIDEO_URL = 'https://youtu.be/8F6ViHEl-Cw';

export interface Contract {
  net: 'lasna' | 'base' | 'unichain';
  label: string;
  address: string;
}

const NET = { lasna: 'Reactive Lasna', base: 'Base Sepolia', unichain: 'Unichain Sepolia' } as const;

export function Footer({ contracts }: { contracts: Contract[] }) {
  const nets = (['lasna', 'base', 'unichain'] as const).filter((n) => contracts.some((c) => c.net === n));
  return (
    <footer className={s.footer} data-reveal>
      <div className={s.footTop}>
        <a className={s.footMark} href="#top" aria-label="Gemel, back to the top">
          <Mark size={22} /> Gemel
        </a>
        <nav className={s.footLinks} aria-label="Elsewhere">
          <a href="/app">Live exchange</a>
          <a href={REPO_URL}>Source on GitHub</a>
          <a href={`${REPO_URL}#proof`}>Proof</a>
          {VIDEO_URL.startsWith('http') ? <a href={VIDEO_URL}>Video</a> : null}
        </nav>
      </div>
      <div className={s.contracts}>
        {nets.map((n) => (
          <div key={n} className={s.contractCol}>
            <h3 className={s.netName}>{NET[n]}</h3>
            <ul>
              {contracts
                .filter((c) => c.net === n)
                .map((c) => (
                  <li key={c.address}>
                    <span>{c.label}</span>
                    <a href={explorerAddress(n, c.address)} target="_blank" rel="noreferrer" title={c.address} className="mono">
                      {shortHex(c.address)}
                    </a>
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </div>
      <p className={s.fine}>
        Testnet only: Reactive Lasna, Base Sepolia and Unichain Sepolia. gETH is a test token; the USDC is Circle&rsquo;s
        testnet USDC. Every figure here is read from the chains or from the committed results.
      </p>
    </footer>
  );
}
