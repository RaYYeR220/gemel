// Sends a latency schedule to the live pools and records every order to its end.
import {
  SwapReverted,
  minOutFromQuote,
  type ChainKey,
  type Hex,
  type OrderTrace,
  type PlacedOrder,
  type Quote,
  type SwapIntent,
  type SwapParams,
  type WatchOptions,
} from '@gemel/sdk';
import { appendRow, readRows, type OrderRow } from './rows.ts';
import { groupsOf, type Phase, type ScheduledOrder } from './scenario.ts';

/** The clearing contract is below the floor or owes the system contract: every fill would stop, so the run does. */
export class RcFloorReached extends Error {
  constructor(public readonly balance: bigint, public readonly debt: bigint, public readonly floor: bigint) {
    super(`clearing contract holds ${balance} wei lREACT (floor ${floor}) with debt ${debt}: run stopped`);
    this.name = 'RcFloorReached';
  }
}

/** What the runner needs from a Gemel client with a signer, plus the sender's next nonce on a chain. */
export interface LatencyClient {
  status(): Promise<{ rc: { balance: bigint; debt: bigint } }>;
  quote(intent: SwapIntent): Promise<Quote>;
  signSwap(p: SwapParams, nonce: number): Promise<Hex>;
  sendSigned(chain: ChainKey, raw: Hex, sentAtMs?: number): Promise<PlacedOrder>;
  watchFill(chain: ChainKey, orderId: bigint, opts?: WatchOptions): Promise<OrderTrace>;
  /** The next nonce, counting transactions the send endpoint holds as pending. */
  pendingNonce(chain: ChainKey): Promise<number>;
}

/**
 * Tolerance under each order's own quote. A quote prices the order alone at the reserves of the moment; an order
 * that clears after another one (a neighbour still in flight, or an unbalanced share of a burst) moves about 2% per
 * 0.2 USDC on this pool, so pairs and solo orders allow one neighbour and bursts several.
 */
export const SLIPPAGE_BPS: Record<Phase, number> = { A: 400, B: 400, C: 1000, D: 400 };

