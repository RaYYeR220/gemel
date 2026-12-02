// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {CustomRevert} from "@uniswap/v4-core/src/libraries/CustomRevert.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";

import {GemelHook} from "../../src/hook/GemelHook.sol";
import {GemelToken} from "../../src/token/GemelToken.sol";
import {MockUSDC} from "./MockUSDC.sol";
import {MockCallbackProxy} from "./MockCallbackProxy.sol";
import {MockTokenMessenger} from "./MockTokenMessenger.sol";

/// @notice Deploys one Gemel chain in-process: a v4 PoolManager with swap and liquidity routers, gETH,
///         USDC, a callback proxy, a CCTP messenger and the hook, with its single pool initialised.
///         Call it once per simulated chain; `index` keeps addresses apart when several live in one test.
///         The test contract owns the PoolManager, gETH (and its seed mint) and the hook.
abstract contract GemelFixture is Test {
    /// @dev Exactly the permission bits the hook claims.
    uint160 internal constant HOOK_FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG
        | Hooks.BEFORE_SWAP_FLAG | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG;
    /// @dev 2**96: the pool price is never used for trading, so it starts at 1.
    uint160 internal constant SQRT_PRICE_1_1 = 79228162514264337593543950336;
    uint160 internal constant MIN_PRICE_LIMIT = TickMath.MIN_SQRT_PRICE + 1;
    uint160 internal constant MAX_PRICE_LIMIT = TickMath.MAX_SQRT_PRICE - 1;

    struct GemelChain {
        IPoolManager manager;
        PoolSwapTest swapRouter;
        PoolModifyLiquidityTest lpRouter;
        GemelToken gEth;
        MockUSDC usdc;
        MockCallbackProxy proxy;
        MockTokenMessenger messenger;
        GemelHook hook;
        PoolKey key;
    }

    /// @notice Full chain with the pool initialised at price 1; gETH is currency0 when `gEthIsCurrency0`.
    function _deployChain(uint8 index, address rc, uint32 remoteDomain, bool gEthIsCurrency0)
        internal
        returns (GemelChain memory c)
    {
        c = _deployContracts(index, rc, remoteDomain, gEthIsCurrency0);
        c.manager.initialize(c.key, SQRT_PRICE_1_1);
    }

    /// @notice Same as `_deployChain` with gETH as currency0.
    function _deployChain(uint8 index, address rc, uint32 remoteDomain) internal returns (GemelChain memory) {
        return _deployChain(index, rc, remoteDomain, true);
    }

    /// @notice Everything except pool initialisation.
    function _deployContracts(uint8 index, address rc, uint32 remoteDomain, bool gEthIsCurrency0)
        internal
        returns (GemelChain memory c)
    {
        c.manager = IPoolManager(deployCode("PoolManager.sol:PoolManager", abi.encode(address(this))));
        c.swapRouter = new PoolSwapTest(c.manager);
        c.lpRouter = new PoolModifyLiquidityTest(c.manager);

        // Token addresses are pinned so either token can be made currency0.
        address gEthAt = gEthIsCurrency0 ? _lowTokenAddress(index) : _highTokenAddress(index);
        address usdcAt = gEthIsCurrency0 ? _highTokenAddress(index) : _lowTokenAddress(index);
        deployCodeTo("GemelToken.sol:GemelToken", abi.encode(address(this)), gEthAt);
        deployCodeTo("MockUSDC.sol:MockUSDC", "", usdcAt);
        c.gEth = GemelToken(gEthAt);
        c.usdc = MockUSDC(usdcAt);

        c.proxy = new MockCallbackProxy();
        c.messenger = new MockTokenMessenger(c.usdc);

        address hookAt = _hookAddress(index);
        deployCodeTo(
            "GemelHook.sol:GemelHook",
            abi.encode(
                c.manager,
                address(c.proxy),
                rc,
                c.gEth,
                IERC20(address(c.usdc)),
                address(c.messenger),
                remoteDomain,
                address(this)
            ),
            hookAt
        );
        c.hook = GemelHook(payable(hookAt));
        c.gEth.setHook(hookAt);
        c.key = c.hook.poolKey();

        vm.label(address(c.manager), string.concat("PoolManager#", vm.toString(index)));
        vm.label(address(c.swapRouter), string.concat("SwapRouter#", vm.toString(index)));
        vm.label(address(c.lpRouter), string.concat("LpRouter#", vm.toString(index)));
        vm.label(gEthAt, string.concat("gETH#", vm.toString(index)));
        vm.label(usdcAt, string.concat("USDC#", vm.toString(index)));
        vm.label(address(c.proxy), string.concat("CallbackProxy#", vm.toString(index)));
        vm.label(address(c.messenger), string.concat("TokenMessenger#", vm.toString(index)));
        vm.label(hookAt, string.concat("GemelHook#", vm.toString(index)));
    }

    /// @notice Mints gETH (owner seed mint, capped at 1,000 gETH per token) and USDC to `who`,
    ///         and approves the swap router for both.
    function _fund(GemelChain memory c, address who, uint256 gEthAmount, uint256 usdcAmount) internal {
        if (gEthAmount > 0) c.gEth.ownerMint(who, gEthAmount);
        if (usdcAmount > 0) c.usdc.mint(who, usdcAmount);
        vm.startPrank(who);
        c.gEth.approve(address(c.swapRouter), type(uint256).max);
        c.usdc.approve(address(c.swapRouter), type(uint256).max);
        vm.stopPrank();
    }

    /// @notice The swap hook data: who receives the fill, the minimum out, and the deadline (0 = market).
    function _hookData(address recipient, uint128 minOut, uint40 deadline) internal pure returns (bytes memory) {
        return abi.encode(recipient, minOut, deadline);
    }

    /// @notice Direction flag for a buy (pay USDC) or a sell (pay gETH) on this chain's pool.
    function _zeroForOne(GemelChain memory c, bool isBuy) internal pure returns (bool) {
        address input = isBuy ? address(c.usdc) : address(c.gEth);
        return Currency.unwrap(c.key.currency0) == input;
    }

    /// @notice Exact-input swap through the router as `trader`. Makes exactly one external call,
    ///         so it can follow `vm.expectRevert`.
    function _swapExactIn(GemelChain memory c, address trader, bool isBuy, uint256 amountIn, bytes memory hookData)
        internal
        returns (BalanceDelta)
    {
        return _swap(c, trader, _zeroForOne(c, isBuy), -int256(amountIn), hookData);
    }

    /// @notice Raw swap through the router as `trader` (negative `amountSpecified` = exact input).
    function _swap(GemelChain memory c, address trader, bool zeroForOne, int256 amountSpecified, bytes memory hookData)
        internal
        returns (BalanceDelta)
    {
        SwapParams memory params = SwapParams({
            zeroForOne: zeroForOne,
            amountSpecified: amountSpecified,
            sqrtPriceLimitX96: zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT
        });
        vm.prank(trader);
        return c.swapRouter
            .swap(c.key, params, PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), hookData);
    }

    /// @notice Expect a revert raised inside a hook entrypoint, as the PoolManager wraps it.
    function _expectHookRevert(GemelChain memory c, bytes4 hookFunction, bytes memory reason) internal {
        vm.expectRevert(
            abi.encodeWithSelector(
                CustomRevert.WrappedError.selector,
                address(c.hook),
                hookFunction,
                reason,
                abi.encodeWithSelector(Hooks.HookCallFailed.selector)
            )
        );
    }

    function _hookAddress(uint8 index) internal pure returns (address) {
        return address((uint160(0x4444) << 144) | (uint160(index) << 14) | HOOK_FLAGS);
    }

    function _lowTokenAddress(uint8 index) internal pure returns (address) {
        return address((uint160(0x1000) << 144) | uint160(index));
    }

    function _highTokenAddress(uint8 index) internal pure returns (address) {
        return address((uint160(0xF000) << 144) | uint160(index));
    }
}
