import { FEE_PIPS, POOL_MANAGER, type ChainKey, type ControlSliceResult, type RealGapResult, type ReplayResult } from '@gemel/sdk';
import { sliceFigures } from '@/lib/slice';
import { AddrLink, TxLink } from './Links';
import styles from './ProofPanel.module.css';

const PROOF_URL = 'https://github.com/RaYYeR220/gemel/blob/main/PROOF.md#plain-pools-side-by-side';

export interface ContractList {
  lasna: { label: string; address: string }[];
  base: { label: string; address: string }[];
  unichain: { label: string; address: string }[];
}

interface Props {
  replay: ReplayResult | null;
  realGap: RealGapResult | null;
  controlSlice: ControlSliceResult | null;
  contracts: ContractList;
}

const pct = (pips: number) => `${(pips / 10_000).toFixed(2)}%`;

/** How Gemel's LP figure compares with the control's, at the three decimals shown. */
function lpCompare(gemel: number, control: number): string {
  const g = gemel.toFixed(3);
  const c = control.toFixed(3);
  if (g === c) return 'the same as';
  return Number(g) < Number(c) ? 'slightly less than' : 'more than';
}

const WORD: Record<number, string> = { 1: 'one', 2: 'two', 3: 'three', 4: 'four', 5: 'five', 6: 'six' };

