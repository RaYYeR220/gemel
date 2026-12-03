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
