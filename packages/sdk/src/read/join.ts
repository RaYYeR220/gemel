import type { Hex, Log, TransactionReceipt } from 'viem';
import { gemelClearingAbi, gemelHookAbi } from '../abi/index.ts';
import type { ChainKey } from '../results.ts';
import { CHAIN_INDEX } from '../types.ts';
import {
  BOOK,
  KIND,
  STATUS,
  decode,
  eventsIn,
  hookEvent,
  latestBlock,
  rangeOf,
  rcEvent,
  sameAddress,
  topicNum,
  untilFound,
  type ReadContext,
} from './context.ts';
import { getLogsChunked, scanForward } from './logs.ts';
import { blocksIn, fetchBlockTime } from './time.ts';
import type { OrderLegs, OrderTrace, Outcome } from './types.ts';

/** The hook has no order under this id (or the endpoint has not caught up with it yet). */
export class OrderNotFound extends Error {
  constructor(public readonly chain: ChainKey, public readonly orderId: bigint) {
    super(`no order ${orderId} on ${chain}`);
    this.name = 'OrderNotFound';
  }
}

/** The transaction placed no Gemel order. */
export class NotAnOrder extends Error {
  constructor(public readonly chain: ChainKey, public readonly txHash: Hex) {
    super(`${txHash} on ${chain} placed no Gemel order`);
    this.name = 'NotAnOrder';
  }
}

/** Longest a market order lives before the clearing contract refunds it, plus a margin: every leg lands inside. */
const MARKET_SPAN_SEC = 600;
/** Beyond a limit order's deadline: reclaim opens 120 s after it, and resends and delivery take a little more. */
const LIMIT_TAIL_SEC = 180;
/** Blocks of slack on Lasna, whose block interval wanders around 1.09 s. */
const LASNA_MARGIN = 300n;

/**
 * Seconds after placement within which everything about an order happens: its fill, its refund (the clearing
 * contract refunds before `max(placedAt + 300, deadline) + 120 − 60`) and the first send of either.
 */
export const orderSpanSec = (deadline: number, placedAt: number): number =>
  Math.max(MARKET_SPAN_SEC, deadline === 0 ? 0 : deadline - placedAt + LIMIT_TAIL_SEC);

const min = (a: bigint, b: bigint) => (a < b ? a : b);

interface HookOrder {
  recipient: string;
  isBuy: boolean;
  deadline: number;
  placedAt: number;
  status: number;
  amountIn: bigint;
  minOut: bigint;
}

interface BookRec {
  amountIn: bigint;
  orderId: bigint;
  deadline: number;
  chain: number;
  isBuy: boolean;
  minOut: bigint;
  arrivalBlock: number;
  placedAt: number;
  state: number;
  settleId: number;
  flags: number;
}

/** What the origin chain says about an order: its placing log, and when its block was sealed. */
interface Origin {
  tx: Hex;
  block: bigint;
  tsMs: number;
  resolutionMs: 200 | 1000;
  isBuy: boolean;
  amountIn: bigint;
}

async function readHookOrder(ctx: ReadContext, chain: ChainKey, orderId: bigint): Promise<HookOrder> {
  return (await ctx.clients[chain].readContract({
    address: ctx.deployment.chains[chain].hook,
    abi: gemelHookAbi,
    functionName: 'orders',
    args: [orderId],
  })) as HookOrder;
}

async function readBook(ctx: ReadContext, chain: ChainKey, orderId: bigint): Promise<{ rec: BookRec; settledOut: bigint }> {
  const lasna = ctx.clients.lasna;
  const rc = ctx.deployment.lasna.rc;
  const idx = CHAIN_INDEX[chain];
  const [rec, settledOut] = await Promise.all([
    lasna.readContract({ address: rc, abi: gemelClearingAbi, functionName: 'orderOf', args: [idx, orderId] }),
    lasna.readContract({ address: rc, abi: gemelClearingAbi, functionName: 'settledOut', args: [idx, orderId] }),
  ]);
  return { rec: rec as BookRec, settledOut: settledOut as bigint };
}

/**
 * The `OrderPlaced` this hook emitted in `receipt` for `orderId`, or its first one when no id is given. One
 * transaction can place several orders (a router batching swaps), so a trace always picks its own by id.
 */
