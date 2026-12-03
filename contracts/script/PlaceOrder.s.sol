// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

import {GemelHook} from "../src/hook/GemelHook.sol";
import {Networks} from "./Networks.sol";

/// @title Place an order
/// @notice One exact-input swap into the Gemel pool through Uniswap's v4 `PoolSwapTest` router: the hook takes the
///         input and records an order, and the fill arrives later in a `settle` callback.
/// @dev Env: `GEMEL_DEPLOYER_KEY` (the trader), `GEMEL_HOOK`, `GEMEL_SIDE` (`buy` pays USDC for gETH, `sell` pays gETH
///      for USDC; default `buy`), `GEMEL_AMOUNT_IN` (raw units of the input), `GEMEL_MIN_OUT` (raw units, default 0),
///      `GEMEL_TTL` (seconds a limit order may rest, at most 3600; 0 = a market order, the default),
///      `GEMEL_RECIPIENT` (default the trader).
contract PlaceOrder is Script {
    /// @notice One swap as the hook sees it.
    struct Order {
        bool isBuy;
        uint256 amountIn;
        uint128 minOut;
        uint40 deadline;
        address recipient;
    }

    error BadSide(string side);

    function run() external returns (uint64 orderId) {
        Networks.Chain memory net = Networks.hookChain(block.chainid);
        uint256 key = vm.envUint("GEMEL_DEPLOYER_KEY");
        GemelHook hook = GemelHook(payable(vm.envAddress("GEMEL_HOOK")));
        Order memory order = _orderFromEnv(vm.addr(key));
        IERC20 input = order.isBuy ? hook.usdc() : IERC20(address(hook.gEth()));

        orderId = hook.nextOrderId();
        vm.startBroadcast(key);
        if (input.allowance(vm.addr(key), net.swapRouter) < order.amountIn) {
            input.approve(net.swapRouter, order.amountIn);
        }
        _swap(PoolSwapTest(net.swapRouter), hook.poolKey(), address(input), order);
        vm.stopBroadcast();

        console.log("order id   ", orderId);
        console.log(order.isBuy ? "buy, USDC in" : "sell, gETH in", order.amountIn);
    }

    function _orderFromEnv(address trader) internal view returns (Order memory order) {
        order.isBuy = _isBuy(vm.envOr("GEMEL_SIDE", string("buy")));
        order.amountIn = vm.envUint("GEMEL_AMOUNT_IN");
        // casting to 'uint128' is safe for any minimum a trader can be paid
        // forge-lint: disable-next-line(unsafe-typecast)
        order.minOut = uint128(vm.envOr("GEMEL_MIN_OUT", uint256(0)));
        uint256 ttl = vm.envOr("GEMEL_TTL", uint256(0));
        // casting to 'uint40' is safe because timestamps fit in 40 bits
        // forge-lint: disable-next-line(unsafe-typecast)
        order.deadline = ttl == 0 ? 0 : uint40(block.timestamp + ttl);
        order.recipient = vm.envOr("GEMEL_RECIPIENT", trader);
    }

    function _swap(PoolSwapTest router, PoolKey memory poolKey, address input, Order memory order) internal {
        bool zeroForOne = Currency.unwrap(poolKey.currency0) == input;
        // casting to 'int256' is safe for any amount a trader holds
        // forge-lint: disable-next-line(unsafe-typecast)
        SwapParams memory params = SwapParams({
            zeroForOne: zeroForOne,
            amountSpecified: -int256(order.amountIn),
            sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
        });
        router.swap(
            poolKey,
            params,
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            abi.encode(order.recipient, order.minOut, order.deadline)
        );
    }

    function _isBuy(string memory side) internal pure returns (bool) {
        bytes32 h = keccak256(bytes(side));
        if (h == keccak256("buy")) return true;
        if (h == keccak256("sell")) return false;
        revert BadSide(side);
    }
}
