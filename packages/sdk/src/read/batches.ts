import { decodeAbiParameters, decodeFunctionData, hexToNumber, type Hex, type Log, type TransactionReceipt } from 'viem';
import { gemelClearingAbi, gemelHookAbi } from '../abi/index.ts';
import { REACTIVE_SYSTEM } from '../constants.ts';
import type { ChainKey } from '../results.ts';
import {
  KIND,
  chainOfIndex,
  decode,
  eventsIn,
  hookEvent,
  latestBlock,
  rangeOf,
  rcEvent,
  sameAddress,
  topicNum,
  type ReadContext,
} from './context.ts';
import { batchInReceipt, receiptOf, traceOrder } from './join.ts';
import { scanBackward, scanForward } from './logs.ts';
import { blockNear, blocksIn, fetchRawBlock } from './time.ts';
import type { BatchView, OrderTrace } from './types.ts';

/** One item of a `settle` callback: the order and what it is paid, or that its input is refunded. */
export interface SettleItem {
  orderId: bigint;
  amountOut: bigint;
  refund: boolean;
}

const CALLBACK_REQUEST = [{ type: 'uint256' }, { type: 'bytes' }] as const;
const CALLBACK_CONFIG = [
  {
    type: 'tuple',
    components: [
      { name: 'chainId', type: 'uint256' },
      { name: 'recipient', type: 'address' },
      { name: 'gasLimit', type: 'uint64' },
      { name: 'payload', type: 'bytes' },
    ],
  },
] as const;

/** The callback requests a clearing transaction made, as its receipt records them. */
export interface CallbackRequests {
  /** Each `settle` request's items, by settle id. */
  settles: Map<bigint, SettleItem[]>;
  /** Requests of other callbacks (LP payouts, inventory moves). */
  other: number;
  /** System-contract logs that did not decode as a callback request at all: a layout this reader does not know. */
  undecoded: number;
}

/**
 * The callback requests in a clearing transaction, read from the Reactive system contract's callback-request logs
 * in its receipt (each carries the callback's full payload); `settle` items by settle id. Nothing is dropped
 * silently: what does not decode is counted in `undecoded`.
 */
export function callbackRequestsIn(receipt: Pick<TransactionReceipt, 'logs'>): CallbackRequests {
  const out: CallbackRequests = { settles: new Map(), other: 0, undecoded: 0 };
  for (const l of receipt.logs) {
    if (!sameAddress(l.address, REACTIVE_SYSTEM)) continue;
    let payload: Hex;
    try {
      const [, config] = decodeAbiParameters(CALLBACK_REQUEST, l.data);
      [{ payload }] = decodeAbiParameters(CALLBACK_CONFIG, config);
    } catch {
      out.undecoded++;
      continue;
    }
    let call;
    try {
      call = decodeFunctionData({ abi: gemelHookAbi, data: payload });
    } catch {
      out.undecoded++;
      continue;
    }
    if (call.functionName !== 'settle') {
      out.other++;
      continue;
    }
    const [, settleId, , , fills] = call.args as readonly [Hex, bigint, bigint, bigint, readonly SettleItem[]];
    out.settles.set(settleId, fills.map((f) => ({ orderId: f.orderId, amountOut: f.amountOut, refund: f.refund })));
  }
  return out;
}

/**
 * Where settlement `settleId` was applied on `chain`, when no order it paid says so: searched from a minute before
 * the clearing to ten minutes after, the clearing's time taken from its Lasna block header (which trails the origin
 * chains by a second or two, well inside that window).
 */
async function findApplied(ctx: ReadContext, chain: ChainKey, settleId: bigint, lasnaBlock: bigint): Promise<Hex | undefined> {
  const client = ctx.clients[chain];
  const [cleared, head] = await Promise.all([fetchRawBlock(ctx.clients.lasna, lasnaBlock, { sleep: ctx.sleep }), fetchRawBlock(client, 'latest', { sleep: ctx.sleep })]);
  const headNumber = BigInt(head.number);
  const at = blockNear(chain, { number: headNumber, tsSec: hexToNumber(head.timestamp) }, hexToNumber(cleared.timestamp));
  const from = at > blocksIn(chain, 60) ? at - blocksIn(chain, 60) : 0n;
  const to = at + blocksIn(chain, 600) < headNumber ? at + blocksIn(chain, 600) : headNumber;
  const hook = ctx.deployment.chains[chain].hook;
  const logs = await scanForward(
    client,
    { address: hook, topics: [hookEvent('SettlementApplied'), topicNum(settleId)], fromBlock: from, toBlock: to },
    { maxRange: rangeOf(ctx, chain), done: (l) => l.length > 0 },
  );
  return logs[0]?.transactionHash ?? undefined;
}