export function orderPlacedInReceipt(ctx: ReadContext, chain: ChainKey, receipt: Pick<TransactionReceipt, 'logs'>, orderId?: bigint) {
  const placed = eventsIn(gemelHookAbi, ctx.deployment.chains[chain].hook, 'OrderPlaced', receipt.logs);
  return orderId === undefined ? placed[0] : placed.find((l) => l.decoded.args.orderId === orderId);
}

/** A receipt, asked for again while a lagging endpoint does not serve it yet. */
export async function receiptOf(ctx: ReadContext, chain: ChainKey | 'lasna', hash: Hex): Promise<TransactionReceipt> {
  const r = await untilFound(ctx, async () => {
    try {
      return await ctx.clients[chain].getTransactionReceipt({ hash });
    } catch (e) {
      if ((e as { name?: string }).name === 'TransactionReceiptNotFoundError') return undefined;
      throw e;
    }
  });
  if (!r) throw new Error(`${chain}: no receipt for ${hash}`);
  return r;
}

async function originFrom(ctx: ReadContext, chain: ChainKey, orderId: bigint, receipt: TransactionReceipt): Promise<Origin> {
  const placed = orderPlacedInReceipt(ctx, chain, receipt, orderId);
  if (!placed) throw new NotAnOrder(chain, receipt.transactionHash);
  const t = await fetchBlockTime(ctx.clients[chain], chain, receipt.blockNumber, { sleep: ctx.sleep });
  return {
    tx: receipt.transactionHash,
    block: receipt.blockNumber,
    tsMs: t.tsMs,
    resolutionMs: t.resolutionMs,
    isBuy: placed.decoded.args.isBuy as boolean,
    amountIn: placed.decoded.args.amountIn as bigint,
  };
}

/** The clearing contract's `OrderSeen` for the order: in its record's arrival block, the block that emitted it. */
async function findSeen(ctx: ReadContext, chain: ChainKey, orderId: bigint, arrivalBlock: bigint) {
  const logs = await getLogsChunked(
    ctx.clients.lasna,
    {
      address: ctx.deployment.lasna.rc,
      topics: [rcEvent('OrderSeen'), topicNum(CHAIN_INDEX[chain]), topicNum(orderId)],
      fromBlock: arrivalBlock,
      toBlock: arrivalBlock,
    },
    { maxRange: rangeOf(ctx, 'lasna') },
  );
  const seen = eventsIn(gemelClearingAbi, ctx.deployment.lasna.rc, 'OrderSeen', logs).find(
    (l) => Number(l.decoded.args.chain) === CHAIN_INDEX[chain] && l.decoded.args.orderId === orderId,
  );
  if (!seen) return undefined;
  return {
    lasnaBlock: seen.blockNumber!,
    lasnaTx: seen.transactionHash!,
    originTx: numToHash(seen.decoded.args.originTxHash as bigint),
    originBlock: seen.decoded.args.originBlock as bigint,
  };
}

const numToHash = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;

/**
 * The order's `OrderPlaced` when the clearing contract has not recorded the order yet: searched around the hook's
 * `placedAt`, placed on the chain's own clock.
 */
async function findPlacedByTime(ctx: ReadContext, chain: ChainKey, orderId: bigint, placedAt: number): Promise<Hex> {
  const client = ctx.clients[chain];
  const hook = ctx.deployment.chains[chain].hook;
  const tx = await untilFound(ctx, async () => {
    const head = await latestBlock(client);
    const headTime = await fetchBlockTime(client, chain, head, { sleep: ctx.sleep });
    const behind = blocksIn(chain, Math.max(0, headTime.tsMs / 1000 - placedAt) + 120);
    const from = head > behind ? head - behind : 0n;
    const logs = await getLogsChunked(
      client,
      { address: hook, topics: [hookEvent('OrderPlaced'), topicNum(orderId)], fromBlock: from, toBlock: head },
      { maxRange: rangeOf(ctx, chain) },
    );
    return logs[0]?.transactionHash ?? undefined;
  });
  if (!tx) throw new OrderNotFound(chain, orderId);
  return tx;
}

/**
 * The first send of settlement `settleId` on Lasna (a resend repeats `CallbackSent` with a higher attempt, from a
 * transaction that clears nothing), and the batch that clearing transaction cleared, if any. Undefined when the send
 * itself is not found.
 */
