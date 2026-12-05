import { latencySample } from '@gemel/sdk';
import type { BatchView, ChainKey, GemelStatus, Hex, MoveTrace, OrderTrace, Scoreboard, Side } from '@gemel/sdk';

/** A value as it crosses the wire: every bigint becomes a decimal string. */
export type Serialized<T> = T extends bigint
  ? string
  : T extends readonly (infer U)[]
    ? Serialized<U>[]
    : T extends object
      ? { [K in keyof T]: Serialized<T[K]> }
      : T;

/** JSON-safe copy of `v`: bigints as decimal strings, nothing else changed. */
export function toDTO<T>(v: T): Serialized<T> {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
}

/** What every cached read says about its age. */
export interface Freshness {
  asOfMs: number;
  stale: boolean;
  /** When the last good read was taken, present only while the value is stale. */
  staleSinceMs?: number;
}

/**
 * The state's freshness is the status read's. The scoreboard carries its own read time (`scoreboardAsOfMs`, and
 * `scoreboardStale` past its grace) and never makes the state stale; nor does `totalShares` (raw LP shares
 * outstanding), which rides along when its own read succeeded.
 */
export type StateDTO = Serialized<GemelStatus> & {
  scoreboard: Scoreboard;
  scoreboardAsOfMs?: number;
  scoreboardStale?: true;
  totalShares?: string;
} & Freshness;

/** `latencyMs` appears only for a complete fill (`latencySample`); `incomplete` rides along. */
export type OrderTraceDTO = Omit<Serialized<OrderTrace>, 'latencyMs'> & { latencyMs?: number };

export type BatchDTO = Omit<Serialized<BatchView>, 'orders'> & { orders: OrderTraceDTO[] };

export type MoveTraceDTO = Serialized<MoveTrace>;

export function orderTraceDTO(t: OrderTrace): OrderTraceDTO {
  const { latencyMs: _unsampled, ...rest } = toDTO(t);
  const sample = latencySample(t);
  return sample === undefined ? rest : { ...rest, latencyMs: sample };
}

export function batchDTO(b: BatchView): BatchDTO {
  return { ...toDTO({ ...b, orders: [] }), orders: b.orders.map(orderTraceDTO) };
}

export const moveDTO = (m: MoveTrace): MoveTraceDTO => toDTO(m);

/** The judge demo's five buttons, by route name. */
export const DEMO_ACTIONS = ['swap-base', 'swap-unichain', 'burst', 'drain-base', 'control'] as const;
export type DemoAction = (typeof DEMO_ACTIONS)[number];

/** Why the demo signer refuses to send right now. */
export type GuardReason = 'rc-balance' | 'rc-debt' | 'proxy-debt' | 'signer-funds' | 'paused' | 'stale';

/** One order the demo signer placed: enough to follow it on `/api/order/<chain>/<orderId>`. */
export interface DemoOrderDTO {
  chain: ChainKey;
  orderId: string;
  txHash: Hex;
  /** Block time of the origin block, ms. */
  originTsMs: number;
  side: Side;
  /** Raw input: USDC (6 decimals) for a buy, gETH (18) for a sell. */
  amountIn: string;
}

/** The same swap on the plain pools: the price gap it opens and what one arbitrage step takes from the LPs. */
export interface ControlResultDTO {
  swapTx: Hex;
  gapBpsBefore: number;
  /** Null when the gap could not be read again within the click's time. */
  gapBpsAfter: number | null;
  /** The arbitrage step's transactions, each on its own chain. */
  arbTxs: { chain: ChainKey; txHash: Hex }[];
  /** The arbitrage profit, which the plain pools' LPs lose, in raw USDC. */
  lpLossQuote: string;
}

/** A transaction the signer broadcast whose order is not in `orders`: still unconfirmed, or confirmed without one. */
export interface DemoTxDTO {
  chain: ChainKey;
  txHash: Hex;
}

export interface DemoResultDTO {
  action: DemoAction;
  orders: DemoOrderDTO[];
  /** Broadcast, but no receipt within the request's time: follow them on the explorer. */
  pending?: DemoTxDTO[];
  /** Confirmed without placing an order (reverted). */
  failed?: DemoTxDTO[];
  control?: ControlResultDTO;
  note?: string;
  /** This server's demo orders today and its daily cap (each server instance counts its own). */
  budget?: { ordersToday: number; dailyCap: number };
}

/** A chain's free inventory of each asset, as the clearing contract books it (raw). */
export interface CustodyDTO {
  gEth: string;
  usdc: string;
}

/** `drain-base` would cost more than the demo may spend: the state of Base's inventory instead. */
/** What holds the clearing contract's next gETH move back, read from its move slot. */
export type DrainGateDTO =
  | { kind: 'move-in-flight'; moveId: string; fromChain: ChainKey; toChain: ChainKey; amount: string }
  | { kind: 'paused'; untilLasnaBlock: string; lasnaBlock: string };

export interface DrainRefusalDTO {
  error: 'drain-over-cap' | 'drain-not-needed' | 'drain-gated';
  /** For `drain-gated`: why no move could start now. */
  gate?: DrainGateDTO;
  /** USDC the buy would take (raw), when sized. */
  needUsdc?: string;
  capUsdc: string;
  signerUsdc: string;
  custody: Record<ChainKey, CustodyDTO>;
  /** Base's share of the pool's gETH inventory, in basis points; a move starts below `watermarkBps`. */
  baseShareBps: number;
  watermarkBps: number;
  lastMove?: MoveTraceDTO;
}

/** One button's state: usable, or refused with its reason, plus what a click would send. */
export interface DemoButtonDTO {
  ok: boolean;
  /** Why the button is off. */
  reason?: GuardReason | 'not-configured' | 'not-deployed';
  note?: string;
  /** For the swaps: the side the signer's balances pick. */
  side?: Side;
  /** For the burst: which chain buys (the other sells). */
  buyChain?: ChainKey;
  /** For `drain-base`: the buy it would send now (raw USDC), when one would move inventory at all. */
  needUsdc?: string;
  /** For `drain-base`: a click answers with Base's inventory and the last move instead of sending. */
  overCap?: boolean;
  /** What stops the drain: the demo's cap, or the signer's own USDC on Base. */
  limitedBy?: 'cap' | 'signer';
  /** For `drain-base`: Base is already below the watermark, so a move is due without any buy. */
  notNeeded?: boolean;
  /** For `drain-base`: a move cannot start now; a click explains why. */
  gated?: DrainGateDTO['kind'];
}

export interface DemoStatusDTO extends Freshness {
  configured: boolean;
  /** The checks' reads returned nothing at all (no last value to be stale): every button is off until they do. */
  checksUnavailable?: boolean;
  signer?: Hex;
  buttons: Record<DemoAction, DemoButtonDTO>;
  limits: { perMinute: number; perDay: number; perDayOrders: number; dailyCap: number; capUsdc: string };
}