/** One clearing, its settlements, and a trace of every order they carried. */
export async function batchView(ctx: ReadContext, cleared: Log): Promise<BatchView> {
  const receipt = await receiptOf(ctx, 'lasna', cleared.transactionHash!);
  const batch = batchInReceipt(ctx, receipt);
  if (!batch) throw new Error(`${cleared.transactionHash} cleared no batch`);
  const rc = ctx.deployment.lasna.rc;
  const sent = eventsIn(gemelClearingAbi, rc, 'CallbackSent', receipt.logs).filter(
    (l) => Number(l.decoded.args.kind) === KIND.SETTLE && Number(l.decoded.args.attempt) === 1,
  );
  const requests = callbackRequestsIn(receipt);
  let incomplete = requests.undecoded > 0;

  const orders: OrderTrace[] = [];
  const settles: BatchView['settles'] = [];
  for (const s of sent) {
    const chain = chainOfIndex(Number(s.decoded.args.chain));
    const settleId = s.decoded.args.id as bigint;
    const items = requests.settles.get(settleId);
    if (!items) incomplete = true;
    const traces = await Promise.all((items ?? []).map((it) => traceOrder(ctx, chain, it.orderId)));
    orders.push(...traces);
    if (traces.some((t) => t.incomplete)) incomplete = true;
    const appliedTx =
      traces.find((t) => t.settle?.settleId === settleId)?.settle?.tx ?? (await findApplied(ctx, chain, settleId, batch.lasnaBlock));
    if (!appliedTx) incomplete = true;
    settles.push({ chain, settleId, ...(appliedTx ? { appliedTx } : {}) });
  }

  const a = batch.cleared;
  return {
    batchId: batch.batchId,
    lasnaBlock: batch.lasnaBlock,
    lasnaTx: batch.lasnaTx,
    priceX96: batch.priceX96,
    buyQuoteIn: a.buyQuoteIn as bigint,
    sellBaseIn: a.sellBaseIn as bigint,
    ammBaseDelta: a.ammBaseDelta as bigint,
    ammQuoteDelta: a.ammQuoteDelta as bigint,
    filled: Number(a.filled),
    waiting: Number(a.waiting),
    settles,
    orders,
    ...(requests.undecoded > 0 ? { undecodedRequests: requests.undecoded } : {}),
    ...(incomplete ? { incomplete: true as const } : {}),
  };
}

/** The `limit` most recent batches, newest first, each with its settlements and order traces. */
export async function recentBatches(ctx: ReadContext, limit: number): Promise<BatchView[]> {
  if (limit <= 0) return [];
  const lasna = ctx.clients.lasna;
  const rc = ctx.deployment.lasna.rc;
  const head = await latestBlock(lasna);
  const isCleared = (l: Log) => decode(gemelClearingAbi, l)?.eventName === 'BatchCleared';
  const logs = await scanBackward(
    lasna,
    { address: rc, topics: [rcEvent('BatchCleared')], fromBlock: ctx.deployment.lasna.deployBlock, toBlock: head },
    { maxRange: rangeOf(ctx, 'lasna'), enough: (l) => l.filter(isCleared).length >= limit },
  );
  const newest = logs.filter(isCleared).slice(-limit).reverse();
  const views: BatchView[] = [];
  for (const l of newest) views.push(await batchView(ctx, l));
  return views;
}

/** What a batch feed reads; `batchFeed(ctx)` wires it to Lasna. Log lists are oldest first, `BatchCleared` only. */
export interface BatchSource {
  deployBlock: bigint;
  /** When set, a search for older batches never reaches further back than this many blocks behind the head. */
  lookback?: bigint;
  head(): Promise<bigint>;
  /** Logs in `[from, to]`, read from `to` downwards until `enough` holds or `from` is reached. */
  backward(from: bigint, to: bigint, enough: (logs: Log[]) => boolean): Promise<Log[]>;
  /** Every log in `[from, to]`. */
  forward(from: bigint, to: bigint): Promise<Log[]>;
  view(cleared: Log): Promise<BatchView>;
  now(): number;
}

