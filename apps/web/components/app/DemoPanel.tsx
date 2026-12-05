'use client';

import { useCallback, useRef, useState } from 'react';
import type { ChainKey } from '@gemel/sdk';
import type {
  DemoAction,
  DemoButtonDTO,
  DemoOrderDTO,
  DemoResultDTO,
  DemoStatusDTO,
  DemoTxDTO,
  DrainRefusalDTO,
  Freshness,
  GuardReason,
  OrderTraceDTO,
} from '@/lib/dto';
import { useNow } from '@/lib/client/useNow';
import { shapes, usePoll } from '@/lib/client/usePoll';
import { formatBps, formatClock, formatUnits18, formatUnits6 } from '@/lib/format';
import { AddrLink, TxLink } from './Links';
import { OrderTimeline } from './OrderTimeline';
import styles from './DemoPanel.module.css';

const NAME = { base: 'Base Sepolia', unichain: 'Unichain Sepolia' } as const;
const SHORT = { base: 'Base', unichain: 'Unichain' } as const;
const TERMINAL = new Set(['filled', 'refunded', 'reclaimed', 'stuck']);

const BUTTONS: { action: DemoAction; label: string }[] = [
  { action: 'swap-base', label: 'Swap on Base' },
  { action: 'swap-unichain', label: 'Swap on Unichain' },
  { action: 'burst', label: 'Burst across both chains' },
  { action: 'drain-base', label: "Empty Base's gETH" },
  { action: 'control', label: 'Same swap on the plain pools' },
];

