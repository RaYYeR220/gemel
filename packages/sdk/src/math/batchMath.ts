/**
 * Batch clearing, exactly as the clearing contract runs it: a line-for-line bigint port of
 * `contracts/src/libraries/BatchMath.sol`, held to the library bit for bit by the parity vectors
 * in `test/fixtures/batchmath-vectors.json`, which the library itself writes.
 *
 * Every batch clears at one uniform price against one x·y=k curve. Opposite flows net against each
 * other (coincidence of wants, no fee); only the net residual trades against the pool, at the same
 * price, with the fee on that residual. With B = quote in from buys, S = base in from sells, Rb/Rq
 * the reserves and γ = 1 − fee:
 *   net buy  (γ·B·Rb > Rq·S):    P = (Rq + γB) / (γ(Rb + S))
 *   net sell (γ·S·Rq > B·Rb):    P = γ(Rq + B) / (Rb + γS)
 *   otherwise:                   P = B / S, and the pool does not trade.
 * Buyers receive floor(amountIn / P) base and sellers floor(amountIn · P) quote, from the exact
 * rational P.
 *
 * Amounts, prices and totals are bigint throughout; JS numbers only count orders and index arrays.
 */

import { Q96 } from '../constants.ts';
import { mulDiv } from './fullMath.ts';

/** One order as the clearing math sees it. `minOut = 0` is a market order. */
export interface MathOrder {
  isBuy: boolean;
  amountIn: bigint;
  minOut: bigint;
}

/** The result of clearing one batch, field for field as the library returns it. */
export interface Clearing {
  /** Raw quote per raw base × 2^96, rounded down. */
  priceX96: bigint;
  active: boolean[];
  /** What each order receives; 0 for orders left out of the batch. */
  amountOut: bigint[];
  buyQuoteIn: bigint;
  sellBaseIn: bigint;
  /** Change in the pool's base reserve: sells in minus base paid to buyers. */
  ammBaseDelta: bigint;
  /** Change in the pool's quote reserve: buys in minus quote paid to sellers. */
  ammQuoteDelta: bigint;
}

/** Where a batch price sits: above the pool's ask, below its bid, or inside its spread (the pool does not trade). */
export type ClearingMode = 'netBuy' | 'netSell' | 'cow';

export type BatchMathErrorCode = 'EmptyBatch' | 'NoLiquidity' | 'FeeTooHigh' | 'AmountOverflow';

/** The library's custom errors; `code` is the Solidity error name. */
export class BatchMathError extends Error {
  readonly code: BatchMathErrorCode;

  constructor(code: BatchMathErrorCode) {
    super(code);
    this.name = 'BatchMathError';
    this.code = code;
  }
}

