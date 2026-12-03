// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";

/// @title ArbMath
/// @notice The size of the trade that closes the price gap between two constant-product pools as far as their fees
///         allow: buy base on the cheaper pool, sell the same base into the richer one. `packages/sdk/src/math/arb.ts`
///         is the same function, checked against vectors this library writes.
/// @dev Each pool is its liquidity L (√k) and its virtual base reserve x; its price is L²/x². With γ = g/1e6 the
///      share of an input left after the fee, buying Δ base on the cheap pool costs L_c²·Δ/(γ·x_c·(x_c − Δ)) quote
///      and selling Δ into the rich pool pays L_r²·γΔ/(x_r·(x_r + γΔ)). The marginal cost and the marginal revenue
///      meet where L_c·(x_r + γΔ) = γ·L_r·(x_c − Δ), so
///
///          Δ = (γ·L_r·x_c − L_c·x_r) / (γ·(L_c + L_r)),
///
///      and Δ > 0 exactly when P_rich / P_cheap > 1/γ². Products are checked: inputs whose products leave 256 bits
///      revert (real pools are many orders of magnitude inside).
library ArbMath {
    uint256 internal constant PIPS = 1_000_000;
    uint256 internal constant Q96 = 1 << 96;

    /// @notice Base to buy on the cheaper pool and sell into the richer one; 0 when the gap is inside the fee band.
    /// @param lCheap Liquidity (√k) of the pool with the lower price.
    /// @param xCheap Its virtual base reserve.
    /// @param lRich Liquidity of the pool with the higher price.
    /// @param xRich Its virtual base reserve.
    /// @param feePips Each pool's fee on its input, in millionths.
    function arbSize(uint256 lCheap, uint256 xCheap, uint256 lRich, uint256 xRich, uint24 feePips)
        internal
        pure
        returns (uint256 baseOut)
    {
        uint256 g = PIPS - feePips;
        uint256 gain = g * lRich * xCheap;
        uint256 cost = PIPS * lCheap * xRich;
        if (gain <= cost) return 0;
        return (gain - cost) / (g * (lCheap + lRich));
    }

    /// @notice Virtual base reserve of in-range liquidity at a price: L·2^96/√P.
    function virtualBase(uint256 liquidity, uint256 sqrtPriceX96) internal pure returns (uint256) {
        return FullMath.mulDiv(liquidity, Q96, sqrtPriceX96);
    }

    /// @notice Virtual quote reserve of in-range liquidity at a price: L·√P/2^96.
    function virtualQuote(uint256 liquidity, uint256 sqrtPriceX96) internal pure returns (uint256) {
        return FullMath.mulDiv(liquidity, sqrtPriceX96, Q96);
    }
}