const REASON: Record<GuardReason | 'not-configured' | 'not-deployed', string> = {
  'rc-balance': 'the clearing contract is under its lREACT floor until it is topped up',
  'rc-debt': 'the clearing contract owes Reactive, so nothing it sends would be delivered',
  'proxy-debt': 'a hook owes its callback proxy, so its fills would wait',
  'signer-funds': 'the demo signer is short of funds on this chain',
  paused: 'the pool is paused',
  stale: 'live reads are delayed, so the checks cannot run yet',
  'not-configured': 'this server has no demo signer',
  'not-deployed': 'plain pools not deployed yet',
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What a button sends, in one line. */
function sends(action: DemoAction, b: DemoButtonDTO | undefined, capUsdc?: string): string {
  switch (action) {
    case 'swap-base':
    case 'swap-unichain': {
      const chain = NAME[action === 'swap-base' ? 'base' : 'unichain'];
      if (b?.side === 'buy') return `Buys gETH with 0.2 USDC on ${chain}.`;
      if (b?.side === 'sell') return `Sells 0.00012 gETH for USDC on ${chain}.`;
      return `One 0.2 USDC order on ${chain}.`;
    }
    case 'burst': {
      const buy = b?.buyChain ?? 'base';
      const sell: ChainKey = buy === 'base' ? 'unichain' : 'base';
      return `Five buys on ${SHORT[buy]} and five sells on ${SHORT[sell]}, timed into one batch so they net against each other.`;
    }
    case 'drain-base':
      if (b?.gated === 'move-in-flight') return 'A gETH move is already under way, and the clearing contract runs one at a time: a click shows it.';
      if (b?.gated === 'paused') return 'gETH moves are paused after a failed one: a click shows until which Lasna block.';
      if (b?.notNeeded) return "Base is already under a quarter of the pool's gETH: a click shows the move it starts.";
      if (b?.overCap && b.needUsdc) {
        const over =
          b.limitedBy === 'signer' ? 'more than the demo signer holds on Base' : `over the demo's ${capUsdc ? formatUnits6(capUsdc) : ''} USDC cap`;
        return `Needs a ${formatUnits6(b.needUsdc)} USDC buy, ${over}: a click shows Base's inventory and the last move instead.`;
      }
      if (b?.needUsdc) return `Buys gETH with ${formatUnits6(b.needUsdc)} USDC on Base, enough to take Base under a quarter of the pool's gETH and start a move.`;
      return "One Base buy sized to take Base under a quarter of the pool's gETH and start a move.";
    case 'control':
      return 'Not sent from here: the demo signer has no path to the plain pools.';
  }
}

type Message = { kind: 'refused' | 'limit' | 'error' | 'drain'; text: React.ReactNode };

/** A transaction the signer broadcast, linked; for those that came back without an order. */
function SentTxs({ txs, label }: { txs: DemoTxDTO[]; label: string }) {
  return (
    <p className={styles.small} data-testid="demo-txs" data-label={label}>
      {label}:{' '}
      {txs.map((t, i) => (
        <span key={t.txHash}>
          {i ? ', ' : ''}
          {SHORT[t.chain]} <TxLink chain={t.chain} hash={t.txHash} />
        </span>
      ))}
      .
    </p>
  );
}

interface Run {
  key: number;
  atMs: number;
  result: DemoResultDTO;
}

function limitText(reason: string, retryAfterSec: number, s?: DemoStatusDTO): string {
  const wait = retryAfterSec >= 3600 ? `${Math.round(retryAfterSec / 3600)} h` : retryAfterSec >= 60 ? `${Math.round(retryAfterSec / 60)} min` : `${retryAfterSec} s`;
  if (reason === 'ip-minute') return `That is ${s?.limits.perMinute ?? 6} clicks in a minute from this address. Try again in ${wait}.`;
  if (reason === 'ip-day') return `That is ${s?.limits.perDay ?? 30} clicks today from this address. The demo opens again at 00:00 UTC (in ${wait}).`;
  if (reason === 'ip-orders') {
    return `That is ${s?.limits.perDayOrders ?? 20} demo orders today from this address (a burst counts ten). The demo opens again at 00:00 UTC (in ${wait}).`;
  }
  return `Today's ${s?.limits.dailyCap ?? 60} demo orders are used up. The demo opens again at 00:00 UTC (in ${wait}).`;
}

function DrainNote({ body }: { body: DrainRefusalDTO }) {
  const c = body.custody;
  const m = body.lastMove;
  const g = body.gate;
  return (
    <>
      {g?.kind === 'move-in-flight' ? (
        <>
          A gETH move is already under way (<span className="num">#{g.moveId}</span>, {formatUnits18(g.amount)} gETH{' '}
          {SHORT[g.fromChain]} to {SHORT[g.toChain]}), and the clearing contract runs one at a time: a buy now would not start
          another. Nothing was sent.{' '}
        </>
      ) : g?.kind === 'paused' ? (
        <>
          gETH moves are paused after a failed one until Lasna block <span className="num">{g.untilLasnaBlock}</span> (now{' '}
          <span className="num">{g.lasnaBlock}</span>): a buy now would not start one. Nothing was sent.{' '}
        </>
      ) : body.error === 'drain-not-needed' ? (
        <>Base already holds less than a quarter of the pool&apos;s gETH, so the clearing contract moves inventory without any buy. </>
      ) : (
        <>
          Taking Base under a quarter of the pool&apos;s gETH needs a buy of{' '}
          {body.needUsdc ? <span className="num">{formatUnits6(body.needUsdc)} USDC</span> : 'more USDC than the curve holds'},{' '}
          {body.needUsdc && BigInt(body.needUsdc) <= BigInt(body.capUsdc) ? (
            <>
              more than the demo signer holds on Base (<span className="num">{formatUnits6(body.signerUsdc)} USDC</span>)
            </>
          ) : (
            <>
              over the demo&apos;s cap of <span className="num">{formatUnits6(body.capUsdc)} USDC</span>
            </>
          )}
          . Nothing was sent.{' '}
        </>
      )}
      Base holds <span className="num">{formatUnits18(c.base.gEth)} gETH</span>, Unichain{' '}
      <span className="num">{formatUnits18(c.unichain.gEth)} gETH</span>: Base&apos;s share is{' '}
      <span className="num">{formatBps(body.baseShareBps / 100, 1)}%</span>, and a move starts below{' '}
      <span className="num">{formatBps(body.watermarkBps / 100, 0)}%</span>.{' '}
      {m ? (
        <>
          Last inventory move: <span className="num">#{m.id}</span>, {formatUnits18(m.amount)} {m.asset}{' '}
          {SHORT[m.fromChain]} to {SHORT[m.toChain]} ({m.status})
          {m.outTx ? (
            <>
              , burn <TxLink chain={m.fromChain} hash={m.outTx} />
            </>
          ) : null}
          {m.inTx ? (
            <>
              , landing <TxLink chain={m.toChain} hash={m.inTx} />
            </>
          ) : null}
          .
        </>
      ) : (
        'No inventory move has been made yet.'
      )}
    </>
  );
}

/** One placed order, followed live from its chain through Reactive and back. */
function DemoOrder({ order, nowMs }: { order: DemoOrderDTO; nowMs: number }) {
  const [done, setDone] = useState(false);
  const poll = usePoll<{ trace: OrderTraceDTO } & Freshness>(`/api/order/${order.chain}/${order.orderId}`, done ? 60_000 : 1000, shapes.order);
  const trace = poll.data?.trace;
  const finished = !!trace && TERMINAL.has(trace.outcome) && !trace.incomplete;
  if (finished !== done) setDone(finished);
  if (trace) return <OrderTimeline trace={trace} nowMs={nowMs} />;
  // The read endpoint can trail the send endpoint by a block or two: a fresh order may not be served yet.
  const young = !nowMs || nowMs - order.originTsMs < 30_000;
  return (
    <article className={styles.placeholder} data-testid="demo-order-pending">
      <p className={styles.orderHead}>
        Order <span className="mono">#{order.orderId}</span> on {NAME[order.chain]}
      </p>
      <p className={styles.small}>
        Placed at <span className="num">{formatClock(order.originTsMs)}</span> in <TxLink chain={order.chain} hash={order.txHash} />.{' '}
        {poll.error && !young
          ? poll.error === 'not-found'
            ? 'The read endpoint still does not serve it; asking again every second.'
            : 'The data API did not answer; asking again every second.'
          : 'Reading its trace…'}
      </p>
    </article>
  );
}

function RunView({ run, nowMs }: { run: Run; nowMs: number }) {
  const { result } = run;
  const label = BUTTONS.find((b) => b.action === result.action)?.label ?? result.action;
  const byChain = (c: ChainKey) => result.orders.filter((o) => o.chain === c);
  const cols = (['base', 'unichain'] as const).filter((c) => byChain(c).length > 0);
  return (
    <section className={styles.run} data-testid="demo-run" data-action={result.action}>
      <header className={styles.runHead}>
        <h3 className={styles.runTitle}>{label}</h3>
        <p className={styles.small}>
          <span className="num">{formatClock(run.atMs)}</span>
          {result.orders.length > 1 ? `, ${result.orders.length} orders` : ''}
        </p>
      </header>
      {result.note ? <p className={styles.small}>{result.note}</p> : null}
      {result.pending?.length ? <SentTxs txs={result.pending} label="Sent, no receipt yet" /> : null}
      {result.failed?.length ? <SentTxs txs={result.failed} label="Confirmed without an order" /> : null}
      {result.budget ? (
        <p className={styles.small}>
          This server has sent <span className="num">{result.budget.ordersToday}</span> of its{' '}
          <span className="num">{result.budget.dailyCap}</span> demo orders today (UTC).
        </p>
      ) : null}
      {result.control ? (
        <p className={styles.small} data-testid="demo-control">
          Plain pools: the swap <TxLink chain="base" hash={result.control.swapTx} /> opened a gap of{' '}
          <span className="num">{formatBps(result.control.gapBpsBefore / 100)}%</span> between the chains; one arbitrage step (
          {result.control.arbTxs.map((t, i) => (
            <span key={t.txHash}>
              {i ? ', ' : ''}
              {SHORT[t.chain]} <TxLink chain={t.chain} hash={t.txHash} />
            </span>
          ))}
          ) left{' '}
          {result.control.gapBpsAfter === null ? (
            'a gap not read again in time'
          ) : (
            <span className="num">{formatBps(result.control.gapBpsAfter / 100)}%</span>
          )}{' '}
          and took{' '}
          <span className="num">{formatUnits6(result.control.lpLossQuote)} USDC</span> from the LPs.
        </p>
      ) : null}
      {cols.length ? (
        <div className={styles.cols} data-cols={cols.length}>
          {cols.map((c) => (
            <div key={c} className={styles.col}>
              {cols.length > 1 ? <p className={styles.colHead}>{NAME[c]}</p> : null}
              {byChain(c).map((o) => (
                <div key={`${o.chain}-${o.orderId}`} data-testid="demo-order" data-chain={o.chain} data-order-id={o.orderId}>
                  <DemoOrder order={o} nowMs={nowMs} />
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

const validStatus = (b: Record<string, unknown>) => isObject(b.buttons) && isObject(b.limits) && typeof b.configured === 'boolean';

/** The judge demo: five buttons that send real testnet orders from the server's signer, each followed live. */
export function DemoPanel() {
  const nowMs = useNow();
  const status = usePoll<DemoStatusDTO>('/api/demo', 5000, validStatus);
  const s = status.data;
  const [busy, setBusy] = useState<DemoAction | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const counter = useRef(0);

  const click = useCallback(
    async (action: DemoAction) => {
      setBusy(action);
      setMessage(null);
      try {
        const res = await fetch(`/api/demo/${action}`, { method: 'POST', cache: 'no-store' });
        let body: unknown;
        try {
          body = await res.json();
        } catch {
          body = undefined;
        }
        const b = isObject(body) ? body : {};
        if (res.ok && Array.isArray(b.orders)) {
          counter.current += 1;
          const run: Run = { key: counter.current, atMs: Date.now(), result: body as DemoResultDTO };
          setRuns((r) => [run, ...r].slice(0, 3));
        } else if (res.status === 429) {
          setMessage({ kind: 'limit', text: limitText(String(b.reason), Number(b.retryAfterSec ?? 60), s) });
        } else if (res.status === 409) {
          setMessage({ kind: 'drain', text: <DrainNote body={body as DrainRefusalDTO} /> });
        } else if (b.error === 'send-unknown' && typeof b.txHash === 'string' && (b.chain === 'base' || b.chain === 'unichain')) {
          setMessage({
            kind: 'error',
            text: (
              <>
                The {NAME[b.chain]} endpoint gave no clear answer to the broadcast of{' '}
                <TxLink chain={b.chain} hash={b.txHash} />: it may still land, so it counts as sent. Follow it on the explorer.
              </>
            ),
          });
        } else if (b.error === 'send-failed' && b.refused === true) {
          setMessage({ kind: 'error', text: 'The endpoint refused the transaction, so nothing was sent. Try again in a few seconds.' });
        } else if (b.error === 'send-failed' && typeof b.txHash === 'string' && (b.chain === 'base' || b.chain === 'unichain')) {
          setMessage({
            kind: 'error',
            text: (
              <>
                The transaction <TxLink chain={b.chain} hash={b.txHash} /> confirmed on {NAME[b.chain]} without placing an
                order. Try again in a few seconds.
              </>
            ),
          });
        } else if (b.error === 'busy') {
          setMessage({ kind: 'refused', text: `The signer is sending another click. Try again in ${Number(b.retryAfterSec ?? 5)} s.` });
        } else if (b.error === 'refused' && typeof b.reason === 'string') {
          setMessage({ kind: 'refused', text: `Not sent: ${REASON[b.reason as GuardReason] ?? b.reason}.` });
        } else if (b.error === 'not-configured' || b.error === 'not-deployed') {
          setMessage({ kind: 'refused', text: `Not sent: ${typeof b.note === 'string' ? b.note : REASON[b.error]}.` });
        } else {
          setMessage({
            kind: 'error',
            text: `The transaction did not go through${typeof b.note === 'string' ? ` (${b.note})` : ''}. Try again in a few seconds.`,
          });
        }
      } catch {
        setMessage({ kind: 'error', text: 'The demo API did not answer. Try again in a few seconds.' });
      } finally {
        setBusy(null);
      }
    },
    [s],
  );

  return (
    <section className={styles.section} aria-labelledby="demo-title" data-testid="demo-panel">
      <div className={styles.head}>
        <h2 id="demo-title" className={styles.title}>
          Send a real order
        </h2>
        <p className={styles.lede}>
          No wallet needed: the server signs with a demo key and sends real transactions on Base Sepolia and Unichain
          Sepolia. Each order is followed from its own chain to Reactive Lasna and back, every leg linked to its explorer.
        </p>
      </div>

      <div className={styles.buttons}>
        {BUTTONS.map(({ action, label }) => {
          const b = s?.buttons[action];
          const off = !b || !b.ok || busy !== null;
          return (
            <div key={action} className={styles.cell} data-action={action} data-ok={b?.ok ? '' : undefined}>
              <button
                type="button"
                className={styles.button}
                disabled={off}
                aria-describedby={`demo-${action}-what`}
                onClick={() => void click(action)}
              >
                {busy === action ? 'Sending…' : label}
              </button>
              <p id={`demo-${action}-what`} className={styles.what}>
                {sends(action, b, s?.limits.capUsdc)}
              </p>
              {action === 'control' ? (
                <p className={styles.off} data-reason="recorded" data-testid="demo-control-recorded">
                  Recorded live on testnet — <a href="#plain-pools">see the side-by-side</a>.
                </p>
              ) : b && !b.ok && b.reason ? (
                <p className={styles.off} data-reason={b.reason}>
                  Off: {b.note ?? REASON[b.reason]}.
                </p>
              ) : null}
            </div>
          );
        })}
      </div>

      <p className={styles.small}>
        {s?.checksUnavailable ? (
          <span data-testid="demo-unavailable">Checks unavailable: the chain reads have not come back yet, so every button is off. Asking again.</span>
        ) : !s ? (
          status.error ? (
            'The demo checks did not answer; asking again.'
          ) : (
            'Checking the demo signer…'
          )
        ) : (
          <>
            {status.stale ? (
              <span data-testid="demo-stale">
                Checks stale since <span className="num">{formatClock(status.staleSinceMs ?? s.asOfMs)}</span>: the buttons
                show the last good read, and every click is checked again before anything is sent.{' '}
              </span>
            ) : null}
            Up to {s.limits.perMinute} clicks a minute and {s.limits.perDayOrders} orders a day per visitor (a burst counts
            ten).
            {s.signer ? (
              <>
                {' '}
                Signer <AddrLink chain="base" address={s.signer} /> on both chains.
              </>
            ) : null}
          </>
        )}
      </p>

      {message ? (
        <p className={message.kind === 'error' ? styles.alert : styles.message} data-testid="demo-message" data-kind={message.kind} role="status">
          {message.text}
        </p>
      ) : null}

      {runs.map((run) => (
        <RunView key={run.key} run={run} nowMs={nowMs} />
      ))}
    </section>
  );
}
