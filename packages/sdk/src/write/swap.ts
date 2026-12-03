import { getAddress, hexToNumber, parseEventLogs, type Address, type Hex, type Log } from 'viem';
import { gemelHookAbi } from '../abi/index.ts';
import { MIN_BUY_IN, MIN_SELL_IN, POOL_MANAGER } from '../constants.ts';
import type { SwapIntent } from '../quote.ts';
import type { ChainKey, Side, SwapRoute } from '../results.ts';
import type { Deployment } from '../types.ts';
import { encodeHookData } from './hookData.ts';
import { SWAP_ROUTE, encodeRouteCalldata, routerAddress, zeroForOneFor } from './route.ts';

/** The longest a limit order may rest, in seconds (the hook's `LIMIT_MAX_TTL`). */
export const LIMIT_MAX_TTL = 3600;
/** The Universal Router's transaction deadline, seconds after signing. */
export const ROUTER_TTL_SEC = 600;
/** Gas limit for a swap into the hook (a live swap through the Universal Router uses about 200k). */
export const SWAP_GAS_LIMIT = 350_000n;

const UINT128_MAX = 2n ** 128n - 1n;

/** An order below the hook's minimum size (0.1 USDC for a buy, 0.0001 gETH for a sell). */
export class OrderTooSmall extends Error {
  constructor(public readonly side: Side, public readonly amountIn: bigint, public readonly minimum: bigint) {
    super(`${side} of ${amountIn} is below the minimum order of ${minimum}`);
    this.name = 'OrderTooSmall';
  }
}

/** A deadline the hook would refuse: 0, or later than now and at most an hour ahead. */
export class BadDeadline extends Error {
  constructor(public readonly deadline: number, public readonly nowSec: number) {
    super(`deadline ${deadline} must be 0 or in (${nowSec}, ${nowSec + LIMIT_MAX_TTL}]`);
    this.name = 'BadDeadline';
  }
}

/** A recipient the hook would refuse: the zero address, the hook or the PoolManager. */
export class BadRecipient extends Error {
  constructor(public readonly recipient: Address) {
    super(`fills cannot be paid to ${recipient}`);
    this.name = 'BadRecipient';
  }
}

export class SwapReverted extends Error {
  constructor(public readonly chain: ChainKey, public readonly txHash: Hex) {
    super(`swap on ${chain} reverted: ${txHash}`);
    this.name = 'SwapReverted';
  }
}

/** One swap: which chain's pool, and who is paid the fill (the signer when omitted). */
export interface SwapParams extends SwapIntent {
  chain: ChainKey;
  recipient?: Address;
}

/** A swap whose minimum fill is settled: the caller's own, or one derived from a fresh quote. */
export type ResolvedSwap = SwapParams & { minOut: bigint };

/** A swap built with no minimum fill decided: derive one from a quote, or pass `minOut: 0n` to opt out. */
export class MissingMinOut extends Error {
  constructor() {
    super('minOut is not set: derive it from a quote, or pass 0n to send the order unprotected');
    this.name = 'MissingMinOut';
  }
}

/** An order the hook has taken. Fills arrive later, from the clearing contract. */
export interface PlacedOrder {
  chain: ChainKey;
  orderId: bigint;
  txHash: Hex;
  blockNumber: bigint;
  /** Time of the block that took the order, in ms. */
  originTsMs: number;
  /** Resolution of `originTsMs`: Base blocks carry milliseconds, Unichain blocks whole seconds. */
  resolutionMs: 200 | 1000;
  /** Local clock when the transaction was handed to the RPC. */
  sentAtMs: number;
}

/** The checks the hook makes on size and deadline, done before anything is signed or sent. */
export function validateSwap(p: SwapParams, nowSec: number): void {
  if (p.amountIn < 0n || p.amountIn > UINT128_MAX) throw new RangeError(`amountIn ${p.amountIn} is outside uint128`);
  const minimum = p.side === 'buy' ? MIN_BUY_IN : MIN_SELL_IN;
  if (p.amountIn < minimum) throw new OrderTooSmall(p.side, p.amountIn, minimum);
  const minOut = p.minOut ?? 0n;
  if (minOut < 0n || minOut > UINT128_MAX) throw new RangeError(`minOut ${minOut} is outside uint128`);
  const bps = p.slippageBps;
  if (bps !== undefined && (!Number.isInteger(bps) || bps < 0 || bps >= 10_000)) {
    throw new RangeError(`slippageBps ${bps} must be an integer in [0, 10000)`);
  }
  const d = p.deadline ?? 0;
  if (!Number.isInteger(d) || d < 0 || (d !== 0 && (d <= nowSec || d > nowSec + LIMIT_MAX_TTL))) {
    throw new BadDeadline(d, nowSec);
  }
}

export interface SwapCallContext {
  deployment: Deployment;
  /** The signer; the fill goes here unless the swap names a recipient. */
  trader: Address;
  route?: SwapRoute;
  /** Universal Router deadline, unix seconds. */
  routerDeadline: number;
}

/**
 * The transaction that places `p`: router address and calldata. Pure; size and deadline are `validateSwap`'s job.
 * The minimum fill must be decided before this: a swap without one throws `MissingMinOut`, never goes out at 0.
 */
export function swapCall(p: ResolvedSwap, ctx: SwapCallContext): { to: Address; data: Hex; route: SwapRoute; zeroForOne: boolean; hookData: Hex } {
  if (p.minOut === undefined) throw new MissingMinOut();
  const chain = ctx.deployment.chains[p.chain];
  const route = ctx.route ?? SWAP_ROUTE[p.chain];
  const recipient = getAddress(p.recipient ?? ctx.trader);
  const refused = ['0x0000000000000000000000000000000000000000', chain.hook, POOL_MANAGER[p.chain]].map((a) => getAddress(a));
  if (refused.includes(recipient)) throw new BadRecipient(recipient);
  const zeroForOne = zeroForOneFor(chain.poolKey, chain.usdc, p.side);
  const hookData = encodeHookData(recipient, p.minOut, p.deadline ?? 0);
  const data = encodeRouteCalldata(route, {
    poolKey: chain.poolKey,
    zeroForOne,
    amountIn: p.amountIn,
    hookData,
    routerDeadline: ctx.routerDeadline,
  });
  return { to: routerAddress(route, p.chain), data, route, zeroForOne, hookData };
}

/** The `OrderPlaced` event `hook` emitted among `logs`. */
export function orderPlacedIn(hook: Address, logs: Log[]) {
  return parseEventLogs({ abi: gemelHookAbi, eventName: 'OrderPlaced', logs }).find((l) => getAddress(l.address) === getAddress(hook));
}

/** A raw `eth_getBlockByNumber` result: Base adds `timestampMs`, which viem's typed block drops. */
export interface RawBlockTime {
  timestamp: Hex;
  timestampMs?: Hex | null;
}

/** Block time in ms: Base's `timestampMs` when present (200 ms blocks), otherwise whole seconds. */
export function blockTimeMs(block: RawBlockTime): { ms: number; resolutionMs: 200 | 1000 } {
  if (block.timestampMs) return { ms: hexToNumber(block.timestampMs), resolutionMs: 200 };
  return { ms: hexToNumber(block.timestamp) * 1000, resolutionMs: 1000 };
}