async function findBatch(ctx: ReadContext, chain: ChainKey, settleId: bigint, fromBlock: bigint, spanSec: number) {
  const lasna = ctx.clients.lasna;
  const rc = ctx.deployment.lasna.rc;
  const head = await latestBlock(lasna);
  // At most one Lasna block per second, so `spanSec` blocks plus the margin cover the span at any pace.
  const toBlock = min(head, fromBlock + BigInt(Math.ceil(spanSec)) + LASNA_MARGIN);
  const first = (logs: Log[]) =>
    eventsIn(gemelClearingAbi, rc, 'CallbackSent', logs).find(
      (l) =>
        Number(l.decoded.args.kind) === KIND.SETTLE &&
        l.decoded.args.id === settleId &&
        Number(l.decoded.args.chain) === CHAIN_INDEX[chain] &&
        Number(l.decoded.args.attempt) === 1,
    );
  const logs = await scanForward(
    lasna,
    { address: rc, topics: [rcEvent('CallbackSent'), topicNum(KIND.SETTLE), topicNum(settleId)], fromBlock, toBlock },
    { maxRange: rangeOf(ctx, 'lasna'), done: (l) => !!first(l) },
  );
  const sent = first(logs);
  if (!sent) return undefined;
  const receipt = await receiptOf(ctx, 'lasna', sent.transactionHash!);
  return { batch: batchInReceipt(ctx, receipt) };
}

/**
 * The batch a clearing transaction cleared, if it cleared one (a refund step clears none), and whether it settled on
 * both chains at once.
 */
export function batchInReceipt(ctx: ReadContext, receipt: Pick<TransactionReceipt, 'logs' | 'transactionHash' | 'blockNumber'>) {
  const rc = ctx.deployment.lasna.rc;
  const cleared = eventsIn(gemelClearingAbi, rc, 'BatchCleared', receipt.logs)[0];
  if (!cleared) return undefined;
  const chains = new Set(
    eventsIn(gemelClearingAbi, rc, 'CallbackSent', receipt.logs)
      .filter((l) => Number(l.decoded.args.kind) === KIND.SETTLE && Number(l.decoded.args.attempt) === 1)
      .map((l) => Number(l.decoded.args.chain)),
  );
  const a = cleared.decoded.args;
  return {
    batchId: a.batchId as bigint,
    lasnaBlock: receipt.blockNumber,
    lasnaTx: receipt.transactionHash,
    priceX96: a.priceX96 as bigint,
    crossChain: chains.has(0) && chains.has(1),
    cleared: a,
  };
}

/**
 * The order's settlement and refusals on its own chain, from one forward scan of its hook from the origin block: the
 * earliest `SettlementApplied` of `settleId` (a resend repeats it) and every `FillSkipped` of the order before it.
 */
async function findOnHook(
  ctx: ReadContext,
  chain: ChainKey,
  orderId: bigint,
  settleId: bigint,
  originBlock: bigint,
  spanSec: number,
) {
  const client = ctx.clients[chain];
  const hook = ctx.deployment.chains[chain].hook;
  const head = await latestBlock(client);
  const toBlock = min(head, originBlock + blocksIn(chain, spanSec + 60));
  const applied = (logs: Log[]) =>
    settleId === 0n
      ? undefined
      : logs.find((l) => {
          const d = sameAddress(l.address, hook) ? decode(gemelHookAbi, l) : undefined;
          return d?.eventName === 'SettlementApplied' && d.args.settleId === settleId;
        });
  // One query for both events: topic1 is the settle id of one and the order id of the other.
  const topic1 = settleId === 0n ? [topicNum(orderId)] : [topicNum(settleId), topicNum(orderId)];
  const logs = await scanForward(
    client,
    { address: hook, topics: [[hookEvent('SettlementApplied'), hookEvent('FillSkipped')], topic1], fromBlock: originBlock, toBlock },
    { maxRange: rangeOf(ctx, chain), done: (l) => !!applied(l) },
  );
  const settled = applied(logs);
  const skips = eventsIn(gemelHookAbi, hook, 'FillSkipped', logs).filter(
    (l) => l.decoded.args.orderId === orderId && (!settled || l.blockNumber! <= settled.blockNumber!),
  );
  return { settled, skips: skips.length };
}

