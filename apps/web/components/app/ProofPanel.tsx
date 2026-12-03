import { FEE_PIPS, type RealGapResult, type ReplayResult } from '@gemel/sdk';
import { AddrLink } from './Links';
import styles from './ProofPanel.module.css';

/** The live side-by-side slice against two plain v4 pools (`results/control-slice.json`); read defensively. */
export interface ControlSlice {
  pairs?: unknown[];
  summary?: { gemelCostBpsMean?: number; controlCostBpsMean?: number; controlGapBpsMean?: number; discardedPairs?: number };
}

export interface ContractList {
  lasna: { label: string; address: string }[];
  base: { label: string; address: string }[];
  unichain: { label: string; address: string }[];
}

interface Props {
  replay: ReplayResult | null;
  realGap: RealGapResult | null;
  controlSlice: ControlSlice | null;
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

/** What the claims rest on: the replay against plain pools, the real cross-chain gap, and the contracts themselves. */
export function ProofPanel({ replay, realGap, controlSlice, contracts }: Props) {
  const s = controlSlice?.summary;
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
      <div className={styles.slice}>
        <h3 className={styles.subTitle}>Live, side by side on testnet</h3>
        {s && s.gemelCostBpsMean !== undefined && s.controlCostBpsMean !== undefined ? (
          <p className={styles.text}>
            {controlSlice?.pairs?.length ?? 0} pairs of opposite orders, sent to Gemel and to two plain v4 pools: Gemel{' '}
            <span className="num">{s.gemelCostBpsMean.toFixed(2)}</span> bps, plain pools{' '}
            <span className="num">{s.controlCostBpsMean.toFixed(2)}</span> bps
            {s.controlGapBpsMean !== undefined ? (
              <>
                , the plain pools <span className="num">{s.controlGapBpsMean.toFixed(2)}</span> bps apart after each pair
              </>
            ) : null}
            .
          </p>
        ) : (
          <p className={styles.notMeasured} data-testid="control-slice-not-measured">
            Not measured yet.
          </p>
        )}
      </div>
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