export interface RunOptions {
  pilot: boolean;
  /** Append-only record; orders whose key it already holds are not sent again. */
  jsonl: string;
  /** Stop before sending when the clearing contract holds less than this, or owes anything. */
  rcFloorWei: bigint;
  /** Read the clearing contract before each phase and after this many orders (default 20). */
  checkEvery?: number;
  slippageBps?: Partial<Record<Phase, number>>;
  watch?: WatchOptions;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export interface RunReport {
  pilot: boolean;
  planned: number;
  /** Already in the JSONL, not sent again. */
  skipped: number;
  /** Handed to the RPC. */
  sent: number;
  rows: OrderRow[];
}

const errText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message.split('\n')[0]}` : String(e)).slice(0, 300);

/** Time to sign a group before its first send: quotes in parallel, then one signature after another per chain. */
const signLeadMs = (perChain: number) => 1_500 + 600 * perChain;

/**
 * Runs `plan`: per group (a solo order, a pair or a burst), quote and sign ahead with explicit nonces from the
 * pending count, push each at its `atMs`, and follow each to its end without holding up the schedule. A group that
 * is late moves by whole seconds, and every later group with it, so pair timing (Unichain at :050, Base 700 ms
 * later) and the gaps between groups survive. Every order that
 * ends is appended to the JSONL. Throws `RcFloorReached` (after the orders in flight have ended) when a check finds
 * the clearing contract under the floor or in debt.
 */
export async function runScenario(gemel: LatencyClient, plan: ScheduledOrder[], opts: RunOptions): Promise<RunReport> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = opts.log ?? (() => {});
  const checkEvery = opts.checkEvery ?? 20;
  const slippage = { ...SLIPPAGE_BPS, ...opts.slippageBps };
  const watch: WatchOptions = { timeoutMs: 120_000, pollMs: 500, ...opts.watch };

  const done = new Set(readRows(opts.jsonl).map((r) => r.key));
  const todo = plan.filter((o) => !done.has(o.key));
  const report: RunReport = { pilot: opts.pilot, planned: plan.length, skipped: plan.length - todo.length, sent: 0, rows: [] };
  if (report.skipped > 0) log(`resuming: ${report.skipped} orders already recorded`);

  const record = (row: OrderRow) => {
    appendRow(opts.jsonl, row);
    report.rows.push(row);
  };
  const inFlight = new Set<Promise<void>>();
  const nonces: Partial<Record<ChainKey, number>> = {};
  const stale: Partial<Record<ChainKey, boolean>> = {};

  const check = async () => {
    const s = await gemel.status();
    if (s.rc.debt > 0n || s.rc.balance < opts.rcFloorWei) {
      await Promise.all(inFlight);
      throw new RcFloorReached(s.rc.balance, s.rc.debt, opts.rcFloorWei);
    }
    log(`clearing contract: ${s.rc.balance} wei lREACT, debt 0`);
  };

  const follow = async (o: ScheduledOrder, raw: Hex, base: OrderRow) => {
    const sentAtMs = now();
    report.sent++;
    let placed: PlacedOrder;
    try {
      placed = await gemel.sendSigned(o.chain, raw, sentAtMs);
    } catch (e) {
      // A refused send leaves its nonce unused: the next group on this chain re-reads the pending count.
      if (!(e instanceof SwapReverted)) stale[o.chain] = true;
      record({ ...base, sentAtMs, outcome: e instanceof SwapReverted ? 'reverted' : 'send-failed', error: errText(e) });
      return;
    }
    const row: OrderRow = { ...base, sentAtMs, orderId: placed.orderId, originTx: placed.txHash, outcome: 'pending' };
    try {
      const trace = await gemel.watchFill(o.chain, placed.orderId, watch);
      record({ ...row, outcome: trace.outcome, trace });
      log(`${o.key} ${o.chain} #${placed.orderId} ${trace.outcome}${trace.latencyMs !== undefined ? ` ${trace.latencyMs} ms` : ''}${trace.incomplete ? ' (incomplete)' : ''}`);
    } catch (e) {
      record({ ...row, error: errText(e) });
    }
  };

  let lastPhase: Phase | undefined;
  let sinceCheck = 0;
  // Whole seconds every group is pushed back once one runs late, so the spacing of the rest of the schedule holds.
  let delayMs = 0;
  for (let group of groupsOf(todo)) {
    if (group[0].phase !== lastPhase || sinceCheck >= checkEvery) {
      await check();
      lastPhase = group[0].phase;
      sinceCheck = 0;
    }

    const perChain = Math.max(...(['base', 'unichain'] as const).map((c) => group.filter((o) => o.chain === c).length));
    const lead = signLeadMs(perChain);
    const first = group[0].atMs + delayMs;
    if (first - now() < lead) delayMs += Math.ceil((now() + lead - first) / 1000) * 1000;
    if (delayMs > 0) group = group.map((o) => ({ ...o, atMs: o.atMs + delayMs }));
    const wait = group[0].atMs - lead - now();
    if (wait > 0) await sleep(wait);

    // Quotes in parallel; signatures one after another per chain, so a failed one never leaves a nonce gap.
    const minOuts = await Promise.all(
      group.map(async (o) => {
        try {
          return minOutFromQuote(await gemel.quote({ side: o.side, amountIn: o.amountIn }), slippage[o.phase]);
        } catch (e) {
          return e as Error;
        }
      }),
    );
    const signed = new Map<ScheduledOrder, { raw: Hex; row: OrderRow }>();
    await Promise.all(
      (['base', 'unichain'] as const).map(async (chain) => {
        const mine = group.filter((o) => o.chain === chain);
        if (mine.length === 0) return;
        if (nonces[chain] === undefined || stale[chain]) {
          nonces[chain] = await gemel.pendingNonce(chain);
          stale[chain] = false;
        }
        for (const o of mine) {
          const base: OrderRow = {
            key: o.key,
            phase: o.phase,
            chain,
            side: o.side,
            amountIn: o.amountIn,
            outcome: 'pending',
            ...(o.group ? { group: o.group } : {}),
          };
          const minOut = minOuts[group.indexOf(o)];
          if (minOut instanceof Error) {
            record({ ...base, outcome: 'sign-failed', error: errText(minOut) });
            continue;
          }
          const nonce: number = nonces[chain]!;
          try {
            const raw = await gemel.signSwap({ chain, side: o.side, amountIn: o.amountIn, minOut, deadline: 0 }, nonce);
            nonces[chain] = nonce + 1;
            signed.set(o, { raw, row: { ...base, minOut, nonce } });
          } catch (e) {
            record({ ...base, minOut, outcome: 'sign-failed', error: errText(e) });
          }
        }
      }),
    );

    for (const o of group) {
      const s = signed.get(o);
      if (!s) continue;
      const wait = o.atMs - now();
      if (wait > 0) await sleep(wait);
      const p = follow(o, s.raw, s.row).finally(() => inFlight.delete(p));
      inFlight.add(p);
    }
    sinceCheck += group.length;
  }
  await Promise.all(inFlight);
  return report;
}
