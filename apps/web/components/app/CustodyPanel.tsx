import type { ChainKey } from '@gemel/sdk';
import type { MoveTraceDTO, StateDTO } from '@/lib/dto';
import { formatMs, formatUnits, formatUnits18, formatUnits6 } from '@/lib/format';
import { TxLink } from './Links';
import styles from './CustodyPanel.module.css';

const NAME = { base: 'Base Sepolia', unichain: 'Unichain Sepolia' } as const;
const SHORT = { base: 'Base', unichain: 'Unichain' } as const;

type Chain = StateDTO['chains']['base'];
type Pair = { base: string; quote: string };

const ASSETS = [
  { key: 'base', label: 'gETH', fmt: formatUnits18 },
  { key: 'quote', label: 'USDC', fmt: formatUnits6 },
] as const;

/** custody − owed against the clearing contract's free figure, per asset. */
function check(c: Chain, asset: 'base' | 'quote'): bigint {
  return BigInt(c.custody[asset]) - BigInt(c.owed[asset]) - BigInt(c.mirror.free[asset]);
}

function Row({ label, hint, pair, alertIfNonzero }: { label: string; hint?: string; pair: Pair; alertIfNonzero?: boolean }) {
  return (
    <tr>
      <th scope="row">
        {label}
        {hint ? <span className={styles.hint}>{hint}</span> : null}
      </th>
      {ASSETS.map((a) => {
        const v = pair[a.key];
        const alert = alertIfNonzero && BigInt(v) !== 0n;
        return (
          <td key={a.key} className={`num ${alert ? styles.alert : ''}`}>
            {a.fmt(v)}
          </td>
        );
      })}
    </tr>
  );
}

function ChainBooks({ chain, c }: { chain: ChainKey; c?: Chain }) {
  return (
    <div className={styles.chain} data-side={chain}>
      <h3 className={styles.chainName}>{NAME[chain]}</h3>
      {!c ? (
        <p className={styles.muted}>Reading the hook…</p>
      ) : (
        <>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">
                  <span className="visually-hidden">Figure</span>
                </th>
                <th scope="col">gETH</th>
                <th scope="col">USDC</th>
              </tr>
            </thead>
            <tbody>
              <Row label="Hook custody" hint="pool inventory plus pending inputs" pair={c.custody} />
              <Row label="Owed to pending orders" hint="held for their refunds" pair={c.owed} />
              <Row label="Free, on the clearing contract's books" pair={c.mirror.free} />
              <Row label="Deficit" hint="left by an undone fill" pair={c.mirror.deficit} alertIfNonzero />
              <tr className={styles.checkRow}>
                <th scope="row">Custody − owed − free</th>
                {ASSETS.map((a) => {
                  const d = check(c, a.key);
                  return (
                    <td key={a.key} className={`num ${d === 0n ? '' : styles.alert}`} data-check={d === 0n ? 'agree' : 'differs'}>
                      {d === 0n ? 'agrees' : formatUnits(d, a.key === 'base' ? 18 : 6)}
                    </td>
                  );
                })}
              </tr>
            </tbody>
          </table>
          <p className={styles.callback}>
            Callback debt{' '}
            <span className={`num ${BigInt(c.proxyDebt) > 0n ? styles.alert : ''}`}>{formatUnits18(c.proxyDebt)} ETH</span>
            , hook balance <span className="num">{formatUnits18(c.hookEth)} ETH</span>
          </p>
        </>
      )}
    </div>
  );
}

const MOVE_STATUS: Record<MoveTraceDTO['status'], string> = {
  requested: 'requested on Lasna',
  out: 'sent, landing',
  in: 'landed',
  failed: 'refused',
};

function Moves({ moves }: { moves?: MoveTraceDTO[] }) {
  if (!moves) return <p className={styles.muted}>Reading inventory moves…</p>;
  if (moves.length === 0) {
    return (
      <p className={styles.muted}>
        No inventory moves yet. When one chain&apos;s custody runs short, the clearing contract moves gETH across by
        teleport and USDC by Circle CCTP.
      </p>
    );
  }
  return (
    <div className={styles.scroll}>
      <table className={`${styles.table} ${styles.moves}`}>
        <thead>
          <tr>
            <th scope="col">Move</th>
            <th scope="col">Amount</th>
            <th scope="col">Status</th>
            <th scope="col">Burn to landing</th>
            <th scope="col">Out</th>
            <th scope="col">In</th>
          </tr>
        </thead>
        <tbody>
          {moves.map((m) => (
            <tr key={`${m.asset}-${m.id}`} data-status={m.status}>
              <th scope="row">
                {m.asset} <span className="mono">#{m.id}</span>, {SHORT[m.fromChain]} to {SHORT[m.toChain]}
              </th>
              <td className="num">
                {m.asset === 'gETH' ? formatUnits18(m.amount) : formatUnits6(m.amount)} {m.asset}
              </td>
              <td className={m.status === 'failed' ? styles.alert : m.status === 'in' ? '' : styles.inFlight}>
                {MOVE_STATUS[m.status]}
              </td>
              <td className="num">{m.latencyMs !== undefined ? formatMs(m.latencyMs) : '—'}</td>
              <td>{m.outTx ? <TxLink chain={m.fromChain} hash={m.outTx} /> : '—'}</td>
              <td>{m.inTx ? <TxLink chain={m.toChain} hash={m.inTx} /> : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Where the pool's tokens sit on each chain, what is owed out of them, and whether the books agree. */
export function CustodyPanel({ state, moves, stuckCallbacks }: { state?: StateDTO; moves?: MoveTraceDTO[]; stuckCallbacks?: number }) {
  const rc = state?.rc;
  return (
    <section className={styles.section} aria-labelledby="custody-title">
      <div className={styles.head}>
        <h2 id="custody-title" className={styles.title}>
          Custody
        </h2>
        <p className={styles.lede}>
          Each hook holds its chain&apos;s share of the pool plus the inputs of orders still waiting. The clearing contract
          keeps its own books; custody less what is owed should equal its free figure.
        </p>
      </div>
      <div className={styles.chains}>
        <ChainBooks chain="base" c={state?.chains.base} />
        <ChainBooks chain="unichain" c={state?.chains.unichain} />
      </div>
      <dl className={styles.rc}>
        <div>
          <dt>Callbacks waiting to send</dt>
          <dd className="num">{rc ? rc.outboxLive : '—'}</dd>
        </div>
        <div>
          <dt>Stuck callbacks</dt>
          <dd className={`num ${stuckCallbacks ? styles.alert : ''}`}>{stuckCallbacks ?? '—'}</dd>
        </div>
        <div>
          <dt>Orders open, resting</dt>
          <dd className="num">{rc ? `${rc.openCount}, ${rc.restingCount}` : '—'}</dd>
        </div>
        <div>
          <dt>Clearing tick</dt>
          <dd>{rc ? (rc.cronActive ? 'ticking every Lasna block' : 'idle, nothing to clear') : '—'}</dd>
        </div>
        <div>
          <dt>Clearing contract balance</dt>
          <dd className="num">{rc ? `${formatUnits18(rc.balance)} lREACT` : '—'}</dd>
        </div>
        <div>
          <dt>Owed to Reactive</dt>
          <dd className={`num ${rc && BigInt(rc.debt) > 0n ? styles.alert : ''}`}>{rc ? `${formatUnits18(rc.debt)} lREACT` : '—'}</dd>
        </div>
      </dl>
      <div className={styles.movesBlock}>
        <h3 className={styles.subTitle}>Inventory moves between chains</h3>
        <Moves moves={moves} />
      </div>
    </section>
  );
}
