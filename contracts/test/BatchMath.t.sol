// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test} from "forge-std/Test.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {BatchMath, MathOrder, Clearing} from "../src/libraries/BatchMath.sol";

/// External entry points so tests can expect reverts and meter gas.
contract BatchMathHarness {
    function clear(MathOrder[] memory orders, uint256 reserveBase, uint256 reserveQuote, uint24 feePips)
        external
        pure
        returns (Clearing memory)
    {
        return BatchMath.clear(orders, reserveBase, reserveQuote, feePips);
    }

    function limitPriceX96(MathOrder memory o) external pure returns (uint256) {
        return BatchMath.limitPriceX96(o);
    }
}

contract BatchMathTest is Test {
    uint256 internal constant Q96 = 1 << 96;
    uint256 internal constant PIPS = 1_000_000;

    // 10 gETH against 17,000 USDC: 1,700 USDC per gETH.
    uint256 internal constant RB = 10e18;
    uint256 internal constant RQ = 17_000e6;
    uint24 internal constant FEE = 3000;

    BatchMathHarness internal harness;

    function setUp() public {
        harness = new BatchMathHarness();
    }

    // ---------------------------------------------------------------- spec cases

    function test_singleMarketBuy_matchesXYK() public pure {
        MathOrder[] memory orders = new MathOrder[](1);
        orders[0] = _market(true, 170e6);

        Clearing memory c = BatchMath.clear(orders, RB, RQ, FEE);

        assertTrue(c.active[0]);
        assertApproxEqAbs(c.amountOut[0], _curveOut(170e6, RQ, RB), 1);
        assertEq(c.ammBaseDelta, -int256(uint256(c.amountOut[0])));
        assertEq(c.ammQuoteDelta, int256(170e6));
        assertEq(c.buyQuoteIn, 170e6);
        assertEq(c.sellBaseIn, 0);
    }

    function test_singleMarketSell_matchesXYK() public pure {
        MathOrder[] memory orders = new MathOrder[](1);
        orders[0] = _market(false, 0.1e18);

        Clearing memory c = BatchMath.clear(orders, RB, RQ, FEE);

        assertTrue(c.active[0]);
        assertApproxEqAbs(c.amountOut[0], _curveOut(0.1e18, RB, RQ), 1);
        assertEq(c.ammQuoteDelta, -int256(uint256(c.amountOut[0])));
        assertEq(c.ammBaseDelta, int256(0.1e18));
        assertEq(c.buyQuoteIn, 0);
        assertEq(c.sellBaseIn, 0.1e18);
    }

    function test_pureCoW_noAmmTrade() public pure {
        MathOrder[] memory orders = new MathOrder[](2);
        orders[0] = _market(true, 1700e6);
        orders[1] = _market(false, 1e18);

        Clearing memory c = BatchMath.clear(orders, RB, RQ, FEE);

        assertEq(c.ammBaseDelta, 0);
        assertEq(c.ammQuoteDelta, 0);
        assertEq(c.priceX96, FullMath.mulDiv(1700e6, Q96, 1e18));
        assertTrue(c.active[0]);
        assertTrue(c.active[1]);
        assertEq(c.amountOut[0], 1e18);
        assertEq(c.amountOut[1], 1700e6);
    }

    function test_uniformPrice_bothSides() public pure {
        // Sellers are large so each one's USDC payout (6 decimals) is above 1e12 units: integer
        // rounding of a payout is then below the 1e-12 tolerance.
        MathOrder[] memory orders = new MathOrder[](5);
        orders[0] = _market(true, 5_000_000e6);
        orders[1] = _market(true, 6_000_000e6);
        orders[2] = _market(true, 3_050_000e6);
        orders[3] = _market(false, 3000e18);
        orders[4] = _market(false, 5000e18);

        Clearing memory c = BatchMath.clear(orders, RB, RQ, FEE);

        assertLt(c.ammBaseDelta, 0, "net buy: the pool sells base");
        assertGt(c.ammQuoteDelta, 0, "net buy: the pool receives quote");
        for (uint256 b; b < 3; ++b) {
            for (uint256 s = 3; s < 5; ++s) {
                assertTrue(c.active[b] && c.active[s]);
                // buyer: amountIn / out  ==  seller: out / amountIn
                assertApproxEqRel(
                    uint256(orders[b].amountIn) * orders[s].amountIn,
                    uint256(c.amountOut[b]) * c.amountOut[s],
                    1e6 // 1e-12
                );
            }
        }
        _assertKHeld(c, RB, RQ);
    }

    function test_limitBuyBelowPrice_inactive() public view {
        MathOrder[] memory orders = new MathOrder[](2);
        orders[0] = _market(true, 1700e6);
        orders[1] = _limitBuy(1700e6, 1750); // the market buy alone lifts the price to ~1,875

        Clearing memory c = BatchMath.clear(orders, RB, RQ, FEE);

        assertTrue(c.active[0]);
        assertFalse(c.active[1]);
        assertEq(c.amountOut[1], 0);
        assertGt(c.priceX96, harness.limitPriceX96(orders[1]));
        assertEq(c.buyQuoteIn, 1700e6);
    }

    function test_marginalOrders_notOverDropped() public view {
        // At the all-orders price (~1,425) both limit sells are priced out. Dropping every priced-out
        // order and recomputing swings the price to ~1,813, which then prices out the buy, and the
        // batch ends as the market sell alone at ~1,541. Bracketing the limit grid clears at ~1,662:
        // only the 1,690 sell is out, and the market sell, the 1,600 sell and the buy all fill.
        MathOrder[] memory orders = new MathOrder[](4);
        orders[0] = _market(false, 1e18);
        orders[1] = _limitSell(2e18, 1690);
        orders[2] = _limitSell(1e18, 1600);
        orders[3] = _limitBuy(3000e6, 1750);

        Clearing memory c = BatchMath.clear(orders, RB, RQ, FEE);

        assertTrue(c.active[0], "market sell");
        assertFalse(c.active[1], "1690 sell is the marginal level");
        assertTrue(c.active[2], "1600 sell");
        assertTrue(c.active[3], "1750 buy");
        assertGt(c.priceX96, harness.limitPriceX96(orders[2]));
        assertLt(c.priceX96, harness.limitPriceX96(orders[1]));
        assertGe(c.amountOut[2], orders[2].minOut);
        assertGe(c.amountOut[3], orders[3].minOut);
        _assertKHeld(c, RB, RQ);
    }

    function test_emptyBatch_reverts() public {
        vm.expectRevert(BatchMath.EmptyBatch.selector);
        harness.clear(new MathOrder[](0), RB, RQ, FEE);
    }

    // ---------------------------------------------------------------- edges

    function test_priceRecomputedAfterEveryDrop() public pure {
        // Bracket gives {1720 buy, 1700 sell, market sell} at ~1,566: the 1700 sell is out.
        // Without it the price jumps to ~1,886: the 1720 buy is out. The market sell must then
        // clear at its own curve price, not at the ~1,886 the dropped buy produced.
        MathOrder[] memory orders = new MathOrder[](4);
        orders[0] = _market(false, 0.1e18);
        orders[1] = _limitSell(2e18, 1700);
        orders[2] = _limitBuy(10_000e6, 1700);
        orders[3] = _limitBuy(2000e6, 1720);

        Clearing memory c = BatchMath.clear(orders, RB, RQ, FEE);

        assertTrue(c.active[0]);
        assertFalse(c.active[1]);
        assertFalse(c.active[2]);
        assertFalse(c.active[3]);
        assertEq(c.amountOut[0], _curveOut(0.1e18, RB, RQ));
        _assertKHeld(c, RB, RQ);
    }

    function test_noFillableOrder_returnsMid() public pure {
        MathOrder[] memory orders = new MathOrder[](2);
        orders[0] = _limitBuy(100e6, 1000);
        orders[1] = _limitSell(1e18, 2500);

        Clearing memory c = BatchMath.clear(orders, RB, RQ, FEE);

        assertFalse(c.active[0]);
        assertFalse(c.active[1]);
        assertEq(c.amountOut[0], 0);
        assertEq(c.amountOut[1], 0);
        assertEq(c.priceX96, FullMath.mulDiv(RQ, Q96, RB));
        assertEq(c.ammBaseDelta, 0);
        assertEq(c.ammQuoteDelta, 0);
        assertEq(c.buyQuoteIn, 0);
        assertEq(c.sellBaseIn, 0);
    }

    function test_noLiquidity_reverts() public {
        MathOrder[] memory orders = new MathOrder[](1);
        orders[0] = _market(true, 1e6);
        vm.expectRevert(BatchMath.NoLiquidity.selector);
        harness.clear(orders, 0, RQ, FEE);
        vm.expectRevert(BatchMath.NoLiquidity.selector);
        harness.clear(orders, RB, 0, FEE);
    }

    function test_feeTooHigh_reverts() public {
        MathOrder[] memory orders = new MathOrder[](1);
        orders[0] = _market(true, 1e6);
        vm.expectRevert(BatchMath.FeeTooHigh.selector);
        harness.clear(orders, RB, RQ, 1_000_000);
        vm.expectRevert(BatchMath.FeeTooHigh.selector);
        harness.clear(orders, RB, RQ, type(uint24).max);

        Clearing memory c = harness.clear(orders, RB, RQ, 999_999);
        assertTrue(c.active[0]);
    }

    function test_totalsBeyondUint128_revert() public {
        MathOrder[] memory orders = new MathOrder[](2);
        orders[0] = _market(true, type(uint128).max);
        orders[1] = _market(true, 1);
        vm.expectRevert(BatchMath.AmountOverflow.selector);
        harness.clear(orders, RB, RQ, FEE);
    }

    function test_limitPriceX96_rounding() public view {
        // buy 3 quote for at least 7 base: floor(3·2^96/7)
        assertEq(harness.limitPriceX96(MathOrder(true, 3, 7)), (3 * Q96) / 7);
        // sell 7 base for at least 3 quote: ceil(3·2^96/7)
        assertEq(harness.limitPriceX96(MathOrder(false, 7, 3)), (3 * Q96) / 7 + 1);
        assertEq(harness.limitPriceX96(MathOrder(true, 3, 0)), type(uint256).max);
        assertEq(harness.limitPriceX96(MathOrder(false, 7, 0)), 0);
    }

    function test_gas_16orders() public {
        MathOrder[] memory orders = new MathOrder[](16);
        for (uint256 i; i < 8; ++i) {
            orders[2 * i] = _limitBuy(uint128(150e6 + 70e6 * i), 1650 + 20 * i);
            orders[2 * i + 1] = _limitSell(uint128(0.08e18 + 0.04e18 * i), 1610 + 20 * i);
        }

        uint256 before = gasleft();
        harness.clear(orders, RB, RQ, FEE);
        uint256 used = before - gasleft();

        emit log_named_uint("clear(16 limit orders) gas", used);
        assertLt(used, 250_000);
    }

    function test_gas_16orders_longestCascade() public {
        // A huge buy capped at 1,800 sits on the bracket level, so the batch starts as 15 sells
        // asking 1,705..1,775 against an empty book: every round prices out exactly one more level.
        MathOrder[] memory orders = new MathOrder[](16);
        orders[0] = _limitBuy(1_000_000e6, 1800);
        for (uint256 i = 1; i < 16; ++i) {
            orders[i] = _limitSell(uint128(0.1e18 + 0.01e18 * i), 1700 + 5 * i);
        }

        uint256 before = gasleft();
        Clearing memory c = harness.clear(orders, RB, RQ, FEE);
        uint256 used = before - gasleft();

        for (uint256 i; i < 16; ++i) {
            assertFalse(c.active[i]);
        }
        emit log_named_uint("clear(16 orders, 16 drop rounds) gas", used);
        assertLt(used, 250_000);
    }

    function test_gas_32orders_longestCascade() public {
        // A full clear: 16 buys and 16 sells, listed against their sort order. A huge buy capped
        // at 1,700 sits on the bracket level, so the batch starts as 16 sells asking 1,684..1,699
        // plus 15 small buys bidding 1,701..1,704.5. Every round prices out exactly one level:
        // the sells top-down (the price rises but stays under every bid), then, once the book is
        // all bids, the buys bottom-up. 32 rounds, the most a 32-order batch can take.
        MathOrder[] memory orders = new MathOrder[](32);
        orders[0] = _limitBuy(1_000_000e6, 1700);
        for (uint256 i; i < 16; ++i) {
            orders[1 + 2 * i] = _limitSell(1e18, 1699 - i);
        }
        for (uint256 i; i < 15; ++i) {
            // bid (6818 − i) / 4 USDC per gETH: 1,704.5 down to 1,701
            orders[2 + 2 * i] = MathOrder({isBuy: true, amountIn: 50e6, minOut: uint128(50e6 * 1e12 * 4 / (6818 - i))});
        }

        uint256 before = gasleft();
        Clearing memory c = harness.clear(orders, RB, RQ, FEE);
        uint256 used = before - gasleft();

        for (uint256 i; i < 32; ++i) {
            assertFalse(c.active[i]);
        }
        assertEq(c.priceX96, FullMath.mulDiv(RQ, Q96, RB));
        emit log_named_uint("clear(32 orders, 32 drop rounds) gas", used);
        assertLt(used, 250_000);
    }

    // ---------------------------------------------------------------- helpers

    function _market(bool isBuy, uint128 amountIn) internal pure returns (MathOrder memory) {
        return MathOrder({isBuy: isBuy, amountIn: amountIn, minOut: 0});
    }

    /// Buy with `quoteIn` USDC units, paying at most `usdcPerEth` per gETH.
    function _limitBuy(uint128 quoteIn, uint256 usdcPerEth) internal pure returns (MathOrder memory) {
        return MathOrder({isBuy: true, amountIn: quoteIn, minOut: uint128(uint256(quoteIn) * 1e12 / usdcPerEth)});
    }

    /// Sell `baseIn` gETH wei, receiving at least `usdcPerEth` per gETH.
    function _limitSell(uint128 baseIn, uint256 usdcPerEth) internal pure returns (MathOrder memory) {
        return MathOrder({isBuy: false, amountIn: baseIn, minOut: uint128(uint256(baseIn) * usdcPerEth / 1e12)});
    }

    /// x·y=k output with the fee taken on the input.
    function _curveOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) internal pure returns (uint256) {
        uint256 g = PIPS - FEE;
        return FullMath.mulDiv(reserveOut, g * amountIn, PIPS * reserveIn + g * amountIn);
    }

    function _assertKHeld(Clearing memory c, uint256 rb, uint256 rq) internal pure {
        uint256 rb2 = uint256(int256(rb) + c.ammBaseDelta);
        uint256 rq2 = uint256(int256(rq) + c.ammQuoteDelta);
        assertGe(rb2 * rq2, rb * rq, "k decreased");
    }
}