const PIPS = 1_000_000n;
const INDEX_MASK = 0xffffffffn;
const MAX_UINT24 = 0xffffff;
const MAX_UINT128 = (1n << 128n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;

/** Reserves and fee of the curve, fee as γ in pips (1e6 − feePips). */
interface Curve {
  rb: bigint;
  rq: bigint;
  g: bigint;
}

/**
 * Limit orders by side, each sorted by limit ascending and packed as (limit << 32 | index). Market
 * orders never leave the batch and are only totalled.
 */
interface Book {
  buys: bigint[];
  sells: bigint[];
  nb: number;
  ns: number;
  marketBuyIn: bigint;
  marketSellIn: bigint;
  limitBuyIn: bigint;
}

/** Distinct limits ascending; per level, the limit buys at or above it and the limit sells at or below it. */
interface Levels {
  price: bigint[];
  buyIn: bigint[];
  sellIn: bigint[];
  m: number;
}

/** The active set: market orders, limit buys `buys[bLo..nb)` and limit sells `sells[0..sHi)`, with quote in `b` and base in `s`. */
interface Active {
  bLo: number;
  sHi: number;
  b: bigint;
  s: bigint;
}

/**
 * The order's limit as an X96 price: the highest price a buy accepts (rounded down) or the lowest
 * price a sell accepts (rounded up). Market buys accept any price, market sells any price above zero.
 */
export function limitPriceX96(o: MathOrder): bigint {
  checkOrder(o);
  if (o.isBuy) {
    if (o.minOut === 0n) return MAX_UINT256;
    return (o.amountIn << 96n) / o.minOut;
  }
  if (o.minOut === 0n) return 0n;
  // Selling nothing can never pay a positive minOut.
  if (o.amountIn === 0n) return MAX_UINT256;
  const x = o.minOut << 96n;
  return x / o.amountIn + (x % o.amountIn === 0n ? 0n : 1n);
}

/**
 * Clears `orders` against the curve (`reserveBase`, `reserveQuote`, `feePips`, the pool fee in
 * millionths). Every active order fills in full at the batch price and its limit holds; market
 * orders are always active. Orders that cannot fill at the batch price are left out with amountOut 0.
 * Throws `BatchMathError` exactly where the library reverts, with the same error.
 */
export function clear(orders: readonly MathOrder[], reserveBase: bigint, reserveQuote: bigint, feePips: number): Clearing {
  checkAbi(orders, reserveBase, reserveQuote, feePips);
  const fee = BigInt(feePips);
  if (fee >= PIPS) throw new BatchMathError('FeeTooHigh');
  if (orders.length === 0) throw new BatchMathError('EmptyBatch');
  if (reserveBase === 0n || reserveQuote === 0n) throw new BatchMathError('NoLiquidity');
  if (reserveBase > MAX_UINT128 || reserveQuote > MAX_UINT128) throw new BatchMathError('AmountOverflow');
  const cv: Curve = { rb: reserveBase, rq: reserveQuote, g: PIPS - fee };

  const bk = _book(orders, cv);
  const a = _bracket(orders, bk, cv);
  const [num, den] = _dropPricedOut(orders, bk, a, cv);
  return _fill(orders, bk, a, num, den);
}

/**
 * The batch price, X96 rounded down as the library reports it, of an active set with `buyQuoteIn`
 * quote and `sellBaseIn` base in. With nothing to trade it is the curve's mid price.
 */
export function priceFromTotals(
  buyQuoteIn: bigint,
  sellBaseIn: bigint,
  reserveBase: bigint,
  reserveQuote: bigint,
  feePips: number,
): bigint {
  const cv = curveOf(buyQuoteIn, sellBaseIn, reserveBase, reserveQuote, feePips);
  const [num, den] = _price(buyQuoteIn, sellBaseIn, cv);
  return _x96(num, den)[0];
}

/** Which branch of the closed form prices an active set with these totals. An empty set is 'cow': the pool does not trade. */
export function clearingMode(
  buyQuoteIn: bigint,
  sellBaseIn: bigint,
  reserveBase: bigint,
  reserveQuote: bigint,
  feePips: number,
): ClearingMode {
  const { rb, rq, g } = curveOf(buyQuoteIn, sellBaseIn, reserveBase, reserveQuote, feePips);
  if (buyQuoteIn === 0n && sellBaseIn === 0n) return 'cow';
  if (_mulGt(g * buyQuoteIn, rb, PIPS * rq, sellBaseIn)) return 'netBuy';
  if (_mulGt(g * sellBaseIn, rq, PIPS * buyQuoteIn, rb)) return 'netSell';
  return 'cow';
}

// ------------------------------------------------------------------ the library, function by function

/** Splits the batch into market totals and per-side limit books sorted by limit, and checks the domain. */
function _book(orders: readonly MathOrder[], cv: Curve): Book {
  const n = orders.length;
  const bk: Book = { buys: [], sells: [], nb: 0, ns: 0, marketBuyIn: 0n, marketSellIn: 0n, limitBuyIn: 0n };
  let sellIn = 0n;
  for (let i = 0; i < n; ++i) {
    const o = orders[i];
    if (o.isBuy) {
      if (o.minOut === 0n) {
        bk.marketBuyIn += o.amountIn;
      } else {
        bk.limitBuyIn += o.amountIn;
        bk.buys[bk.nb++] = (limitPriceX96(o) << 32n) | BigInt(i);
      }
    } else {
      sellIn += o.amountIn;
      if (o.minOut === 0n) bk.marketSellIn += o.amountIn;
      // A sell of nothing with a positive minOut can never fill: it stays out of the book.
      else if (o.amountIn !== 0n) bk.sells[bk.ns++] = (limitPriceX96(o) << 32n) | BigInt(i);
    }
  }
  if (cv.rb + sellIn > MAX_UINT128 || cv.rq + bk.marketBuyIn + bk.limitBuyIn > MAX_UINT128) {
    throw new BatchMathError('AmountOverflow');
  }
  _sort(bk.buys, bk.nb);
  _sort(bk.sells, bk.ns);
  return bk;
}

/** Insertion sort of a[0..len), ascending. */
function _sort(a: bigint[], len: number): void {
  for (let i = 1; i < len; ++i) {
    const x = a[i];
    let j = i;
    for (; j > 0; --j) {
      const prev = a[j - 1];
      if (!(prev > x)) break;
      a[j] = prev;
    }
    a[j] = x;
  }
}

/** Merges both books into the distinct limit levels with their running totals. */
function _levels(orders: readonly MathOrder[], bk: Book): Levels {
  const lv: Levels = { price: [], buyIn: [], sellIn: [], m: 0 };
  let i = 0;
  let k = 0;
  let buyBelow = 0n;
  let sellAtOrBelow = 0n;
  while (i < bk.nb || k < bk.ns) {
    let l = i < bk.nb ? bk.buys[i] >> 32n : MAX_UINT256;
    if (k < bk.ns && bk.sells[k] >> 32n < l) l = bk.sells[k] >> 32n;
    lv.buyIn[lv.m] = bk.limitBuyIn - buyBelow;
    for (; i < bk.nb && bk.buys[i] >> 32n === l; ++i) {
      buyBelow += orders[indexOf(bk.buys[i])].amountIn;
    }
    for (; k < bk.ns && bk.sells[k] >> 32n === l; ++k) {
      sellAtOrBelow += orders[indexOf(bk.sells[k])].amountIn;
    }
    lv.sellIn[lv.m] = sellAtOrBelow;
    lv.price[lv.m++] = l;
  }
  return lv;
}

/**
 * Binary search for the highest level L with h(L) ≥ L, then the active set of the open interval
 * just above it: buys with limit > L and sells with limit ≤ L. With no such level: every buy and
 * only market sells.
 */
function _bracket(orders: readonly MathOrder[], bk: Book, cv: Curve): Active {
  const lv = _levels(orders, bk);
  let lo = 0;
  let hi = lv.m;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const [num, den] = _price(bk.marketBuyIn + lv.buyIn[mid - 1], bk.marketSellIn + lv.sellIn[mid - 1], cv);
    const [pDown] = _x96(num, den);
    if (pDown >= lv.price[mid - 1]) lo = mid;
    else hi = mid - 1;
  }
  const a: Active = {
    bLo: 0,
    sHi: 0,
    b: bk.marketBuyIn + (lo < lv.m ? lv.buyIn[lo] : 0n),
    s: bk.marketSellIn + (lo > 0 ? lv.sellIn[lo - 1] : 0n),
  };
  if (lo > 0) {
    const l = lv.price[lo - 1];
    while (a.bLo < bk.nb && bk.buys[a.bLo] >> 32n <= l) ++a.bLo;
    while (a.sHi < bk.ns && bk.sells[a.sHi] >> 32n <= l) ++a.sHi;
  }
  return a;
}

