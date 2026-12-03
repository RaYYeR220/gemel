import type { Address, Hex } from 'viem';
import type { ChainKey } from '../results.ts';

/** How an order ended, as its own chain's hook records it (`stuck`: the clearing contract gave it up). */
export type Outcome = 'pending' | 'filled' | 'refunded' | 'reclaimed' | 'stuck';

/**
 * One order joined across its three chains: placed on `chain`, seen and cleared on Reactive, paid out on `chain`.
 * Times in ms come from origin-chain block timestamps only (Base `timestampMs`, Unichain whole seconds × 1000);
 * the Reactive legs are block numbers, never times.
 */
export interface OrderTrace {
  chain: ChainKey;
  orderId: bigint;
  isBuy: boolean;
  amountIn: bigint;
  originTx: Hex;
  originBlock: bigint;
  originTsMs: number;
  /** The clearing contract recorded the order (`OrderSeen`). */
  seen?: { lasnaBlock: bigint; lasnaTx: Hex };
  /** The batch whose clearing sent the settlement that closed the order; absent for a refund sent outside a clearing. */
  batch?: { batchId: bigint; lasnaBlock: bigint; lasnaTx: Hex; priceX96: bigint; crossChain: boolean };
  /** The settlement that paid the order (its fill or its refund), applied on `chain`. */
  settle?: { settleId: bigint; tx: Hex; block: bigint; tsMs: number };
  /** Settlement items `chain` refused for this order before the one that paid it. */
  skips: number;
  outcome: Outcome;
  /** What the fill paid (gETH for a buy, USDC for a sell); 0 unless a fill stands. */
  amountOut: bigint;
  /** Settle block time − origin block time, for a fill only. */
  latencyMs?: number;
  /** Settle block time − origin block time, for a refund only. */
  refundLatencyMs?: number;
  /** Resolution of the ms figures: 200 on Base, 1000 on Unichain. */
  resolutionMs: 200 | 1000;
  /**
   * A leg that must exist was not served (an endpoint trailing the chain): the outcome stands, but the trace is not a
   * measurement. Trace it again; `latencySample` never takes it.
   */
  incomplete?: true;
  /** Local clock when `watchFill` first saw the order leave Pending; set by `watchFill` only. */
  observedAtMs?: number;
}

/**
 * An order's loop leg by leg. Origin-chain legs carry block times in ms; the Reactive legs are counted in Lasna
 * blocks, because Lasna's clock trails the origin chains by a second or two and never yields a time.
 */
export interface OrderLegs {
  chain: ChainKey;
  orderId: bigint;
  origin: { block: bigint; tx: Hex; tsMs: number };
  /** Reactive: the clearing contract recorded the order. */
  seen?: { lasnaBlock: bigint; lasnaTx: Hex };
  /** Reactive: the batch cleared, `lasnaBlocksAfterSeen` Lasna blocks after the order was recorded. */
  cleared?: { lasnaBlock: bigint; lasnaTx: Hex; batchId: bigint; lasnaBlocksAfterSeen?: number };
  /** Back on the origin chain: the settlement that paid the order. */
  settled?: { block: bigint; tx: Hex; tsMs: number; blocksAfterOrigin: number; msAfterOrigin: number };
  /** The full loop, origin block to settle block: the fill latency, or the refund latency. */
  totalMs?: number;
  resolutionMs: 200 | 1000;
}

export interface AssetPair {
  base: bigint;
  quote: bigint;
}

export interface ChainStatus {
  lastPriceX96: bigint;
  lastBatchId: bigint;
  /** The hook's claims in the PoolManager: pool inventory plus the inputs of pending orders. */
  custody: AssetPair;
  /** Inputs of the hook's pending orders, held for their refunds. */
  owed: AssetPair;
  /** The clearing contract's books for this chain: free inventory and what an undone fill left it owing. */
  mirror: { free: AssetPair; deficit: AssetPair };
  /** What the hook owes the Reactive callback proxy for delivered callbacks. */
  proxyDebt: bigint;
  /** The hook's ETH, out of which that debt is paid. */
  hookEth: bigint;
}

export interface GemelStatus {
  reserves: AssetPair;
  midPriceX96: bigint;
  rc: {
    address: Address;
    batchId: bigint;
    batchBlocks: number;
    paused: boolean;
    openCount: bigint;
    restingCount: bigint;
    cronActive: boolean;
    outboxLive: bigint;
    /** lREACT the clearing contract holds for its reactions. */
    balance: bigint;
    /** What it owes the Reactive system contract; while nonzero, nothing it sends is delivered. */
    debt: bigint;
  };
  chains: Record<ChainKey, ChainStatus>;
}

/** Event counts since each contract's deploy block. */
export interface Scoreboard {
  /** `OrderPlaced`, both hooks. */
  orders: number;
  /** Items paid as fills, from each settlement's first `SettlementApplied`. */
  filled: number;
  /** Items paid as refunds, likewise. */
  refunded: number;
  /** `OrderReclaimed`, both hooks. */
  reclaimed: number;
  /** `FillSkipped`, both hooks. */
  skipped: number;
  /** `OrderStuck` on the clearing contract. */
  stuckOrders: number;
  /** `CallbackStuck` on the clearing contract. */
  stuckCallbacks: number;
  /** `ClearFailed` on the clearing contract. */
  clearFailed: number;
  /** `BatchCleared` on the clearing contract. */
  batches: number;
}

export interface BatchView {
  batchId: bigint;
  lasnaBlock: bigint;
  lasnaTx: Hex;
  priceX96: bigint;
  buyQuoteIn: bigint;
  sellBaseIn: bigint;
  ammBaseDelta: bigint;
  ammQuoteDelta: bigint;
  filled: number;
  waiting: number;
  /** The settlements this clearing sent, one per chain it paid. */
  settles: { chain: ChainKey; settleId: bigint; appliedTx?: Hex }[];
  /** Every order those settlements carried, fills and refunds. */
  orders: OrderTrace[];
  /** Callback requests in the clearing transaction that did not decode; their orders are missing from `orders`. */
  undecodedRequests?: number;
  /** Some settlement's items, its landing or an order's trace was not found: trace the batch again. */
  incomplete?: true;
}

export interface MoveTrace {
  asset: 'gETH' | 'USDC';
  id: bigint;
  fromChain: ChainKey;
  toChain: ChainKey;
  amount: bigint;
  requestedLasnaBlock: bigint;
  /** The burn on `fromChain` (`TeleportedOut` / `UsdcBridgedOut`), or its refusal. */
  outTx?: Hex;
  /** The landing on `toChain` (`TeleportedIn` / `UsdcAbsorbed`). */
  inTx?: Hex;
  outTsMs?: number;
  inTsMs?: number;
  /** Landing block time − burn block time. */
  latencyMs?: number;
  status: 'requested' | 'out' | 'in' | 'failed';
}
