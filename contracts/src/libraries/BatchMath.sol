// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";

/// One order as the clearing math sees it. A buy pays quote (USDC) and receives base (gETH);
/// a sell pays base and receives quote. `minOut = 0` is a market order.
struct MathOrder {
    bool isBuy;
    uint128 amountIn;
    uint128 minOut;
}

/// Result of clearing one batch.
struct Clearing {
    /// The batch price, raw quote per raw base × 2^96, rounded down. Every order trades at the
    /// same exact price; this is that price to X96 precision.
    uint256 priceX96;
    bool[] active;
    /// What each order receives; 0 for orders left out of the batch.
    uint128[] amountOut;
    /// Quote paid in by the batch's active buys.
    uint128 buyQuoteIn;
    /// Base paid in by the batch's active sells.
    uint128 sellBaseIn;
    /// Change in the pool's base reserve: sells in minus base paid to buyers.
    int256 ammBaseDelta;
    /// Change in the pool's quote reserve: buys in minus quote paid to sellers.
    int256 ammQuoteDelta;
}

/// @title BatchMath
/// @notice Clears a batch of orders from both chains at one uniform price against one x·y=k
/// curve. Opposite flows net against each other (coincidence of wants, no fee); only the net
/// residual trades against the pool, at the same price, with the fee on that residual.
///
/// With B = quote in from buys, S = base in from sells, Rb/Rq the reserves and γ = 1 − fee,
/// the price P (quote per base) that makes the pool's average execution price on the residual
/// equal to P is:
///   net buy  (γ·B·Rb > Rq·S):    P = (Rq + γB) / (γ(Rb + S))
///   net sell (γ·S·Rq > B·Rb):    P = γ(Rq + B) / (Rb + γS)
///   otherwise:                   P = B / S, and the pool does not trade.
/// Buyers receive floor(amountIn / P) base and sellers floor(amountIn · P) quote, computed from
/// the exact rational P, so no one is paid more than the ideal and rounding dust stays in the pool.
///
/// Domain: each asset's reserve plus all inputs of that asset must fit in uint128 (true of any
/// token whose supply fits in uint128). Inside it nothing overflows; outside it `clear` reverts.
library BatchMath {
    error EmptyBatch();
    error NoLiquidity();
    error FeeTooHigh();
    error AmountOverflow();

    uint256 internal constant Q96 = 1 << 96;
    uint256 private constant PIPS = 1_000_000;
    uint256 private constant INDEX_MASK = 0xffffffff;

    /// Reserves and fee of the curve, fee as γ in pips (1e6 − feePips).
    struct Curve {
        uint256 rb;
        uint256 rq;
        uint256 g;
    }

    /// Limit orders by side, each sorted by limit ascending and packed as (limit << 32 | index).
    /// A limit order's limit is below 2^224, so the packing is lossless. Market orders never
    /// leave the batch and are only totalled.
    struct Book {
        uint256[] buys;
        uint256[] sells;
        uint256 nb;
        uint256 ns;
        uint256 marketBuyIn;
        uint256 marketSellIn;
        uint256 limitBuyIn;
    }

    /// Distinct limits ascending; per level, the limit buys at or above it and the limit sells at
    /// or below it (the limit orders willing to trade at that price).
    struct Levels {
        uint256[] price;
        uint256[] buyIn;
        uint256[] sellIn;
        uint256 m;
    }

    /// The active set: market orders, limit buys `buys[bLo..nb)` and limit sells `sells[0..sHi)`,
    /// with quote in `b` and base in `s`.
    struct Active {
        uint256 bLo;
        uint256 sHi;
        uint256 b;
        uint256 s;
    }

    /// @notice The order's limit as an X96 price: the highest price a buy accepts (rounded down)
    /// or the lowest price a sell accepts (rounded up). Market buys accept any price, market
    /// sells any price above zero.
    function limitPriceX96(MathOrder memory o) internal pure returns (uint256) {
        // Amounts are below 2^128, so shifting one by 96 bits cannot overflow.
        if (o.isBuy) {
            if (o.minOut == 0) return type(uint256).max;
            return (uint256(o.amountIn) << 96) / o.minOut;
        }
        if (o.minOut == 0) return 0;
        // Selling nothing can never pay a positive minOut.
        if (o.amountIn == 0) return type(uint256).max;
        uint256 x = uint256(o.minOut) << 96;
        unchecked {
            return x / o.amountIn + (x % o.amountIn == 0 ? 0 : 1);
        }
    }

    /// @notice Clears `orders` against the curve (`reserveBase`, `reserveQuote`, `feePips`, the pool
    /// fee in millionths, below 1e6). Every active order fills in full at the batch price and its
    /// limit holds; market orders are always active. Orders that cannot fill at the batch price are
    /// left out with amountOut 0.
    ///
    /// Active set: write h(P) for the clearing price of every order willing to trade at P (buys
    /// with limit ≥ P, sells with limit ≤ P). h is non-increasing in P, so a binary search over
    /// the sorted distinct limits finds the level where h(L) ≥ L flips, and the price comes from
    /// the orders active on the open interval just above that level. Orders are indivisible, so
    /// the marginal level can still be priced out: the most marginal priced-out level (lowest
    /// buy limit or highest sell limit) is then dropped and the price recomputed, until every
    /// active limit holds. The final price is always the closed form of the final active set,
    /// which keeps the pool on its curve.
    ///
    /// Cost: the search is O(n log n): each bracket step is O(1) from per-level totals, and each
    /// drop round removes at least one order by moving a pointer, so all drops together are O(n).
    /// The one-time insertion sort of the books is O(n²) in the worst case, which is cheaper than
    /// an O(n log n) sort for the n ≤ 32 orders a batch holds.
    function clear(MathOrder[] memory orders, uint256 reserveBase, uint256 reserveQuote, uint24 feePips)
        internal
        pure
        returns (Clearing memory c)
    {
        if (feePips >= PIPS) revert FeeTooHigh();
        if (orders.length == 0) revert EmptyBatch();
        if (reserveBase == 0 || reserveQuote == 0) revert NoLiquidity();
        if (reserveBase > type(uint128).max || reserveQuote > type(uint128).max) revert AmountOverflow();
        Curve memory cv = Curve({rb: reserveBase, rq: reserveQuote, g: PIPS - feePips});

        Book memory bk = _book(orders, cv);
        Active memory a = _bracket(orders, bk, cv);
        (uint256 num, uint256 den) = _dropPricedOut(orders, bk, a, cv);
        _fill(c, orders, bk, a, num, den);
    }

    /// Splits the batch into market totals and per-side limit books sorted by limit, and checks
    /// the domain. Indexes are packed in 32 bits; a batch that large could not fit in memory.
    function _book(MathOrder[] memory orders, Curve memory cv) private pure returns (Book memory bk) {
        uint256 n = orders.length;
        bk.buys = new uint256[](n);
        bk.sells = new uint256[](n);
        uint256 sellIn = 0;
        for (uint256 i; i < n; ++i) {
            MathOrder memory o = orders[i];
            if (o.isBuy) {
                if (o.minOut == 0) {
                    bk.marketBuyIn += o.amountIn;
                } else {
                    bk.limitBuyIn += o.amountIn;
                    bk.buys[bk.nb++] = (limitPriceX96(o) << 32) | i;
                }
            } else {
                sellIn += o.amountIn;
                if (o.minOut == 0) bk.marketSellIn += o.amountIn;
                // A sell of nothing with a positive minOut can never fill: it stays out of the book.
                else if (o.amountIn != 0) bk.sells[bk.ns++] = (limitPriceX96(o) << 32) | i;
            }
        }
        // `_price` and `_x96` run unchecked and rely on this guard: with every input of the batch counted, rb + s
        // and rq + b stay below 2^128 for any active subset, which keeps all their terms below 2^150.
        if (cv.rb + sellIn > type(uint128).max || cv.rq + bk.marketBuyIn + bk.limitBuyIn > type(uint128).max) {
            revert AmountOverflow();
        }
        _sort(bk.buys, bk.nb);
        _sort(bk.sells, bk.ns);
    }

    /// Insertion sort of a[0..len), ascending. Books hold at most a few dozen orders. Every index
    /// touched is below len ≤ a.length, so elements are read and written without bounds checks.
    function _sort(uint256[] memory a, uint256 len) private pure {
        assembly ("memory-safe") {
            let data := add(a, 0x20)
            for { let i := 1 } lt(i, len) { i := add(i, 1) } {
                let x := mload(add(data, shl(5, i)))
                let j := i
                for {} gt(j, 0) { j := sub(j, 1) } {
                    let prev := mload(add(data, shl(5, sub(j, 1))))
                    if iszero(gt(prev, x)) { break }
                    mstore(add(data, shl(5, j)), prev)
                }
                mstore(add(data, shl(5, j)), x)
            }
        }
    }

    /// Merges both books into the distinct limit levels with their running totals.
    function _levels(MathOrder[] memory orders, Book memory bk) private pure returns (Levels memory lv) {
        uint256 cap = bk.nb + bk.ns;
        lv.price = new uint256[](cap);
        lv.buyIn = new uint256[](cap);
        lv.sellIn = new uint256[](cap);
        uint256 i = 0;
        uint256 k = 0;
        uint256 buyBelow = 0;
        uint256 sellAtOrBelow = 0;
        // Counters stay below the book sizes and the running sums below the batch totals.
        unchecked {
            while (i < bk.nb || k < bk.ns) {
                uint256 l = i < bk.nb ? bk.buys[i] >> 32 : type(uint256).max;
                if (k < bk.ns && bk.sells[k] >> 32 < l) l = bk.sells[k] >> 32;
                lv.buyIn[lv.m] = bk.limitBuyIn - buyBelow;
                for (; i < bk.nb && bk.buys[i] >> 32 == l; ++i) {
                    buyBelow += orders[bk.buys[i] & INDEX_MASK].amountIn;
                }
                for (; k < bk.ns && bk.sells[k] >> 32 == l; ++k) {
                    sellAtOrBelow += orders[bk.sells[k] & INDEX_MASK].amountIn;
                }
                lv.sellIn[lv.m] = sellAtOrBelow;
                lv.price[lv.m++] = l;
            }
        }
    }

    /// Binary search for the highest level L with h(L) ≥ L, then the active set of the open
    /// interval just above it: buys with limit > L and sells with limit ≤ L. With no such level:
    /// every buy and only market sells.
    function _bracket(MathOrder[] memory orders, Book memory bk, Curve memory cv)
        private
        pure
        returns (Active memory a)
    {
        Levels memory lv = _levels(orders, bk);
        uint256 lo = 0;
        uint256 hi = lv.m;
        // Indexes stay within [0, m] and totals below the batch totals.
        unchecked {
            while (lo < hi) {
                uint256 mid = (lo + hi + 1) >> 1;
                (uint256 num, uint256 den) =
                    _price(bk.marketBuyIn + lv.buyIn[mid - 1], bk.marketSellIn + lv.sellIn[mid - 1], cv);
                (uint256 pDown,) = _x96(num, den);
                if (pDown >= lv.price[mid - 1]) lo = mid;
                else hi = mid - 1;
            }
            a.b = bk.marketBuyIn + (lo < lv.m ? lv.buyIn[lo] : 0);
            a.s = bk.marketSellIn + (lo > 0 ? lv.sellIn[lo - 1] : 0);
            if (lo > 0) {
                uint256 l = lv.price[lo - 1];
                while (a.bLo < bk.nb && bk.buys[a.bLo] >> 32 <= l) ++a.bLo;
                while (a.sHi < bk.ns && bk.sells[a.sHi] >> 32 <= l) ++a.sHi;
            }
        }
    }

    /// Drops the most marginal priced-out level and recomputes, until every active limit holds.
    /// Returns the exact price num/den of the final set. Limits are checked against the X96 price
    /// rounded against the trader (up for buys, down for sells), which implies amountOut ≥ minOut
    /// at the exact price. Market orders are never priced out, so they are never dropped.
    function _dropPricedOut(MathOrder[] memory orders, Book memory bk, Active memory a, Curve memory cv)
        private
        pure
        returns (uint256 num, uint256 den)
    {
        // Pointers stay within the books and each total only loses amounts it contains.
        unchecked {
            while (true) {
                (num, den) = _price(a.b, a.s, cv);
                (uint256 pDown, uint256 pUp) = _x96(num, den);
                // Active buy limits all sit above active sell limits, so at most one side is priced out.
                if (a.bLo < bk.nb && bk.buys[a.bLo] >> 32 < pUp) {
                    uint256 l = bk.buys[a.bLo] >> 32;
                    do {
                        a.b -= orders[bk.buys[a.bLo] & INDEX_MASK].amountIn;
                        ++a.bLo;
                    } while (a.bLo < bk.nb && bk.buys[a.bLo] >> 32 == l);
                } else if (a.sHi > 0 && bk.sells[a.sHi - 1] >> 32 > pDown) {
                    uint256 l = bk.sells[a.sHi - 1] >> 32;
                    do {
                        --a.sHi;
                        a.s -= orders[bk.sells[a.sHi] & INDEX_MASK].amountIn;
                    } while (a.sHi > 0 && bk.sells[a.sHi - 1] >> 32 == l);
                } else {
                    return (num, den);
                }
            }
        }
    }

    /// The exact batch price num/den (quote per base) for totals b, s. With nothing to trade it is
    /// the curve's mid price. Inside the domain rb + s and rq + b are below 2^128 and g, PIPS below
    /// 2^20, so every term here, num and den included, is below 2^150.
    function _price(uint256 b, uint256 s, Curve memory cv) private pure returns (uint256 num, uint256 den) {
        uint256 rb = cv.rb;
        uint256 rq = cv.rq;
        uint256 g = cv.g;
        if (b == 0 && s == 0) return (rq, rb);
        unchecked {
            uint256 gb = g * b;
            uint256 pq = PIPS * rq;
            // Net buy: the coincidence price B/S sits above the pool's ask Rq/(γRb).
            if (_mulGt(gb, rb, pq, s)) return (pq + gb, g * (rb + s));
            uint256 gs = g * s;
            // Net sell: B/S sits below the pool's bid γRq/Rb.
            if (_mulGt(gs, rq, PIPS * b, rb)) return (g * (rq + b), PIPS * rb + gs);
        }
        // Inside the pool's spread: buys and sells match each other, the pool does not trade.
        // Reaching here means b > 0 and s > 0.
        return (b, s);
    }

    /// floor and ceil of num/den × 2^96. num < 2^150 (see `_price`), so the shift cannot overflow.
    function _x96(uint256 num, uint256 den) private pure returns (uint256 down, uint256 up) {
        uint256 shifted = num << 96;
        down = shifted / den;
        unchecked {
            up = shifted % den == 0 ? down : down + 1;
        }
    }

    /// Marks the active set and pays it at the exact price num/den. Payouts are floors, so
    /// Σ base out ≤ B/P and Σ quote out ≤ S·P: the pool ends at or above its ideal reserves on both
    /// sides and k never decreases. Those ideals are < Rb + S and < Rq + B, so every payout, and
    /// B and S themselves, fit in uint128 inside the domain.
    function _fill(
        Clearing memory c,
        MathOrder[] memory orders,
        Book memory bk,
        Active memory a,
        uint256 num,
        uint256 den
    ) private pure {
        uint256 n = orders.length;
        (c.priceX96,) = _x96(num, den);
        c.active = new bool[](n);
        c.amountOut = new uint128[](n);
        for (uint256 i = a.bLo; i < bk.nb; ++i) {
            c.active[bk.buys[i] & INDEX_MASK] = true;
        }
        for (uint256 i; i < a.sHi; ++i) {
            c.active[bk.sells[i] & INDEX_MASK] = true;
        }

        uint256 baseOut = 0;
        uint256 quoteOut = 0;
        for (uint256 i; i < n; ++i) {
            MathOrder memory o = orders[i];
            if (o.minOut == 0) c.active[i] = true;
            else if (!c.active[i]) continue;
            uint256 out;
            if (o.isBuy) {
                out = FullMath.mulDiv(o.amountIn, den, num);
                baseOut += out;
            } else {
                out = FullMath.mulDiv(o.amountIn, num, den);
                quoteOut += out;
            }
            // casting to 'uint128' is safe because a payout is below Rb + S or Rq + B (see above)
            // forge-lint: disable-next-line(unsafe-typecast)
            c.amountOut[i] = uint128(out);
        }

        // Casting is safe because b, s and both payout totals are below 2^128 inside the domain,
        // which `_book` checks.
        // forge-lint: disable-start(unsafe-typecast)
        c.buyQuoteIn = uint128(a.b);
        c.sellBaseIn = uint128(a.s);
        c.ammBaseDelta = int256(a.s) - int256(baseOut);
        c.ammQuoteDelta = int256(a.b) - int256(quoteOut);
        // forge-lint: disable-end(unsafe-typecast)
    }

    /// a·b > c·d over full 512-bit products.
    function _mulGt(uint256 a, uint256 b, uint256 c, uint256 d) private pure returns (bool r) {
        assembly ("memory-safe") {
            let lo1 := mul(a, b)
            let mm1 := mulmod(a, b, not(0))
            let hi1 := sub(sub(mm1, lo1), lt(mm1, lo1))
            let lo2 := mul(c, d)
            let mm2 := mulmod(c, d, not(0))
            let hi2 := sub(sub(mm2, lo2), lt(mm2, lo2))
            r := or(gt(hi1, hi2), and(eq(hi1, hi2), gt(lo1, lo2)))
        }
    }
}