/**
 * Drops the most marginal priced-out level and recomputes, until every active limit holds. Returns
 * the exact price num/den of the final set. Limits are checked against the X96 price rounded
 * against the trader (up for buys, down for sells).
 */
function _dropPricedOut(orders: readonly MathOrder[], bk: Book, a: Active, cv: Curve): [bigint, bigint] {
  for (;;) {
    const [num, den] = _price(a.b, a.s, cv);
    const [pDown, pUp] = _x96(num, den);
    // Active buy limits all sit above active sell limits, so at most one side is priced out.
    if (a.bLo < bk.nb && bk.buys[a.bLo] >> 32n < pUp) {
      const l = bk.buys[a.bLo] >> 32n;
      do {
        a.b -= orders[indexOf(bk.buys[a.bLo])].amountIn;
        ++a.bLo;
      } while (a.bLo < bk.nb && bk.buys[a.bLo] >> 32n === l);
    } else if (a.sHi > 0 && bk.sells[a.sHi - 1] >> 32n > pDown) {
      const l = bk.sells[a.sHi - 1] >> 32n;
      do {
        --a.sHi;
        a.s -= orders[indexOf(bk.sells[a.sHi])].amountIn;
      } while (a.sHi > 0 && bk.sells[a.sHi - 1] >> 32n === l);
    } else {
      return [num, den];
    }
  }
}

/** The exact batch price num/den (quote per base) for totals b, s. With nothing to trade it is the curve's mid price. */
function _price(b: bigint, s: bigint, cv: Curve): [bigint, bigint] {
  const { rb, rq, g } = cv;
  if (b === 0n && s === 0n) return [rq, rb];
  const gb = g * b;
  const pq = PIPS * rq;
  // Net buy: the coincidence price B/S sits above the pool's ask Rq/(γRb).
  if (_mulGt(gb, rb, pq, s)) return [pq + gb, g * (rb + s)];
  const gs = g * s;
  // Net sell: B/S sits below the pool's bid γRq/Rb.
  if (_mulGt(gs, rq, PIPS * b, rb)) return [g * (rq + b), PIPS * rb + gs];
  // Inside the pool's spread: buys and sells match each other, the pool does not trade.
  return [b, s];
}