async function isStuck(ctx: ReadContext, chain: ChainKey, orderId: bigint, fromBlock: bigint, spanSec: number) {
  const lasna = ctx.clients.lasna;
  const head = await latestBlock(lasna);
  const logs = await getLogsChunked(
    lasna,
    {
      address: ctx.deployment.lasna.rc,
      topics: [rcEvent('OrderStuck'), topicNum(CHAIN_INDEX[chain]), topicNum(orderId)],
      fromBlock,
      toBlock: min(head, fromBlock + BigInt(Math.ceil(spanSec)) + LASNA_MARGIN),
    },
    { maxRange: rangeOf(ctx, 'lasna') },
  );
  return eventsIn(gemelClearingAbi, ctx.deployment.lasna.rc, 'OrderStuck', logs).some(
    (l) => Number(l.decoded.args.chain) === CHAIN_INDEX[chain] && l.decoded.args.orderId === orderId,
  );
}

const OUTCOME: Record<number, Outcome> = {
  [STATUS.FILLED]: 'filled',
  [STATUS.REFUNDED]: 'refunded',
  [STATUS.RECLAIMED]: 'reclaimed',
};

/**
 * Joins one order across its chains:
 * 1. origin: the `OrderPlaced` in the order's receipt (found through the clearing contract's `OrderSeen`, which
 *    carries the origin transaction) gives the side and size; its block's time is `originTsMs`;
 * 2. the clearing contract's record (`orderOf`) gives the order's settle id, the final one after any refused attempt,
 *    and its arrival block, where `OrderSeen` was emitted; `settledOut` gives the fill;
 * 3. `CallbackSent(SETTLE, settleId)` with attempt 1 marks the clearing transaction, whose receipt holds the batch;
 * 4. on the order's own chain, the earliest `SettlementApplied(settleId)` is the settlement that paid it, and the
 *    order's `FillSkipped` logs before it are its refused attempts;
 * 5. the hook's status is the outcome (an `OrderStuck` turns a Pending one into stuck).
 * Latency is settle block time − origin block time, both on the order's chain. No Lasna timestamp is ever read.
 * A leg that must exist but is not served even after the lag retries (a public endpoint trailing the chain) leaves
 * the trace `incomplete`: never a measurement, to be traced again.
 */
