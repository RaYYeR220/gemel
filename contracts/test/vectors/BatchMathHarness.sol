// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {BatchMath, MathOrder, Clearing} from "../../src/libraries/BatchMath.sol";

/// External entry points over BatchMath, so a caller can catch its reverts and every call runs in
/// fresh memory.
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