/** floor and ceil of num/den × 2^96. */
function _x96(num: bigint, den: bigint): [bigint, bigint] {
  const shifted = num << 96n;
  const down = shifted / den;
  return [down, shifted % den === 0n ? down : down + 1n];
}

/** Marks the active set and pays it at the exact price num/den. Payouts are floors, so rounding dust stays in the pool. */
function _fill(orders: readonly MathOrder[], bk: Book, a: Active, num: bigint, den: bigint): Clearing {
  const n = orders.length;
  const [priceX96] = _x96(num, den);
  const active = new Array<boolean>(n).fill(false);
  const amountOut = new Array<bigint>(n).fill(0n);
  for (let i = a.bLo; i < bk.nb; ++i) {
    active[indexOf(bk.buys[i])] = true;
  }
  for (let i = 0; i < a.sHi; ++i) {
    active[indexOf(bk.sells[i])] = true;
  }

  let baseOut = 0n;
  let quoteOut = 0n;
  for (let i = 0; i < n; ++i) {
    const o = orders[i];
    if (o.minOut === 0n) active[i] = true;
    else if (!active[i]) continue;
    let out: bigint;
    if (o.isBuy) {
      out = mulDiv(o.amountIn, den, num);
      baseOut += out;
    } else {
      out = mulDiv(o.amountIn, num, den);
      quoteOut += out;
    }
    // The library's uint128 cast, lossless inside the domain `_book` checks.
    amountOut[i] = BigInt.asUintN(128, out);
  }

  return {
    priceX96,
    active,
    amountOut,
    buyQuoteIn: BigInt.asUintN(128, a.b),
    sellBaseIn: BigInt.asUintN(128, a.s),
    ammBaseDelta: a.s - baseOut,
    ammQuoteDelta: a.b - quoteOut,
  };
}

/** a·b > c·d over the full products. */
function _mulGt(a: bigint, b: bigint, c: bigint, d: bigint): boolean {
  return a * b > c * d;
}

// ------------------------------------------------------------------ input checks

function indexOf(packed: bigint): number {
  return Number(packed & INDEX_MASK);
}

/** Rejects what the contract's ABI types cannot carry: these inputs could never reach the library. */
function checkAbi(orders: readonly MathOrder[], reserveBase: bigint, reserveQuote: bigint, feePips: number): void {
  if (!Number.isInteger(feePips) || feePips < 0 || feePips > MAX_UINT24) throw new RangeError(`feePips is not a uint24: ${feePips}`);
  checkUint(reserveBase, MAX_UINT256, 'reserveBase');
  checkUint(reserveQuote, MAX_UINT256, 'reserveQuote');
  for (const o of orders) checkOrder(o);
}

function checkOrder(o: MathOrder): void {
  checkUint(o.amountIn, MAX_UINT128, 'amountIn');
  checkUint(o.minOut, MAX_UINT128, 'minOut');
}

function checkUint(x: bigint, max: bigint, what: string): void {
  if (typeof x !== 'bigint' || x < 0n || x > max) throw new RangeError(`${what} out of range: ${String(x)}`);
}

/** The curve for `priceFromTotals` and `clearingMode`, under the same checks `clear` applies. */
function curveOf(b: bigint, s: bigint, reserveBase: bigint, reserveQuote: bigint, feePips: number): Curve {
  checkAbi([], reserveBase, reserveQuote, feePips);
  checkUint(b, MAX_UINT128, 'buyQuoteIn');
  checkUint(s, MAX_UINT128, 'sellBaseIn');
  const fee = BigInt(feePips);
  if (fee >= PIPS) throw new BatchMathError('FeeTooHigh');
  if (reserveBase === 0n || reserveQuote === 0n) throw new BatchMathError('NoLiquidity');
  if (reserveBase > MAX_UINT128 || reserveQuote > MAX_UINT128) throw new BatchMathError('AmountOverflow');
  if (reserveBase + s > MAX_UINT128 || reserveQuote + b > MAX_UINT128) throw new BatchMathError('AmountOverflow');
  return { rb: reserveBase, rq: reserveQuote, g: PIPS - fee };
}