export async function traceOrder(
  ctx: ReadContext,
  chain: ChainKey,
  orderId: bigint,
  known?: { receipt?: TransactionReceipt },
): Promise<OrderTrace> {
  const [hookOrder, book] = await Promise.all([readHookOrder(ctx, chain, orderId), readBook(ctx, chain, orderId)]);
  if (hookOrder.status === STATUS.NONE) throw new OrderNotFound(chain, orderId);
  const { rec, settledOut } = book;
  const recorded = rec.state !== BOOK.NONE;

  // A recorded order's `OrderSeen` is on chain (the record and the log come from one reaction).
  const seen = recorded ? await untilFound(ctx, () => findSeen(ctx, chain, orderId, BigInt(rec.arrivalBlock))) : undefined;
  let receipt = known?.receipt;
  if (!receipt) {
    const tx = seen?.originTx ?? (await findPlacedByTime(ctx, chain, orderId, hookOrder.placedAt));
    receipt = await receiptOf(ctx, chain, tx);
  }
  const origin = await originFrom(ctx, chain, orderId, receipt);
  const spanSec = orderSpanSec(hookOrder.deadline, hookOrder.placedAt);

  let outcome: Outcome = OUTCOME[hookOrder.status] ?? 'pending';
  const settleId = BigInt(rec.settleId);
  const paid = outcome === 'filled' || outcome === 'refunded';

  // The hook pays and emits in one transaction, so a paid order's settlement is on chain: an empty answer is an
  // endpoint that has not caught up yet.
  const onHook = paid
    ? await untilFound(ctx, async () => {
        const r = await findOnHook(ctx, chain, orderId, settleId, origin.block, spanSec);
        return r.settled ? r : undefined;
      })
    : undefined;
  const hookLegs = onHook ?? (await findOnHook(ctx, chain, orderId, paid ? settleId : 0n, origin.block, spanSec));

  // A paid order's settle id was handed out by the clearing that sent it, in the transaction that logged the send.
  const wantBatch = paid && settleId > 0n && recorded;
  const [sent, stuck] = await Promise.all([
    wantBatch ? untilFound(ctx, () => findBatch(ctx, chain, settleId, BigInt(rec.arrivalBlock), spanSec)) : undefined,
    outcome === 'pending' && rec.state === BOOK.REVERSED ? isStuck(ctx, chain, orderId, BigInt(rec.arrivalBlock), spanSec) : false,
  ]);
  if (stuck) outcome = 'stuck';
  const batch = sent?.batch;
  const settled = hookLegs.settled;
  const incomplete = (recorded && !seen) || (paid && (!settled || !recorded || settleId === 0n)) || (wantBatch && !sent);

  const trace: OrderTrace = {
    chain,
    orderId,
    isBuy: origin.isBuy,
    amountIn: origin.amountIn,
    originTx: origin.tx,
    originBlock: origin.block,
    originTsMs: origin.tsMs,
    skips: hookLegs.skips,
    outcome,
    amountOut: outcome === 'filled' ? settledOut : 0n,
    resolutionMs: origin.resolutionMs,
  };
  if (incomplete) trace.incomplete = true;
  if (seen) trace.seen = { lasnaBlock: seen.lasnaBlock, lasnaTx: seen.lasnaTx };
  if (batch) {
    trace.batch = {
      batchId: batch.batchId,
      lasnaBlock: batch.lasnaBlock,
      lasnaTx: batch.lasnaTx,
      priceX96: batch.priceX96,
      crossChain: batch.crossChain,
    };
  }
  if (paid && settled) {
    const t = await fetchBlockTime(ctx.clients[chain], chain, settled.blockNumber!, { sleep: ctx.sleep });
    trace.settle = { settleId, tx: settled.transactionHash!, block: settled.blockNumber!, tsMs: t.tsMs };
    const ms = t.tsMs - origin.tsMs;
    if (outcome === 'filled') trace.latencyMs = ms;
    else trace.refundLatencyMs = ms;
  }
  return trace;
}

/** `traceOrder` for the order placed by `originTx` (its first, should the transaction have placed several). */
export async function latencyOf(ctx: ReadContext, chain: ChainKey, originTx: Hex): Promise<OrderTrace> {
  const receipt = await receiptOf(ctx, chain, originTx);
  const placed = orderPlacedInReceipt(ctx, chain, receipt);
  if (!placed) throw new NotAnOrder(chain, originTx);
  return traceOrder(ctx, chain, placed.decoded.args.orderId as bigint, { receipt });
}

/**
 * The fill latency a trace contributes as a sample: only a fill whose every leg was found. Refunds, reclaims, stuck,
 * pending and incomplete traces are counted elsewhere, never as latency samples.
 */
export function latencySample(t: OrderTrace): number | undefined {
  return t.outcome === 'filled' && !t.incomplete ? t.latencyMs : undefined;
}

/** The per-leg breakdown of a trace: block numbers and transactions of every leg, Reactive legs in blocks. */
export function legsOf(t: OrderTrace): OrderLegs {
  const legs: OrderLegs = {
    chain: t.chain,
    orderId: t.orderId,
    origin: { block: t.originBlock, tx: t.originTx, tsMs: t.originTsMs },
    resolutionMs: t.resolutionMs,
  };
  if (t.seen) legs.seen = { ...t.seen };
  if (t.batch) {
    legs.cleared = { lasnaBlock: t.batch.lasnaBlock, lasnaTx: t.batch.lasnaTx, batchId: t.batch.batchId };
    if (t.seen) legs.cleared.lasnaBlocksAfterSeen = Number(t.batch.lasnaBlock - t.seen.lasnaBlock);
  }
  if (t.settle) {
    legs.settled = {
      block: t.settle.block,
      tx: t.settle.tx,
      tsMs: t.settle.tsMs,
      blocksAfterOrigin: Number(t.settle.block - t.originBlock),
      msAfterOrigin: t.settle.tsMs - t.originTsMs,
    };
  }
  const total = t.latencyMs ?? t.refundLatencyMs;
  if (total !== undefined) legs.totalMs = total;
  return legs;
}
