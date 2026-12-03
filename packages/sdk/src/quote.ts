import { FEE_PIPS, MIN_BUY_IN, MIN_SELL_IN } from './constants.ts';
import type { Side } from './results.ts';
import { clear, clearingMode, priceFromTotals, type ClearingMode, type MathOrder } from './math/batchMath.ts';

/** An exact-input swap as the hook takes it. */
export interface SwapIntent {
  side: Side;
  amountIn: bigint;
  /** The least the swap accepts; omitted or 0 is a market order. */
  minOut?: bigint;
  /** Unix seconds after which a resting limit order is refunded. It sets timing only, never the price. */
  deadline?: number;
}

export interface Quote {
  /** The batch price, raw quote per raw base × 2^96, rounded down. */
  priceX96: bigint;
  /** The pool's mid price before the batch, in the same units. */
  midPriceX96: bigint;
  /** What the intent receives: base for a buy, quote for a sell; 0 when it is left out. */
  amountOut: bigint;
  /** Whether the batch fills the intent (a limit the batch price cannot meet leaves it out). */
  filled: boolean;
  mode: ClearingMode;
  /** |price − mid| · 10,000 / mid, rounded down. */
  impactBps: number;
  /** Below the hook's minimum order size, so the hook would not take it. */
  belowMinimum: boolean;
}

/**
 * What the clearing pays `intent` if it clears at `reserves` together with `extra`, the other
 * orders of the same batch. Runs the same math the clearing contract runs, so the result is the
 * on-chain fill to the last unit for that batch and those reserves.
 */
export function quoteFromState(
  reserves: { base: bigint; quote: bigint },
  intent: SwapIntent,
  extra: readonly MathOrder[] = [],
): Quote {
  const order: MathOrder = { isBuy: intent.side === 'buy', amountIn: intent.amountIn, minOut: intent.minOut ?? 0n };
  const orders = [...extra, order];
  const i = orders.length - 1;
  const c = clear(orders, reserves.base, reserves.quote, FEE_PIPS);
  const mid = priceFromTotals(0n, 0n, reserves.base, reserves.quote, FEE_PIPS);
  return {
    priceX96: c.priceX96,
    midPriceX96: mid,
    amountOut: c.amountOut[i],
    filled: c.active[i],
    mode: clearingMode(c.buyQuoteIn, c.sellBaseIn, reserves.base, reserves.quote, FEE_PIPS),
    impactBps: impactBps(c.priceX96, mid, reserves),
    belowMinimum: order.amountIn < (order.isBuy ? MIN_BUY_IN : MIN_SELL_IN),
  };
}

function impactBps(price: bigint, mid: bigint, reserves: { base: bigint; quote: bigint }): number {
  if (mid === 0n) {
    // Mid below one X96 unit: measure against the exact mid quote/base instead.
    const scaled = price * reserves.base;
    const exact = reserves.quote << 96n;
    return Number(((scaled > exact ? scaled - exact : exact - scaled) * 10_000n) / exact);
  }
  return Number(((price > mid ? price - mid : mid - price) * 10_000n) / mid);
}