export interface BatchFeed {
  /** The `limit` most recent batches, newest first: the same answer as `recentBatches`, read incrementally. */
  recent(limit: number): Promise<BatchView[]>;
  /**
   * `recent`, but answered within about `budgetMs` of tracing: the batches traced by then (newest first, every one
   * whole), `partial` when some were not. Traces still running carry on and are kept, so a later call has them.
   */
  recentWithin(limit: number, budgetMs: number): Promise<{ batches: BatchView[]; partial: boolean }>;
  /**
   * Views read elsewhere (another process's answer): the final ones are kept, so their batches are not traced again
   * when their logs come up. A view that can still change is ignored.
   */
  adopt(views: readonly BatchView[]): void;
}

const SETTLED_OUTCOMES = new Set(['filled', 'refunded', 'reclaimed']);

/** A batch whose view can no longer change: every settlement landed and every order it carried is closed for good. */
export const batchIsFinal = (v: BatchView): boolean =>
  !v.incomplete && v.settles.every((s) => s.appliedTx) && v.orders.every((o) => SETTLED_OUTCOMES.has(o.outcome));

/** A batch this many Lasna blocks old that is still not final is re-read at most every `RECHECK_MS`. */
const RECENT_BLOCKS = 120n;
const RECHECK_MS = 30_000;
/** A batch that is still not final after this many reads is shown as last read and traced no more. */
export const MAX_BATCH_READS = 20;
/** Each forward scan starts this many blocks before the last head: an endpoint whose logs trail its head loses nothing. */
export const RESCAN_BLOCKS = 40n;
const KEEP = 500;
const VIEW_CONCURRENCY = 4;

const batchIdOf = (l: Log): string => BigInt(l.topics[1] ?? '0x0').toString();
const byPosition = (a: Log, b: Log): number =>
  a.blockNumber === b.blockNumber ? (a.logIndex ?? 0) - (b.logIndex ?? 0) : a.blockNumber! < b.blockNumber! ? -1 : 1;

/**
 * Recent batches without re-reading the past: remembers the `BatchCleared` logs it has seen and every batch view that
 * can no longer change, so a later call scans only the Lasna blocks after the last one scanned and traces only batches
 * that are new or still settling. Calls run one at a time.
 */