const utc = (sec: number, withDate: boolean) =>
  new Date(sec * 1000).toLocaleString('en-GB', {
    timeZone: 'UTC',
    ...(withDate ? { day: 'numeric', month: 'short', year: 'numeric' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

function Finding({ figure, unit, children }: { figure: string; unit: string; children: React.ReactNode }) {
  return (
    <div className={styles.finding}>
      <p className={styles.figure}>
        <span className="num">{figure}</span> <span className={styles.unit}>{unit}</span>
      </p>
      <p className={styles.text}>{children}</p>
    </div>
  );
}

function ReplayFindings({ replay, realGap }: { replay: ReplayResult; realGap: RealGapResult | null }) {
  const gemel = replay.costVsOwnMidBps.gemel.mean;
  const control = replay.costVsOwnMidBps.control.mean;
  const baseShare = Math.round(replay.control.baseShare * 100);
  // The same depth and split at the real pools' fee tier: the lowest tier in the replay.
  const lowFeePips = Math.min(...replay.scenarios.map((s) => s.feePips));
  const lowFee = replay.scenarios.find(
    (s) => s.depth === replay.depth.label && s.feePips === lowFeePips && s.control.split === replay.control.split,
  );
  const feeGap = lowFee ? gemel - lowFee.costVsOwnMidBps.control.mean : undefined;
  const hours = Math.round((replay.window.toSec - replay.window.fromSec) / 3600);
  return (
    <>
      <p className={styles.context}>
        Replayed on the contracts: {hours} hours of real Base and Unichain WETH/USDC trades (
        {replay.n.replayed.toLocaleString('en-US')} orders, {utc(replay.window.fromSec, true)} to{' '}
        {utc(replay.window.toSec, false)} UTC), through Gemel and through two plain pools holding the same depth.
      </p>
      <div className={styles.findings}>
        <Finding figure={(control - gemel).toFixed(2)} unit="bps cheaper">
          Same {pct(FEE_PIPS)} fee: against each venue&apos;s own price, Gemel cost traders{' '}
          <span className="num">{gemel.toFixed(2)}</span> bps and two plain pools split {baseShare}/{100 - baseShare} like the
          real ones <span className="num">{control.toFixed(2)}</span> bps. The difference comes from netting opposite flow
          inside a batch: <span className="num">{(replay.cow.matchedVolumeShare * 100).toFixed(1)}%</span> of Gemel&apos;s
          volume was matched.
        </Finding>
        {feeGap !== undefined && lowFee ? (
          <Finding figure={`~${Math.round(feeGap)}`} unit="bps dearer on fees">
            Today&apos;s real Base and Unichain pools charge {pct(lowFee.feePips)}. On fees alone a trader there pays
            about <span className="num">{Math.round(feeGap)}</span> bps less than on Gemel at {pct(FEE_PIPS)}.
            Nothing here says Gemel is cheaper than today&apos;s real pools.
          </Finding>
        ) : null}
        <Finding
          figure={`${replay.lp.gemelPnlVsHoldBps.toFixed(3)} vs ${replay.lp.controlPnlVsHoldBps.toFixed(3)}`}
          unit="bps"
        >
          Gemel LPs earned {lpCompare(replay.lp.gemelPnlVsHoldBps, replay.lp.controlPnlVsHoldBps)} the control&apos;s:{' '}
          <span className="num">{replay.lp.gemelPnlVsHoldBps.toFixed(3)}</span> vs{' '}
          <span className="num">{replay.lp.controlPnlVsHoldBps.toFixed(3)}</span> bps vs hold over the {WORD[hours] ?? hours} hours.
        </Finding>
        {realGap ? (
          <Finding figure={realGap.twGapBps.toFixed(2)} unit="bps apart">
            Gemel quotes one price on both chains by construction. Over the same window the real Base and Unichain pools
            were <span className="num">{realGap.twGapBps.toFixed(2)}</span> bps apart on average, time-weighted. That is
            context, not a measured win.
          </Finding>
        ) : null}
      </div>
    </>
  );
}

const NET = [
  { key: 'lasna', name: 'Reactive Lasna' },
  { key: 'base', name: 'Base Sepolia' },
  { key: 'unichain', name: 'Unichain Sepolia' },
] as const;

const NAME: Record<ChainKey, string> = { base: 'Base', unichain: 'Unichain' };

/** The recorded side-by-side on two plain v4 pools, with its best-case caveat and one pair's transactions. */
function ControlSliceSection({ slice }: { slice: ControlSliceResult | null }) {
  const body = (() => {
    if (!slice || !slice.pairs.length) return null;
    try {
      return { f: sliceFigures(slice), pools: slice.inputs.controlPools as Record<ChainKey, { poolId: string }>, p: slice.pairs[0] };
    } catch {
      return null;
    }
  })();
  return (
    <div className={styles.slice} id="plain-pools" data-testid="control-slice">
      <h3 className={styles.subTitle}>Same trades on two plain pools, recorded live</h3>
      {!body ? (
        <p className={styles.notMeasured} data-testid="control-slice-not-measured">
          Not measured yet.
        </p>
      ) : (
        <>
          <p className={styles.text}>
            In a live side-by-side on Base and Unichain Sepolia, <span className="num">{body.f.kept}</span> pairs of equal-size opposite
            cross-chain orders (one trader, <span className="num">{body.f.sizeUsdc}</span> USDC each way){' '}
            {body.f.gemelNetted ? (
              'netted inside Gemel at the mid with no price impact and no fee'
            ) : (
              <>
                cleared in Gemel at a mean cost of <span className="num">{body.f.gemelCostBps.toFixed(1)}</span> bps
              </>
            )}
            , while the same trades on two plain Uniswap v4 pools holding the same total depth (about{' '}
            <span className="num">{body.f.depthUsdc}</span> USDC each, so each trade moved its pool about{' '}
            <span className="num">{body.f.sharePct}%</span>) cost about <span className="num">{body.f.controlCostBps}</span> bps and opened
            a gap of about <span className="num">{body.f.controlGapBps.toLocaleString('en-US')}</span> bps until an arbitrageur closed it.
          </p>
          <p className={styles.text} data-testid="control-slice-caveat">
            This is Gemel&apos;s best case, since it needs opposite flow arriving together (<span className="num">{body.f.discarded}</span>{' '}
            of <span className="num">{body.f.run}</span> attempted pairs did not clear together and are excluded); on replayed real flow
            only about <span className="num">{body.f.nettedVolumePct}%</span> of volume nets, and Gemel&apos;s edge over equally split pools
            at the same fee is{' '}
            {body.f.sameFeeEdgeBps < 1 ? (
              'under 1 bps'
            ) : (
              <>
                about <span className="num">{body.f.sameFeeEdgeBps.toFixed(1)}</span> bps
              </>
            )}
            .
          </p>
          <ul className={styles.caveats}>
            {body.f.keptMet ? null : (
              <li>
                The run aimed for {body.f.targetKept} kept pairs and kept {body.f.kept}:{' '}
                {body.f.budgetStop ? 'it stopped when its lREACT budget ran out' : body.f.stoppedBecause}. The pairs show the effect; they
                are not a distribution.
              </li>
            )}
            <li>
              Plain-pool LPs lost about <span className="num">{body.f.lpLossUsdc}</span> USDC per pair to the arbitrage step (
              <span className="num">{body.f.lpLossBps.toFixed(1)}</span> bps of the two pools&apos; combined quote-side reserves). That
              counts the arbitrage step only, before the fees the pools earned on the trader&apos;s swaps, and Gemel&apos;s own equivalent is
              zero only because these pairs netted. It is not a comparison of LP returns.
            </li>
            <li>
              The pools were never reset between pairs, and {body.f.pilots} pilot pairs ran on them before the recorded run and are left
              out.
              {body.f.droppedButCleared.length
                ? ` Pair ${body.f.droppedButCleared.join(', ')} was dropped at run time before both orders had been seen filled; it stays out as recorded.`
                : ''}
            </li>
          </ul>
          <dl className={styles.addrs}>
            {(['base', 'unichain'] as const).map((c) => (
              <div key={c} className={styles.addr}>
                <dt>Plain pool on {NAME[c]}</dt>
                <dd>
                  <span className="mono" data-pool-id={body.pools[c].poolId} title={body.pools[c].poolId}>
                    {body.pools[c].poolId.slice(0, 12)}вЂ¦
                  </span>{' '}
                  in the PoolManager <AddrLink chain={c} address={POOL_MANAGER[c]} />
                </dd>
              </div>
            ))}
          </dl>
          <p className={styles.text} data-testid="control-slice-txs">
            Pair {body.p.index}, Gemel: Base order <TxLink chain="base" hash={body.p.gemel.base.originTx} />
            {body.p.gemel.base.settleTx ? (
              <>
                {' '}
                settled <TxLink chain="base" hash={body.p.gemel.base.settleTx} />
              </>
            ) : null}
            , Unichain order <TxLink chain="unichain" hash={body.p.gemel.uni.originTx} />
            {body.p.gemel.uni.settleTx ? (
              <>
                {' '}
                settled <TxLink chain="unichain" hash={body.p.gemel.uni.settleTx} />
              </>
            ) : null}
            . The same trades on the plain pools:{' '}
            <TxLink chain="base" hash={body.p.control.baseTx} />, <TxLink chain="unichain" hash={body.p.control.uniTx} />. Recorded once;
            the demo does not send it again.{' '}
            <a href={PROOF_URL} target="_blank" rel="noreferrer">
              Every pair, with its transactions
            </a>
            .
          </p>
        </>
      )}
    </div>
  );
}

/** What the claims rest on: the replay against plain pools, the real cross-chain gap, and the contracts themselves. */
export function ProofPanel({ replay, realGap, controlSlice, contracts }: Props) {
  return (
    <section className={styles.section} aria-labelledby="proof-title">
      <div className={styles.head}>
        <h2 id="proof-title" className={styles.title}>
          Against two plain pools
        </h2>
      </div>
      {replay ? (
        <ReplayFindings replay={replay} realGap={realGap} />
      ) : (
        <p className={styles.notMeasured}>Replay against two plain pools: not measured yet.</p>
      )}
      <ControlSliceSection slice={controlSlice} />
      <div className={styles.contracts}>
        <h3 className={styles.subTitle}>Contracts</h3>
        <div className={styles.nets}>
          {NET.map(({ key, name }) => (
            <div key={key} className={styles.net}>
              <p className={styles.netName}>{name}</p>
              <dl className={styles.addrs}>
                {contracts[key].map((c) => (
                  <div key={c.label} className={styles.addr}>
                    <dt>{c.label}</dt>
                    <dd>
                      <AddrLink chain={key} address={c.address} />
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
        <p className={styles.verify}>
          Check them yourself from a clone of the repository: <code className={styles.cmd}>pnpm verify:onchain</code>
        </p>
      </div>
    </section>
  );
}
