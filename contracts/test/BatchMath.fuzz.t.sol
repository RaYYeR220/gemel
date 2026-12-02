// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test} from "forge-std/Test.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {BatchMath, MathOrder, Clearing} from "../src/libraries/BatchMath.sol";
import {BatchMathHarness} from "./BatchMath.t.sol";

contract BatchMathFuzzTest is Test {
    uint256 internal constant Q96 = 1 << 96;
    uint256 internal constant PIPS = 1_000_000;
    uint256 internal constant MAX128 = type(uint128).max;

    BatchMathHarness internal harness;

    struct Case {
        MathOrder[] orders;
        uint256 rb;
        uint256 rq;
        uint24 fee;
        Clearing c;
    }

    function setUp() public {
        harness = new BatchMathHarness();
    }

    // ---------------------------------------------------------------- properties

    function testFuzz_noActiveLimitViolated(uint256 seed, uint8 n, uint256 rbRaw, uint256 rqRaw, uint256 feeRaw)
        public
        pure
    {
        Case memory k = _case(seed, n, rbRaw, rqRaw, feeRaw);
        _assertLimits(k);
    }

    function testFuzz_uniformPrice(uint256 seed, uint8 n, uint256 rbRaw, uint256 rqRaw, uint256 feeRaw) public pure {
        Case memory k = _case(seed, n, rbRaw, rqRaw, feeRaw);
        _assertUniform(k);
    }

    function testFuzz_conservation(uint256 seed, uint8 n, uint256 rbRaw, uint256 rqRaw, uint256 feeRaw) public pure {
        Case memory k = _case(seed, n, rbRaw, rqRaw, feeRaw);
        _assertConservation(k);
    }

    function testFuzz_kNonDecreasing(uint256 seed, uint8 n, uint256 rbRaw, uint256 rqRaw, uint256 feeRaw) public pure {
        Case memory k = _case(seed, n, rbRaw, rqRaw, feeRaw);
        _assertK(k);
    }

    function testFuzz_marketOrdersAlwaysActive(uint256 seed, uint8 n, uint256 rbRaw, uint256 rqRaw, uint256 feeRaw)
        public
        pure
    {
        Case memory k = _case(seed, n, rbRaw, rqRaw, feeRaw);
        _assertMarketsActive(k);
    }

    /// When every order's limit already holds at the closed-form price of the whole batch, the
    /// whole batch fills: nothing is dropped that did not need to be. (A buy whose limit equals
    /// that price exactly, when the price is exact in X96, sits on the bracket level itself and
    /// is not covered here.)
    function testFuzz_wholeBatchClears_whenEveryLimitHolds(
        uint256 seed,
        uint8 n,
        uint256 rbRaw,
        uint256 rqRaw,
        uint256 feeRaw
    ) public pure {
        Case memory k = _case(seed, n, rbRaw, rqRaw, feeRaw);
        if (!_everyLimitHoldsAtWholeBatchPrice(k)) return;
        for (uint256 i; i < k.orders.length; ++i) {
            assertTrue(k.c.active[i], "order left out of a batch that clears whole");
        }
    }

    /// Reserves anywhere in [1, 2^127] on both sides, so the price spans far past 1e-12..1e12 quote
    /// per base in either unit; amounts up to 2^127 while each asset's reserve plus inputs stays
    /// within uint128. The only revert is EmptyBatch, and every invariant still holds.
    function testFuzz_noOverflow_extremeDecimals(uint256 seed, uint8 nRaw, uint256 rbRaw, uint256 rqRaw, uint256 feeRaw)
        public
        view
    {
        Case memory k;
        uint256 n = _bound(nRaw, 0, 16);
        k.rb = _logBound(rbRaw, 1, 1 << 127);
        k.rq = _logBound(rqRaw, 1, 1 << 127);
        k.fee = uint24(_bound(feeRaw, 0, 100_000));
        k.orders = _extremeOrders(seed, n, k.rb, k.rq);

        try harness.clear(k.orders, k.rb, k.rq, k.fee) returns (Clearing memory c) {
            assertGt(n, 0);
            k.c = c;
            _assertLimits(k);
            _assertUniform(k);
            _assertMarketsActive(k);
            _assertConservation(k);
            _assertK(k);
        } catch (bytes memory err) {
            assertEq(n, 0, "reverted on a non-empty batch");
            assertEq(bytes4(err), BatchMath.EmptyBatch.selector);
        }
    }

    // ---------------------------------------------------------------- assertions

    function _assertLimits(Case memory k) internal pure {
        for (uint256 i; i < k.orders.length; ++i) {
            if (k.c.active[i]) assertGe(k.c.amountOut[i], k.orders[i].minOut, "limit violated");
            else assertEq(k.c.amountOut[i], 0, "inactive order paid");
        }
    }

    /// Every active order trades at one exact price P with priceX96 = floor(P·2^96): buyers get
    /// floor(in/P) and sellers floor(in·P), so each payout sits between its value at priceX96 and
    /// at priceX96 + 1.
    function _assertUniform(Case memory k) internal pure {
        uint256 p = k.c.priceX96;
        for (uint256 i; i < k.orders.length; ++i) {
            if (!k.c.active[i]) continue;
            uint256 amountIn = k.orders[i].amountIn;
            uint256 out = k.c.amountOut[i];
            if (k.orders[i].isBuy) {
                if (p > 0) assertLe(out, FullMath.mulDiv(amountIn, Q96, p), "buyer above price");
                assertGe(out, FullMath.mulDiv(amountIn, Q96, p + 1), "buyer below price");
            } else {
                assertGe(out, FullMath.mulDiv(amountIn, p, Q96), "seller below price");
                assertLe(out, FullMath.mulDiv(amountIn, p + 1, Q96), "seller above price");
            }
        }
    }

    /// The pool's reserve change is exactly what traders paid in minus what they got out, and the
    /// pool never pays out more than its own curve would for what it took in.
    function _assertConservation(Case memory k) internal pure {
        uint256 baseIn;
        uint256 quoteIn;
        uint256 baseOut;
        uint256 quoteOut;
        for (uint256 i; i < k.orders.length; ++i) {
            if (!k.c.active[i]) continue;
            if (k.orders[i].isBuy) {
                quoteIn += k.orders[i].amountIn;
                baseOut += k.c.amountOut[i];
            } else {
                baseIn += k.orders[i].amountIn;
                quoteOut += k.c.amountOut[i];
            }
        }
        assertEq(k.c.buyQuoteIn, quoteIn);
        assertEq(k.c.sellBaseIn, baseIn);
        assertEq(int256(k.rb) + k.c.ammBaseDelta, int256(k.rb + baseIn) - int256(baseOut));
        assertEq(int256(k.rq) + k.c.ammQuoteDelta, int256(k.rq + quoteIn) - int256(quoteOut));
        assertGt(int256(k.rb) + k.c.ammBaseDelta, 0);
        assertGt(int256(k.rq) + k.c.ammQuoteDelta, 0);

        int256 db = k.c.ammBaseDelta;
        int256 dq = k.c.ammQuoteDelta;
        if (db < 0) {
            assertGt(dq, 0, "pool paid base for nothing");
            assertLe(uint256(-db), _curveOut(uint256(dq), k.rq, k.rb, k.fee), "base out beyond curve");
        }
        if (dq < 0) {
            assertGt(db, 0, "pool paid quote for nothing");
            assertLe(uint256(-dq), _curveOut(uint256(db), k.rb, k.rq, k.fee), "quote out beyond curve");
        }
        _assertPoolPaysItsCurve(k);
    }

    /// The pool pays at least what its curve gives for its net intake, so a price tilted toward
    /// the pool fails. Every payout is a floor, so each active order leaves under one unit in the
    /// pool: on the intake side that dust is discounted (it is not part of the trade the price
    /// was solved for), and on the payout side it is allowed for.
    function _assertPoolPaysItsCurve(Case memory k) internal pure {
        uint256 nActive;
        for (uint256 i; i < k.orders.length; ++i) {
            if (k.c.active[i]) ++nActive;
        }
        int256 db = k.c.ammBaseDelta;
        int256 dq = k.c.ammQuoteDelta;
        uint256 baseIntake = db > 0 ? _sub0(uint256(db), nActive) : 0;
        uint256 quoteIntake = dq > 0 ? _sub0(uint256(dq), nActive) : 0;
        uint256 basePaid = db < 0 ? uint256(-db) : 0;
        uint256 quotePaid = dq < 0 ? uint256(-dq) : 0;
        assertGe(
            basePaid + nActive + 1, _curveOut(quoteIntake, k.rq, k.rb, k.fee), "pool pays less base than its curve"
        );
        assertGe(
            quotePaid + nActive + 1, _curveOut(baseIntake, k.rb, k.rq, k.fee), "pool pays less quote than its curve"
        );
    }

    function _assertK(Case memory k) internal pure {
        // Both new reserves are below 2^128 inside the domain, so the products fit.
        uint256 rb2 = uint256(int256(k.rb) + k.c.ammBaseDelta);
        uint256 rq2 = uint256(int256(k.rq) + k.c.ammQuoteDelta);
        assertGe(rb2 * rq2, k.rb * k.rq, "k decreased");
    }

    function _assertMarketsActive(Case memory k) internal pure {
        for (uint256 i; i < k.orders.length; ++i) {
            if (k.orders[i].minOut == 0) assertTrue(k.c.active[i], "market order left out");
        }
    }

    // ---------------------------------------------------------------- generators

    /// Reserves in [1e15, 1e24] base × [1e6, 1e14] quote, 1..16 orders, fee 0..10%.
    function _case(uint256 seed, uint8 n, uint256 rbRaw, uint256 rqRaw, uint256 feeRaw)
        internal
        pure
        returns (Case memory k)
    {
        k.rb = _logBound(rbRaw, 1e15, 1e24);
        k.rq = _logBound(rqRaw, 1e6, 1e14);
        k.fee = uint24(_bound(feeRaw, 0, 100_000));
        k.orders = _orders(seed, _bound(n, 1, 16), k.rb, k.rq);
        k.c = BatchMath.clear(k.orders, k.rb, k.rq, k.fee);
    }

    /// Random sides; amounts up to twice the reserve being paid in, spread over 24 binary
    /// magnitudes below that; one in four is a market order, the rest have limits between 1/4×
    /// and 4× mid, a third of them within ±5% of mid so marginal levels collide often.
    function _orders(uint256 seed, uint256 n, uint256 rb, uint256 rq) internal pure returns (MathOrder[] memory o) {
        o = new MathOrder[](n);
        uint256 mid = FullMath.mulDiv(rq, Q96, rb);
        for (uint256 i; i < n; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            bool isBuy = r & 1 == 1;
            uint256 cap = (2 * (isBuy ? rq : rb)) >> ((r >> 8) % 24);
            uint256 amountIn = 1 + ((r >> 16) % (cap == 0 ? 1 : cap));
            o[i] = MathOrder({isBuy: isBuy, amountIn: uint128(amountIn), minOut: _minOut(r, isBuy, amountIn, mid)});
        }
    }

    /// Like `_orders`, but amounts reach 2^127 and are capped only by each asset's room in uint128.
    function _extremeOrders(uint256 seed, uint256 n, uint256 rb, uint256 rq)
        internal
        pure
        returns (MathOrder[] memory o)
    {
        o = new MathOrder[](n);
        uint256 mid = FullMath.mulDiv(rq, Q96, rb);
        uint256 roomBase = MAX128 - rb;
        uint256 roomQuote = MAX128 - rq;
        for (uint256 i; i < n; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            bool isBuy = r & 1 == 1;
            uint256 room = isBuy ? roomQuote : roomBase;
            uint256 cap = (room < 1 << 127 ? room : 1 << 127) >> ((r >> 8) % 128);
            uint256 amountIn = cap == 0 ? 0 : 1 + ((r >> 16) % cap);
            if (isBuy) roomQuote -= amountIn;
            else roomBase -= amountIn;
            o[i] = MathOrder({isBuy: isBuy, amountIn: uint128(amountIn), minOut: _minOut(r, isBuy, amountIn, mid)});
        }
    }

    function _minOut(uint256 r, bool isBuy, uint256 amountIn, uint256 mid) internal pure returns (uint128) {
        if ((r >> 1) & 3 == 0) return 0;
        // Limit as a multiple of mid, in basis points.
        uint256 band = (r >> 128) % 3;
        uint256 f;
        if (band == 0) f = 9500 + (r >> 130) % 1001; // 0.95×..1.05×
        else if (band == 1) f = 2500 + (r >> 130) % 7501; // 0.25×..1×
        else f = 10_000 + (r >> 130) % 30_001; // 1×..4×
        uint256 limitPx = FullMath.mulDiv(mid, f, 10_000);
        if (limitPx == 0) limitPx = 1;
        if (limitPx > 1 << 200) limitPx = 1 << 200;
        uint256 minOut = isBuy ? FullMath.mulDiv(amountIn, Q96, limitPx) : FullMath.mulDiv(amountIn, limitPx, Q96);
        return uint128(minOut > MAX128 ? MAX128 : minOut);
    }

    /// Log-spread value in [lo, hi]: a random magnitude lo·2^k first, then a value inside it.
    function _logBound(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        uint256 maxShift;
        while ((lo << (maxShift + 1)) <= hi) ++maxShift;
        uint256 floor_ = lo << (x % (maxShift + 1));
        uint256 v = floor_ + ((x >> 8) % floor_);
        return v > hi ? hi : v;
    }

    function _curveOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut, uint24 fee)
        internal
        pure
        returns (uint256)
    {
        uint256 g = PIPS - fee;
        return FullMath.mulDiv(reserveOut, g * amountIn, PIPS * reserveIn + g * amountIn);
    }

    function _sub0(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : 0;
    }

    /// True when, at the price of the whole batch, every buy's limit is above it and every sell's
    /// limit at or below it (in X96, rounded as the clearing rounds).
    function _everyLimitHoldsAtWholeBatchPrice(Case memory k) internal pure returns (bool) {
        (uint256 num, uint256 den) = _wholeBatchPrice(k);
        uint256 pDown = FullMath.mulDiv(num, Q96, den);
        for (uint256 i; i < k.orders.length; ++i) {
            uint256 lim = BatchMath.limitPriceX96(k.orders[i]);
            if (k.orders[i].isBuy ? lim <= pDown : lim > pDown) return false;
        }
        return true;
    }

    /// The closed-form price of the whole batch, written out from the formulas independently of
    /// the library. Products stay below 2^256 for the main fuzz ranges.
    function _wholeBatchPrice(Case memory k) internal pure returns (uint256 num, uint256 den) {
        uint256 b;
        uint256 s;
        for (uint256 i; i < k.orders.length; ++i) {
            if (k.orders[i].isBuy) b += k.orders[i].amountIn;
            else s += k.orders[i].amountIn;
        }
        uint256 g = PIPS - k.fee;
        if (b == 0 && s == 0) return (k.rq, k.rb);
        if (g * b * k.rb > PIPS * k.rq * s) return (PIPS * k.rq + g * b, g * (k.rb + s)); // net buy
        if (g * s * k.rq > PIPS * b * k.rb) return (g * (k.rq + b), PIPS * k.rb + g * s); // net sell
        return (b, s); // buys and sells match inside the spread
    }
}