export function batchFeedFrom(src: BatchSource): BatchFeed {
  const logs: Log[] = [];
  const ids = new Set<string>();
  /** Every `BatchCleared` log in `[low, high]` is in `logs`. */
  let low: bigint | undefined;
  let high: bigint | undefined;
  const views = new Map<string, { view: BatchView; final: boolean; readAtMs: number; reads: number }>();
  /** Traces running, by batch id: a call that finds one running waits for it instead of tracing again. */
  const tracing = new Map<string, Promise<BatchView>>();
  let queue: Promise<unknown> = Promise.resolve();

  const add = (found: Log[]): void => {
    for (const l of found) {
      const id = batchIdOf(l);
      if (ids.has(id)) continue;
      ids.add(id);
      logs.push(l);
    }
    logs.sort(byPosition);
    while (logs.length > KEEP) {
      const dropped = logs.shift()!;
      ids.delete(batchIdOf(dropped));
      views.delete(batchIdOf(dropped));
      low = dropped.blockNumber! + 1n;
    }
  };

  /** Reads older logs until `need` are held or `oldest` is reached. */
  const fillBack = async (oldest: bigint, to: bigint, need: number): Promise<void> => {
    const have = logs.length;
    const found = to >= oldest ? await src.backward(oldest, to, (l) => l.length + have >= need) : [];
    add(found);
    low = found.length + have >= need && found.length ? found[0].blockNumber! : oldest;
  };

  async function run(limit: number, budgetMs?: number): Promise<{ batches: BatchView[]; partial: boolean }> {
    const startedMs = Date.now();
    const head = await src.head();
    const oldest = src.lookback !== undefined && head - src.lookback > src.deployBlock ? head - src.lookback : src.deployBlock;
    if (high === undefined) {
      await fillBack(oldest, head, limit);
      high = head;
    } else {
      // Overlap the last scan: logs a lagging endpoint had not served then are picked up now (ids dedupe the rest).
      const floor = low! > src.deployBlock ? low! : src.deployBlock;
      const from = high - RESCAN_BLOCKS > floor ? high - RESCAN_BLOCKS : floor;
      if (head >= from) add(await src.forward(from, head));
      if (head > high) high = head;
      if (logs.length < limit && low! > oldest) await fillBack(oldest, low! - 1n, limit);
    }

    const newest = logs.slice(-limit).reverse();
    const out: BatchView[] = new Array(newest.length);
    let next = 0;
    let timeUp = false;
    const trace = (l: Log, id: string, reads: number): Promise<BatchView> => {
      let p = tracing.get(id);
      if (!p) {
        p = src
          .view(l)
          .then((view) => {
            views.set(id, { view, final: batchIsFinal(view), readAtMs: src.now(), reads });
            return view;
          })
          .finally(() => tracing.delete(id));
        tracing.set(id, p);
      }
      return p;
    };
    const worker = async (): Promise<void> => {
      while (next < newest.length && !timeUp) {
        const i = next++;
        const l = newest[i];
        const id = batchIdOf(l);
        const known = views.get(id);
        const settled = head - l.blockNumber! > RECENT_BLOCKS;
        if (
          known &&
          (known.final || known.reads >= MAX_BATCH_READS || (settled && src.now() - known.readAtMs < RECHECK_MS))
        ) {
          out[i] = known.view;
          continue;
        }
        out[i] = await trace(l, id, (known?.reads ?? 0) + 1);
      }
    };
    const all = Promise.all(Array.from({ length: Math.min(VIEW_CONCURRENCY, newest.length) }, worker));
    if (budgetMs === undefined) {
      await all;
      return { batches: out, partial: false };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((r) => {
      timer = setTimeout(() => r('late'), Math.max(0, budgetMs - (Date.now() - startedMs)));
    });
    const how = await Promise.race([all.then(() => 'done' as const), late]).finally(() => clearTimeout(timer));
    if (how === 'late') {
      // Stop starting traces; the ones running finish on their own and are kept for the next call.
      timeUp = true;
      all.catch(() => undefined);
    }
    const batches = out.filter((v) => v !== undefined);
    return { batches, partial: batches.length < newest.length };
  }

  return {
    recent(limit) {
      if (limit <= 0) return Promise.resolve([]);
      const p = queue.then(() => run(limit));
      queue = p.catch(() => undefined);
      return p.then((r) => r.batches);
    },
    recentWithin(limit, budgetMs) {
      if (limit <= 0) return Promise.resolve({ batches: [], partial: false });
      const p = queue.then(() => run(limit, budgetMs));
      queue = p.catch(() => undefined);
      return p;
    },
    adopt(given) {
      for (const view of given) {
        const id = view.batchId.toString();
        if (views.size >= KEEP * 2 || views.get(id)?.final || !batchIsFinal(view)) continue;
        views.set(id, { view, final: true, readAtMs: src.now(), reads: 1 });
      }
    },
  };
}

/**
 * A `BatchFeed` on the clearing contract's `BatchCleared` logs on Lasna. With `lookbackBlocks`, older batches are
 * looked for only that many Lasna blocks behind the head, never back to the deployment.
 */
export function batchFeed(ctx: ReadContext, now: () => number = Date.now, opts: { lookbackBlocks?: bigint } = {}): BatchFeed {
  const lasna = ctx.clients.lasna;
  const rc = ctx.deployment.lasna.rc;
  const query = (fromBlock: bigint, toBlock: bigint) => ({ address: rc, topics: [rcEvent('BatchCleared')], fromBlock, toBlock });
  const isCleared = (l: Log) => decode(gemelClearingAbi, l)?.eventName === 'BatchCleared';
  return batchFeedFrom({
    deployBlock: ctx.deployment.lasna.deployBlock,
    ...(opts.lookbackBlocks !== undefined ? { lookback: opts.lookbackBlocks } : {}),
    head: () => latestBlock(lasna),
    backward: async (from, to, enough) =>
      (
        await scanBackward(lasna, query(from, to), {
          maxRange: rangeOf(ctx, 'lasna'),
          enough: (l) => enough(l.filter(isCleared)),
        })
      ).filter(isCleared),
    forward: async (from, to) =>
      (await scanForward(lasna, query(from, to), { maxRange: rangeOf(ctx, 'lasna'), done: () => false })).filter(isCleared),
    view: (l) => batchView(ctx, l),
    now,
  });
}
