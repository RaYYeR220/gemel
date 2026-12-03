// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {CommonBase} from "forge-std/Base.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {BatchMath, MathOrder, Clearing} from "../../src/libraries/BatchMath.sol";
import {BatchMathHarness} from "./BatchMathHarness.sol";

/// @notice Builds the BatchMath parity vectors one case per call, and either writes them
/// (`script/BatchMathVectors.s.sol`) or compares them line by line with the committed file
/// (`BatchMathVectors.t.sol`), so the file can never drift from the library.
contract BatchMathVectorWriter is CommonBase {
    string internal constant PATH = "../packages/sdk/test/fixtures/batchmath-vectors.json";
    uint256 internal constant SEED = 0x6e6d;
    uint256 public constant RANDOM_CASES = 2400;
    uint256 internal constant MAX_ORDERS = 14;

    uint256 internal constant Q96 = 1 << 96;
    uint256 internal constant MAX128 = type(uint128).max;

    // The reference pool of the unit tests: 10 gETH against 17,000 USDC.
    uint256 internal constant RB = 10e18;
    uint256 internal constant RQ = 17_000e6;
    uint24 internal constant FEE = 3000;

    BatchMathHarness internal immutable harness = new BatchMathHarness();
    /// Compare with the committed file instead of writing it.
    bool internal immutable check;
    uint256 internal written;
    /// Lines that differ from the committed file (check mode).
    uint256 public mismatches;

    constructor(bool check_) {
        check = check_;
    }

    function begin() external {
        if (check) vm.closeFile(PATH);
        else vm.writeFile(PATH, "");
        _line('{"schema":"gemel.batchmath-vectors/1","library":"contracts/src/libraries/BatchMath.sol","seed":"0x6e6d","cases":[');
    }

    function end() external {
        _line(string.concat('],"count":"', vm.toString(written), '"}'));
        // Nothing may follow in the committed file.
        if (check && bytes(vm.readLine(PATH)).length != 0) ++mismatches;
    }

    function _line(string memory line) internal {
        if (!check) {
            vm.writeLine(PATH, line);
        } else if (keccak256(bytes(vm.readLine(PATH))) != keccak256(bytes(line))) {
            ++mismatches;
        }
    }

    // ---------------------------------------------------------------- named cases

    /// The unit-test scenarios of BatchMath.t.sol and the domain edges, by name.
    function named() external {
        MathOrder[] memory o;

        o = new MathOrder[](1);
        o[0] = _m(true, 170e6);
        _write("singleBuy", o, RB, RQ, FEE);

        o = new MathOrder[](1);
        o[0] = _m(false, 0.1e18);
        _write("singleSell", o, RB, RQ, FEE);

        o = new MathOrder[](2);
        o[0] = _m(true, 1700e6);
        o[1] = _m(false, 1e18);
        _write("pureCoW", o, RB, RQ, FEE);

        o = new MathOrder[](5);
        o[0] = _m(true, 5_000_000e6);
        o[1] = _m(true, 6_000_000e6);
        o[2] = _m(true, 3_050_000e6);
        o[3] = _m(false, 3000e18);
        o[4] = _m(false, 5000e18);
        _write("uniformPriceBothSides", o, RB, RQ, FEE);

        o = new MathOrder[](2);
        o[0] = _m(true, 1700e6);
        o[1] = _lb(1700e6, 1750);
        _write("limitBuyBelowPrice", o, RB, RQ, FEE);

        o = new MathOrder[](4);
        o[0] = _m(false, 1e18);
        o[1] = _ls(2e18, 1690);
        o[2] = _ls(1e18, 1600);
        o[3] = _lb(3000e6, 1750);
        _write("marginalNotOverDropped", o, RB, RQ, FEE);

        o = new MathOrder[](4);
        o[0] = _m(false, 0.1e18);
        o[1] = _ls(2e18, 1700);
        o[2] = _lb(10_000e6, 1700);
        o[3] = _lb(2000e6, 1720);
        _write("priceRecomputedAfterEveryDrop", o, RB, RQ, FEE);

        o = new MathOrder[](2);
        o[0] = _lb(100e6, 1000);
        o[1] = _ls(1e18, 2500);
        _write("allLimitsPricedOut", o, RB, RQ, FEE);

        o = new MathOrder[](4);
        o[0] = MathOrder(true, 3, 7);
        o[1] = MathOrder(false, 7, 3);
        o[2] = MathOrder(true, 3, 0);
        o[3] = MathOrder(false, 7, 0);
        _write("limitRounding", o, RB, RQ, FEE);

        o = new MathOrder[](5);
        o[0] = MathOrder(true, 0, 0);
        o[1] = MathOrder(false, 0, 0);
        o[2] = MathOrder(false, 0, 5);
        o[3] = MathOrder(true, 0, 5);
        o[4] = _m(true, 1e6);
        _write("zeroAmounts", o, RB, RQ, FEE);

        // One exact level L = num/2^60 just under 1,700: the buy and the sell have the same limit to
        // the last X96 bit, and together they cross exactly at L.
        uint128 num = uint128(FullMath.mulDiv(1700e6, 1 << 60, 1e18));
        uint128 den = uint128(1 << 60);
        o = new MathOrder[](2);
        o[0] = MathOrder(true, num, den);
        o[1] = MathOrder(false, den, num);
        _write("tieCoWExact", o, RB, RQ, FEE);

        uint128 lo = uint128(FullMath.mulDiv(1690e6, 1 << 60, 1e18));
        uint128 hi = uint128(FullMath.mulDiv(1710e6, 1 << 60, 1e18));
        o = new MathOrder[](6);
        o[0] = MathOrder(true, hi, den);
        o[1] = MathOrder(true, 2 * hi, 2 * den);
        o[2] = MathOrder(false, den, lo);
        o[3] = MathOrder(false, 3 * den, 3 * lo);
        o[4] = MathOrder(false, den, hi);
        o[5] = _m(true, 100e6);
        _write("tieSharedLevels", o, RB, RQ, FEE);

        o = new MathOrder[](16);
        for (uint256 i; i < 8; ++i) {
            o[2 * i] = _lb(uint128(150e6 + 70e6 * i), 1650 + 20 * i);
            o[2 * i + 1] = _ls(uint128(0.08e18 + 0.04e18 * i), 1610 + 20 * i);
        }
        _write("gas16orders", o, RB, RQ, FEE);

        o = new MathOrder[](16);
        o[0] = _lb(1_000_000e6, 1800);
        for (uint256 i = 1; i < 16; ++i) {
            o[i] = _ls(uint128(0.1e18 + 0.01e18 * i), 1700 + 5 * i);
        }
        _write("longestCascade16", o, RB, RQ, FEE);

        o = new MathOrder[](32);
        o[0] = _lb(1_000_000e6, 1700);
        for (uint256 i; i < 16; ++i) {
            o[1 + 2 * i] = _ls(1e18, 1699 - i);
        }
        for (uint256 i; i < 15; ++i) {
            o[2 + 2 * i] = MathOrder(true, 50e6, uint128(50e6 * 1e12 * 4 / (6818 - i)));
        }
        _write("longestCascade32", o, RB, RQ, FEE);

        MathOrder[] memory one = new MathOrder[](1);
        one[0] = _m(true, 1e6);
        _write("empty", new MathOrder[](0), RB, RQ, FEE);
        _write("emptyBeforeNoLiquidity", new MathOrder[](0), 0, RQ, FEE);
        _write("zeroReserve", one, 0, RQ, FEE);
        _write("zeroReserveQuote", one, RB, 0, FEE);
        _write("fee1e6", one, RB, RQ, 1_000_000);
        _write("feeUint24Max", one, RB, RQ, type(uint24).max);
        _write("feeBeforeEmpty", new MathOrder[](0), RB, RQ, 1_000_000);
        _write("feeMaxValid", one, RB, RQ, 999_999);
        _write("reserveBeyondUint128", one, uint256(MAX128) + 1, RQ, FEE);
        _write("noLiquidityBeforeReserveOverflow", one, 0, 1 << 200, FEE);

        o = new MathOrder[](4);
        o[0] = _m(true, 500e6);
        o[1] = _lb(900e6, 1720);
        o[2] = _ls(0.3e18, 1690);
        o[3] = _m(false, 0.2e18);
        _write("feeZero", o, RB, RQ, 0);
        _write("feeTenPercent", o, RB, RQ, 100_000);

        o = new MathOrder[](2);
        o[0] = _m(true, type(uint128).max);
        o[1] = _m(true, 1);
        _write("totalsBeyondUint128", o, RB, RQ, FEE);

        // 1e-12 raw quote per raw base, then 1e12.
        o = new MathOrder[](5);
        o[0] = _m(true, 1e15);
        o[1] = _m(false, 1e27);
        o[2] = MathOrder(true, 1e15, 909_090_909_090_909_090_909_090_909); // ≤ 1.1e-12
        o[3] = MathOrder(false, 5e26, 4.5e14); // ≥ 0.9e-12
        o[4] = MathOrder(false, 2e27, 4e15); // ≥ 2e-12
        _write("extremeLowPrice", o, 1e30, 1e18, FEE);

        o = new MathOrder[](5);
        o[0] = _m(true, 1e27);
        o[1] = _m(false, 1e15);
        o[2] = MathOrder(true, 1e28, 9_523_809_523_809_523); // ≤ 1.05e12
        o[3] = MathOrder(false, 5e15, 4.75e27); // ≥ 0.95e12
        o[4] = MathOrder(false, 1e16, 2e28); // ≥ 2e12
        _write("extremeHighPrice", o, 1e18, 1e30, FEE);

        // Reserves of 2^127 and inputs that fill each asset's room in uint128 exactly, then one unit past it.
        uint128 half = uint128(1 << 126);
        o = new MathOrder[](4);
        o[0] = _m(true, half);
        o[1] = MathOrder(true, half - 1, uint128(uint256(half - 1) * 10 / 11));
        o[2] = _m(false, half);
        o[3] = MathOrder(false, half - 1, uint128(uint256(half - 1) * 9 / 10));
        _write("maxDomainAmounts", o, 1 << 127, 1 << 127, FEE);
        o[0] = _m(true, half + 1);
        _write("maxDomainPlusOne", o, 1 << 127, 1 << 127, FEE);

        o = new MathOrder[](4);
        o[0] = _m(true, 1);
        o[1] = _m(false, 1);
        o[2] = MathOrder(true, 2, 1);
        o[3] = MathOrder(false, 3, 2);
        _write("tinyReserves", o, 1, 1, FEE);

        // A buy whose limit is the batch price rounded down, the price being inexact. Limits are
        // checked against the price rounded against the trader, so the buy is priced out. The
        // 1,650 sell sits above the price it would make, so the bracket lands on the 850 sell.
        o = new MathOrder[](4);
        o[0] = _m(false, 0.5e18);
        o[1] = _ls(0.5e18, 850);
        o[2] = _ls(1e18, 1650);
        o[3] = MathOrder(true, 1700e6, 1e18);
        _write("buyLimitOnPriceFloor", o, RB, RQ, FEE);

        // A sell whose limit is exactly the batch price, exact in X96: it stays in.
        uint128 b = uint128(FullMath.mulDiv(1700e6, 1 << 60, 1e18));
        o = new MathOrder[](2);
        o[0] = _m(true, b);
        o[1] = MathOrder(false, den, b);
        _write("sellLimitOnExactPrice", o, RB, RQ, FEE);
    }

    // ---------------------------------------------------------------- seeded cases

    /// One seeded case. Most follow the fuzz suite's main domain (reserves in [1e15, 1e24] base ×
    /// [1e6, 1e14] quote, limits from 1/4× to 4× mid); the rest add limits placed exactly on the
    /// batch price, dense levels near mid, exact shared levels, the extreme-decimals domain and
    /// every revert path.
    function randomCase(uint256 i) external {
        uint256 r = _rand(i, 0);
        uint256 kind = r % 100;
        uint256 n = 1 + (r >> 8) % MAX_ORDERS;
        uint256 rb = _logBound(_rand(i, 1), 1e15, 1e24);
        uint256 rq = _logBound(_rand(i, 2), 1e6, 1e14);
        uint24 fee = _fee(_rand(i, 3));
        MathOrder[] memory o;
        string memory tag;
        if (kind < 44) {
            tag = "fuzz";
            o = _fuzzOrders(_rand(i, 4), n, rb, rq);
        } else if (kind < 50) {
            tag = "boundary";
            if (fee == 0) fee = FEE;
            o = _boundaryOrders(_rand(i, 4), rb, rq, fee);
        } else if (kind < 68) {
            tag = "near";
            o = _nearOrders(_rand(i, 4), n, rb, rq);
        } else if (kind < 83) {
            tag = "ties";
            o = _tieOrders(_rand(i, 4), n, rb, rq);
        } else if (kind < 95) {
            tag = "extreme";
            rb = _logBound(_rand(i, 1), 1, 1 << 127);
            rq = _logBound(_rand(i, 2), 1, 1 << 127);
            fee = uint24(_rand(i, 3) % 100_001);
            o = _extremeOrders(_rand(i, 4), n, rb, rq);
        } else {
            (tag, o, rb, rq, fee) = _edgeCase(i, n, rb, rq, fee);
        }
        _write(string.concat("r", _pad4(i), "-", tag), o, rb, rq, fee);
    }

    /// Every revert path, the order the checks run in, and batches at the edge of the domain.
    function _edgeCase(uint256 i, uint256 n, uint256 rb, uint256 rq, uint24 fee)
        internal
        pure
        returns (string memory tag, MathOrder[] memory o, uint256, uint256, uint24)
    {
        uint256 r = _rand(i, 5);
        uint256 sub = r % 6;
        o = _fuzzOrders(_rand(i, 4), n, rb, rq);
        if (sub == 0) {
            tag = "empty";
            o = new MathOrder[](0);
            if ((r >> 8) & 1 == 1) rb = 0;
        } else if (sub == 1) {
            tag = "feeTooHigh";
            fee = uint24(1_000_000 + (r >> 8) % (uint256(type(uint24).max) - 1_000_000 + 1));
            if ((r >> 40) & 1 == 1) o = new MathOrder[](0);
        } else if (sub == 2) {
            tag = "noLiquidity";
            uint256 z = (r >> 8) % 3;
            if (z != 1) rb = 0;
            if (z != 0) rq = 0;
            if ((r >> 16) & 1 == 1) {
                if (rb != 0) rb = uint256(MAX128) + 1 + (r >> 32) % (1 << 200);
                else if (rq != 0) rq = uint256(MAX128) + 1 + (r >> 32) % (1 << 200);
            }
        } else if (sub == 3) {
            tag = "reserveOverflow";
            uint256 big = uint256(MAX128) + 1 + (r >> 32) % (type(uint256).max - MAX128);
            if ((r >> 8) % 3 != 1) rb = big;
            if ((r >> 8) % 3 != 0) rq = big;
        } else {
            // sub 4: inputs one unit past each asset's room; sub 5: inputs that fill it exactly.
            tag = _pick(sub == 4, "totalsOverflow", "domainEdge");
            rb = _logBound(_rand(i, 1), 1, 1 << 127);
            rq = _logBound(_rand(i, 2), 1, 1 << 127);
            uint256 extraBase = sub == 4 && (r >> 8) % 3 != 1 ? 1 : 0;
            uint256 extraQuote = sub == 4 && (r >> 8) % 3 != 0 ? 1 : 0;
            o = _fillRoom(_rand(i, 6), n, rb, rq, extraBase, extraQuote);
        }
        return (tag, o, rb, rq, fee);
    }

    // ---------------------------------------------------------------- generators

    /// The fuzz suite's `_orders`: random sides; amounts up to twice the reserve being paid in,
    /// spread over 24 binary magnitudes; one in four a market order, the rest with limits between
    /// 1/4× and 4× mid, a third of them within ±5% of mid.
    function _fuzzOrders(uint256 seed, uint256 n, uint256 rb, uint256 rq)
        internal
        pure
        returns (MathOrder[] memory o)
    {
        o = new MathOrder[](n);
        uint256 mid = FullMath.mulDiv(rq, Q96, rb);
        for (uint256 i; i < n; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            bool isBuy = r & 1 == 1;
            uint256 cap = (2 * (isBuy ? rq : rb)) >> ((r >> 8) % 24);
            uint256 amountIn = 1 + ((r >> 16) % (cap == 0 ? 1 : cap));
            o[i] = MathOrder(isBuy, uint128(amountIn), _minOut(r, isBuy, amountIn, mid));
        }
    }

    /// Limits placed exactly on the batch price, scaled to the reserves, with 0–3 far limits around
    /// them that never fill but move the bracket search. Either a market buy against a sell of 2^e
    /// base whose limit is the exact coincidence price, or the `buyLimitOnPriceFloor` shape: a buy
    /// whose limit is the coincidence price rounded down, with a sell above the price it would make
    /// (probed from the library itself) so the bracket lands below the buy.
    function _boundaryOrders(uint256 seed, uint256 rb, uint256 rq, uint24 fee)
        internal
        view
        returns (MathOrder[] memory o)
    {
        uint256 far = (seed >> 24) % 4;
        uint256 mid = FullMath.mulDiv(rq, Q96, rb);
        if ((seed >> 1) & 1 == 0) {
            o = new MathOrder[](2 + far);
            uint256 e = _bitLen(rb) - 2 - (seed >> 8) % 10;
            if (e > 96) e = 96;
            uint256 s = 1 << e;
            uint256 b = FullMath.mulDiv(s, rq, rb);
            if (b == 0) b = 1;
            o[0] = _m(true, uint128(b));
            o[1] = MathOrder(false, uint128(s), uint128(b));
        } else {
            o = new MathOrder[](4 + far);
            uint256 s0 = 1 + (rb >> (3 + (seed >> 8) % 10));
            uint256 s1 = 1 + (rb >> (3 + (seed >> 16) % 10));
            uint256 s = s0 + s1;
            uint256 b = FullMath.mulDiv(s, rq, rb);
            if (b == 0) b = 1;
            uint256 lBuy = FullMath.mulDiv(b, Q96, s);
            MathOrder[] memory probe = new MathOrder[](2);
            probe[0] = _m(true, uint128(b));
            probe[1] = _m(false, uint128(2 * s));
            uint256 p2 = harness.clear(probe, rb, rq, fee).priceX96;
            uint256 l2 = lBuy > p2 ? p2 + (lBuy - p2) / 2 + 1 : lBuy;
            uint256 m1 = FullMath.mulDiv(s1, lBuy / 2, Q96);
            o[0] = _m(false, uint128(s0));
            o[1] = MathOrder(false, uint128(s1), uint128(m1 == 0 ? 1 : m1));
            o[2] = MathOrder(false, uint128(s), uint128(FullMath.mulDiv(s, l2, Q96)));
            o[3] = MathOrder(true, uint128(b), uint128(s));
        }
        for (uint256 j = o.length - far; j < o.length; ++j) {
            uint256 r = uint256(keccak256(abi.encode(seed, j)));
            bool isBuy = r & 1 == 1;
            uint256 amountIn = 1 + (r >> 16) % (1 + ((isBuy ? rq : rb) >> 6));
            // a buy bidding half of mid or a sell asking twice mid
            o[j] = MathOrder(isBuy, uint128(amountIn), _outAt(isBuy, amountIn, isBuy ? mid / 2 + 1 : 2 * mid));
        }
    }

    /// Smaller orders with limits within ±3% of mid in 0.1 bp steps, so levels sit close together
    /// and the drop rounds run often; one in five a market order, one in sixteen a dust amount
    /// (zero included), some of those with a positive minOut.
    function _nearOrders(uint256 seed, uint256 n, uint256 rb, uint256 rq)
        internal
        pure
        returns (MathOrder[] memory o)
    {
        o = new MathOrder[](n);
        uint256 mid = FullMath.mulDiv(rq, Q96, rb);
        for (uint256 i; i < n; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            bool isBuy = r & 1 == 1;
            if ((r >> 4) % 16 == 0) {
                uint256 dustIn = (r >> 16) % 4;
                uint256 dustOut = (r >> 200) & 1 == 1 ? 1 + (r >> 210) % 3 : 0;
                o[i] = MathOrder(isBuy, uint128(dustIn), uint128(dustOut));
                continue;
            }
            uint256 cap = (isBuy ? rq : rb) >> (2 + (r >> 8) % 16);
            uint256 amountIn = 1 + ((r >> 16) % (cap == 0 ? 1 : cap));
            uint128 minOut;
            if ((r >> 1) % 5 != 0) {
                uint256 px = FullMath.mulDiv(mid, 97_000 + (r >> 130) % 6001, 100_000);
                minOut = _outAt(isBuy, amountIn, px == 0 ? 1 : px);
            }
            o[i] = MathOrder(isBuy, uint128(amountIn), minOut);
        }
    }

    /// Orders on at most three exact levels shared by both sides. A level is num·2^z in X96 with
    /// den = 2^(96−z): a buy of num·t quote for den·t base and a sell of den·t base for num·t quote
    /// both carry exactly that limit, and such a buy and sell with the same t cross exactly at it.
    /// The precision of the levels varies from a few bits (levels collide) to ~30 bits.
    function _tieOrders(uint256 seed, uint256 n, uint256 rb, uint256 rq)
        internal
        pure
        returns (MathOrder[] memory o)
    {
        o = new MathOrder[](n);
        TieGrid memory g = _tieGrid(seed, rb, rq);
        for (uint256 i; i < n; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            uint256 quoteIn = g.num[(r >> 4) % 3];
            uint256 baseIn = g.den;
            uint256 tCap = g.tMax >> ((r >> 8) % 8);
            uint256 t = 1 + (r >> 16) % (tCap == 0 ? 1 : tCap);
            quoteIn *= t;
            baseIn *= t;
            if ((r >> 1) % 6 == 0) {
                o[i] = r & 1 == 1 ? _m(true, uint128(quoteIn)) : _m(false, uint128(baseIn));
            } else if ((r >> 12) % 3 == 0 && i + 1 < n) {
                o[i] = MathOrder(true, uint128(quoteIn), uint128(baseIn));
                o[++i] = MathOrder(false, uint128(baseIn), uint128(quoteIn));
            } else if (r & 1 == 1) {
                o[i] = MathOrder(true, uint128(quoteIn), uint128(baseIn));
            } else {
                o[i] = MathOrder(false, uint128(baseIn), uint128(quoteIn));
            }
        }
    }

    /// Three levels at 0.97×..1.03× mid, each num·2^z in X96, with den = 2^(96−z) sized so that
    /// den·tMax base stays within half the base reserve.
    struct TieGrid {
        uint256 den;
        uint256[3] num;
        uint256 tMax;
    }

    function _tieGrid(uint256 seed, uint256 rb, uint256 rq) internal pure returns (TieGrid memory g) {
        uint256 mid = FullMath.mulDiv(rq, Q96, rb);
        uint256 k = 2 + (seed >> 8) % 30;
        uint256 rqBits = _bitLen(rq);
        if (k + 2 > rqBits) k = rqBits > 4 ? rqBits - 2 : 2;
        uint256 midBits = _bitLen(mid);
        uint256 z = midBits > k ? midBits - k : 0;
        if (z > 96) z = 96;
        g.den = 1 << (96 - z);
        for (uint256 j; j < 3; ++j) {
            uint256 f = 9700 + uint256(keccak256(abi.encode(seed, "level", j))) % 601;
            g.num[j] = FullMath.mulDiv(mid, f, 10_000) >> z;
            if (g.num[j] == 0) g.num[j] = 1;
        }
        g.tMax = (rb >> 1) / g.den;
        if (g.tMax == 0) g.tMax = 1;
    }

    /// The fuzz suite's `_extremeOrders`: amounts up to 2^127, capped only by each asset's room in
    /// uint128.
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
            o[i] = MathOrder(isBuy, uint128(amountIn), _minOut(r, isBuy, amountIn, mid));
        }
    }

    /// Orders whose inputs fill each asset's room in uint128 exactly, plus `extraBase` / `extraQuote`.
    function _fillRoom(uint256 seed, uint256 n, uint256 rb, uint256 rq, uint256 extraBase, uint256 extraQuote)
        internal
        pure
        returns (MathOrder[] memory o)
    {
        o = new MathOrder[](n);
        uint256 mid = FullMath.mulDiv(rq, Q96, rb);
        uint256 buys;
        for (uint256 i; i < n; ++i) {
            if (i == 0 || (n > 1 && i == n - 1 && buys == n - 1)) {
                // keep both sides present when there are two or more orders
                o[i].isBuy = i == 0;
            } else {
                o[i].isBuy = uint256(keccak256(abi.encode(seed, i, "side"))) & 1 == 1;
            }
            if (o[i].isBuy) ++buys;
        }
        _split(o, seed, true, buys, MAX128 - rq + extraQuote, mid);
        _split(o, seed, false, n - buys, MAX128 - rb + extraBase, mid);
    }

    /// Splits `total` at random over the `count` orders of one side; the last one takes the rest.
    function _split(MathOrder[] memory o, uint256 seed, bool isBuy, uint256 count, uint256 total, uint256 mid)
        internal
        pure
    {
        uint256 seen;
        for (uint256 i; i < o.length; ++i) {
            if (o[i].isBuy != isBuy) continue;
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            uint256 amountIn = ++seen == count ? total : (r >> 16) % (total + 1);
            total -= amountIn;
            o[i].amountIn = uint128(amountIn);
            o[i].minOut = _minOut(r, isBuy, amountIn, mid);
        }
    }

    /// The fuzz suite's limit draw: one in four a market order; otherwise a limit at 0.95×..1.05×,
    /// 0.25×..1× or 1×..4× mid.
    function _minOut(uint256 r, bool isBuy, uint256 amountIn, uint256 mid) internal pure returns (uint128) {
        if ((r >> 1) & 3 == 0) return 0;
        uint256 band = (r >> 128) % 3;
        uint256 f;
        if (band == 0) f = 9500 + (r >> 130) % 1001;
        else if (band == 1) f = 2500 + (r >> 130) % 7501;
        else f = 10_000 + (r >> 130) % 30_001;
        uint256 limitPx = FullMath.mulDiv(mid, f, 10_000);
        if (limitPx == 0) limitPx = 1;
        if (limitPx > 1 << 200) limitPx = 1 << 200;
        return _outAt(isBuy, amountIn, limitPx);
    }

    /// What `amountIn` buys or sells for at the X96 price `px`, capped at uint128.
    function _outAt(bool isBuy, uint256 amountIn, uint256 px) internal pure returns (uint128) {
        uint256 out = isBuy ? FullMath.mulDiv(amountIn, Q96, px) : FullMath.mulDiv(amountIn, px, Q96);
        return uint128(out > MAX128 ? MAX128 : out);
    }

    function _fee(uint256 r) internal pure returns (uint24) {
        if (r % 10 < 6) return FEE;
        uint24[7] memory other = [uint24(0), 100, 500, 10_000, 30_000, 100_000, 999_999];
        return other[(r >> 8) % 7];
    }

    /// Log-spread value in [lo, hi]: a random magnitude lo·2^k first, then a value inside it.
    function _logBound(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        uint256 maxShift;
        while ((lo << (maxShift + 1)) <= hi) ++maxShift;
        uint256 floor_ = lo << (x % (maxShift + 1));
        uint256 v = floor_ + ((x >> 8) % floor_);
        return v > hi ? hi : v;
    }

    function _rand(uint256 i, uint256 draw) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(SEED, i, draw)));
    }

    function _bitLen(uint256 x) internal pure returns (uint256 n) {
        while (x != 0) {
            x >>= 1;
            ++n;
        }
    }

    // ---------------------------------------------------------------- order helpers

    function _m(bool isBuy, uint128 amountIn) internal pure returns (MathOrder memory) {
        return MathOrder(isBuy, amountIn, 0);
    }

    /// Buy with `quoteIn` USDC units, paying at most `usdcPerEth` per gETH.
    function _lb(uint128 quoteIn, uint256 usdcPerEth) internal pure returns (MathOrder memory) {
        return MathOrder(true, quoteIn, uint128(uint256(quoteIn) * 1e12 / usdcPerEth));
    }

    /// Sell `baseIn` gETH wei, receiving at least `usdcPerEth` per gETH.
    function _ls(uint128 baseIn, uint256 usdcPerEth) internal pure returns (MathOrder memory) {
        return MathOrder(false, baseIn, uint128(uint256(baseIn) * usdcPerEth / 1e12));
    }

    // ---------------------------------------------------------------- JSON

    function _write(string memory name, MathOrder[] memory orders, uint256 rb, uint256 rq, uint24 fee) internal {
        string memory result;
        try harness.clear(orders, rb, rq, fee) returns (Clearing memory c) {
            result = string.concat('"clearing":', _clearingJson(c));
        } catch (bytes memory err) {
            result = string.concat('"revert":', _revertJson(err));
        }
        string memory head = string.concat(
            _pick(written == 0, "", ","),
            '{"name":"',
            name,
            '","rb":"',
            vm.toString(rb),
            '","rq":"',
            vm.toString(rq),
            '","fee":"',
            vm.toString(uint256(fee)),
            '",'
        );
        _line(string.concat(head, '"orders":', _ordersJson(orders), ',"limits":', _limitsJson(orders), ",", result, "}"));
        ++written;
    }

    function _ordersJson(MathOrder[] memory orders) internal pure returns (string memory s) {
        s = "[";
        for (uint256 i; i < orders.length; ++i) {
            s = string.concat(
                s,
                _pick(i == 0, "[", ",["),
                vm.toString(orders[i].isBuy),
                ',"',
                vm.toString(uint256(orders[i].amountIn)),
                '","',
                vm.toString(uint256(orders[i].minOut)),
                '"]'
            );
        }
        s = string.concat(s, "]");
    }

    function _limitsJson(MathOrder[] memory orders) internal view returns (string memory s) {
        s = "[";
        for (uint256 i; i < orders.length; ++i) {
            s = string.concat(s, _pick(i == 0, '"', ',"'), vm.toString(harness.limitPriceX96(orders[i])), '"');
        }
        s = string.concat(s, "]");
    }

    function _clearingJson(Clearing memory c) internal pure returns (string memory s) {
        string memory active = "[";
        string memory amountOut = "[";
        for (uint256 i; i < c.active.length; ++i) {
            active = string.concat(active, _pick(i == 0, "", ","), vm.toString(c.active[i]));
            amountOut = string.concat(amountOut, _pick(i == 0, '"', ',"'), vm.toString(uint256(c.amountOut[i])), '"');
        }
        s = string.concat(
            '{"priceX96":"',
            vm.toString(c.priceX96),
            '","active":',
            active,
            '],"amountOut":',
            amountOut,
            "],"
        );
        s = string.concat(
            s,
            '"buyQuoteIn":"',
            vm.toString(uint256(c.buyQuoteIn)),
            '","sellBaseIn":"',
            vm.toString(uint256(c.sellBaseIn)),
            '","ammBaseDelta":"',
            vm.toString(c.ammBaseDelta),
            '","ammQuoteDelta":"',
            vm.toString(c.ammQuoteDelta),
            '"}'
        );
    }

    function _revertJson(bytes memory err) internal pure returns (string memory) {
        bytes4 sel = err.length >= 4 ? bytes4(err) : bytes4(0);
        string memory name = "Unknown";
        if (sel == BatchMath.EmptyBatch.selector) name = "EmptyBatch";
        else if (sel == BatchMath.NoLiquidity.selector) name = "NoLiquidity";
        else if (sel == BatchMath.FeeTooHigh.selector) name = "FeeTooHigh";
        else if (sel == BatchMath.AmountOverflow.selector) name = "AmountOverflow";
        return string.concat('{"name":"', name, '","selector":"', vm.toString(abi.encodePacked(sel)), '"}');
    }

    function _pick(bool first, string memory a, string memory b) internal pure returns (string memory) {
        return first ? a : b;
    }

    function _pad4(uint256 i) internal pure returns (string memory) {
        if (i < 10) return string.concat("000", vm.toString(i));
        if (i < 100) return string.concat("00", vm.toString(i));
        if (i < 1000) return string.concat("0", vm.toString(i));
        return vm.toString(i);
    }
}
