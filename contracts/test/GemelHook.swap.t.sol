// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

import {Asset} from "../src/GemelTypes.sol";
import {IGemelHook} from "../src/interfaces/IGemelHook.sol";
import {GemelHook} from "../src/hook/GemelHook.sol";
import {MockUSDC} from "./utils/MockUSDC.sol";
import {GemelFixture} from "./utils/GemelFixture.sol";

contract GemelHookSwapTest is GemelFixture {
    uint40 internal constant T0 = 1_700_000_000;
    uint32 internal constant UNICHAIN_DOMAIN = 10;
    uint32 internal constant BASE_DOMAIN = 6;

    GemelChain internal c;
    address internal rc;
    address internal trader;
    address internal recipient;

    function setUp() public {
        vm.warp(T0);
        rc = makeAddr("rc");
        trader = makeAddr("trader");
        recipient = makeAddr("recipient");
        c = _deployChain(0, rc, UNICHAIN_DOMAIN);
        _fund(c, trader, 10e18, 10_000e6);
    }

    // ---------------------------------------------------------------- swaps

    function test_swap_recordsOrderAndHoldsClaims() public {
        uint256 usdcBefore = c.usdc.balanceOf(trader);
        uint256 gEthBefore = c.gEth.balanceOf(trader);

        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.OrderPlaced(1, recipient, true, 100e6, 0.04e18, 0, T0);
        _swapExactIn(c, trader, true, 100e6, _hookData(recipient, 0.04e18, 0));

        GemelHook.Order memory o = c.hook.orders(1);
        assertEq(o.recipient, recipient);
        assertTrue(o.isBuy);
        assertEq(o.amountIn, 100e6);
        assertEq(o.minOut, 0.04e18);
        assertEq(o.deadline, 0);
        assertEq(o.placedAt, T0);
        assertEq(o.status, c.hook.STATUS_PENDING());
        assertEq(o.status, 1);
        assertEq(c.hook.nextOrderId(), 2);

        // The input sits in the PoolManager as the hook's ERC-6909 claims.
        assertEq(c.hook.custody(Asset.Quote), 100e6);
        assertEq(c.hook.custody(Asset.Base), 0);
        assertEq(c.manager.balanceOf(address(c.hook), uint256(uint160(address(c.usdc)))), 100e6);
        assertEq(c.usdc.balanceOf(address(c.manager)), 100e6);
        assertEq(c.usdc.balanceOf(address(c.hook)), 0);

        // The swapper paid exactly the input and received nothing yet.
        assertEq(c.usdc.balanceOf(trader), usdcBefore - 100e6);
        assertEq(c.gEth.balanceOf(trader), gEthBefore);
        assertEq(c.gEth.balanceOf(recipient), 0);
        assertEq(c.usdc.balanceOf(recipient), 0);
    }

    function test_swap_sellSide_isBuyFalse() public {
        uint40 deadline = T0 + 600;
        uint256 usdcBefore = c.usdc.balanceOf(trader);
        uint256 gEthBefore = c.gEth.balanceOf(trader);

        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.OrderPlaced(1, recipient, false, 1e18, 2_000e6, deadline, T0);
        _swapExactIn(c, trader, false, 1e18, _hookData(recipient, 2_000e6, deadline));

        GemelHook.Order memory o = c.hook.orders(1);
        assertFalse(o.isBuy);
        assertEq(o.amountIn, 1e18);
        assertEq(o.minOut, 2_000e6);
        assertEq(o.deadline, deadline);
        assertEq(o.status, 1);

        assertEq(c.hook.custody(Asset.Base), 1e18);
        assertEq(c.hook.custody(Asset.Quote), 0);
        assertEq(c.gEth.balanceOf(trader), gEthBefore - 1e18);
        assertEq(c.usdc.balanceOf(trader), usdcBefore);
    }

    function test_swap_idsStartAtOneAndIncrement() public {
        assertEq(c.hook.nextOrderId(), 1);
        assertEq(c.hook.orders(0).status, 0);

        _swapExactIn(c, trader, true, 100e6, _hookData(recipient, 0, 0));
        _swapExactIn(c, trader, false, 0.5e18, _hookData(recipient, 0, 0));
        _swapExactIn(c, trader, true, 7e6, _hookData(trader, 0, T0 + 1));

        assertEq(c.hook.nextOrderId(), 4);
        assertTrue(c.hook.orders(1).isBuy);
        assertFalse(c.hook.orders(2).isBuy);
        assertEq(c.hook.orders(3).recipient, trader);
        assertEq(c.hook.orders(4).status, 0);
        assertEq(c.hook.custody(Asset.Quote), 107e6);
        assertEq(c.hook.custody(Asset.Base), 0.5e18);
    }

    function test_swap_revertsWithoutHookData() public {
        bytes memory missing = abi.encodeWithSelector(GemelHook.MissingHookData.selector);

        _expectHookRevert(c, IHooks.beforeSwap.selector, missing);
        _swapExactIn(c, trader, true, 100e6, "");

        _expectHookRevert(c, IHooks.beforeSwap.selector, missing);
        _swapExactIn(c, trader, true, 100e6, abi.encode(recipient, uint128(0)));

        _expectHookRevert(c, IHooks.beforeSwap.selector, missing);
        _swapExactIn(c, trader, true, 100e6, abi.encode(recipient, uint128(0), uint40(0), uint256(0)));

        assertEq(c.hook.nextOrderId(), 1);
        assertEq(c.hook.custody(Asset.Quote), 0);
    }

    function test_swap_revertsZeroRecipient() public {
        _expectHookRevert(c, IHooks.beforeSwap.selector, abi.encodeWithSelector(GemelHook.BadRecipient.selector));
        _swapExactIn(c, trader, true, 100e6, _hookData(address(0), 0, 0));
    }

    function test_swap_revertsHookOrPoolManagerAsRecipient() public {
        bytes memory bad = abi.encodeWithSelector(GemelHook.BadRecipient.selector);

        _expectHookRevert(c, IHooks.beforeSwap.selector, bad);
        _swapExactIn(c, trader, true, 100e6, _hookData(address(c.hook), 0, 0));

        _expectHookRevert(c, IHooks.beforeSwap.selector, bad);
        _swapExactIn(c, trader, false, 1e18, _hookData(address(c.manager), 0, 0));

        assertEq(c.hook.nextOrderId(), 1);
        assertEq(c.hook.custody(Asset.Quote), 0);
        assertEq(c.hook.custody(Asset.Base), 0);
    }

    function test_swap_revertsExactOutput() public {
        _expectHookRevert(
            c, IHooks.beforeSwap.selector, abi.encodeWithSelector(GemelHook.ExactOutputNotSupported.selector)
        );
        _swap(c, trader, _zeroForOne(c, true), int256(100e6), _hookData(recipient, 0, 0));

        _expectHookRevert(
            c, IHooks.beforeSwap.selector, abi.encodeWithSelector(GemelHook.ExactOutputNotSupported.selector)
        );
        _swap(c, trader, _zeroForOne(c, false), int256(1e18), _hookData(recipient, 0, 0));

        assertEq(c.hook.nextOrderId(), 1);
    }

    function test_swap_revertsBadDeadline() public {
        bytes memory bad = abi.encodeWithSelector(GemelHook.BadDeadline.selector);
        uint40[3] memory deadlines = [T0 - 1, T0, T0 + 3601];
        for (uint256 i; i < deadlines.length; i++) {
            _expectHookRevert(c, IHooks.beforeSwap.selector, bad);
            _swapExactIn(c, trader, true, 100e6, _hookData(recipient, 0, deadlines[i]));
        }
        assertEq(c.hook.nextOrderId(), 1);

        // The window is (now, now + 1 hour].
        _swapExactIn(c, trader, true, 100e6, _hookData(recipient, 0, T0 + 1));
        _swapExactIn(c, trader, true, 100e6, _hookData(recipient, 0, T0 + 3600));
        assertEq(c.hook.orders(2).deadline, T0 + 3600);
    }

    function test_swap_revertsBelowMinimumSize() public {
        bytes memory tooSmall = abi.encodeWithSelector(GemelHook.OrderTooSmall.selector);

        _expectHookRevert(c, IHooks.beforeSwap.selector, tooSmall);
        _swapExactIn(c, trader, true, 0.1e6 - 1, _hookData(recipient, 0, 0));

        _expectHookRevert(c, IHooks.beforeSwap.selector, tooSmall);
        _swapExactIn(c, trader, false, 1e14 - 1, _hookData(recipient, 0, 0));

        assertEq(c.hook.nextOrderId(), 1);
        assertEq(c.hook.custody(Asset.Quote), 0);
        assertEq(c.hook.custody(Asset.Base), 0);

        // The minimums themselves are accepted: 0.1 USDC to buy, 0.0001 gETH to sell.
        assertEq(c.hook.MIN_BUY_IN(), 0.1e6);
        assertEq(c.hook.MIN_SELL_IN(), 1e14);
        _swapExactIn(c, trader, true, 0.1e6, _hookData(recipient, 0, 0));
        _swapExactIn(c, trader, false, 1e14, _hookData(recipient, 0, 0));
        assertEq(c.hook.orders(1).amountIn, 0.1e6);
        assertEq(c.hook.orders(2).amountIn, 1e14);
    }

    // ---------------------------------------------------------------- pool

    function test_init_rejectsOtherPool() public {
        GemelChain memory fresh = _deployContracts(1, rc, BASE_DOMAIN, true);
        bytes memory wrong = abi.encodeWithSelector(GemelHook.WrongPool.selector);
        bytes4 initFn = IHooks.beforeInitialize.selector;

        // A different quote token.
        MockUSDC other = new MockUSDC();
        PoolKey memory k = _sortedKey(address(fresh.gEth), address(other), fresh.hook);
        _expectHookRevert(fresh, initFn, wrong);
        fresh.manager.initialize(k, SQRT_PRICE_1_1);

        // The right tokens with a fee.
        k = fresh.hook.poolKey();
        k.fee = 3000;
        _expectHookRevert(fresh, initFn, wrong);
        fresh.manager.initialize(k, SQRT_PRICE_1_1);

        // The right tokens with another tick spacing.
        k = fresh.hook.poolKey();
        k.tickSpacing = 60;
        _expectHookRevert(fresh, initFn, wrong);
        fresh.manager.initialize(k, SQRT_PRICE_1_1);

        // Keys the PoolManager itself would refuse are refused by the hook too.
        k = fresh.hook.poolKey();
        k.hooks = IHooks(address(0xBEEF));
        vm.prank(address(fresh.manager));
        vm.expectRevert(GemelHook.WrongPool.selector);
        fresh.hook.beforeInitialize(address(this), k, SQRT_PRICE_1_1);

        k = fresh.hook.poolKey();
        (k.currency0, k.currency1) = (k.currency1, k.currency0);
        vm.prank(address(fresh.manager));
        vm.expectRevert(GemelHook.WrongPool.selector);
        fresh.hook.beforeInitialize(address(this), k, SQRT_PRICE_1_1);

        // The Gemel key initialises, exactly once.
        fresh.manager.initialize(fresh.key, SQRT_PRICE_1_1);
        vm.prank(address(fresh.manager));
        vm.expectRevert(GemelHook.WrongPool.selector);
        fresh.hook.beforeInitialize(address(this), fresh.key, SQRT_PRICE_1_1);
    }

    function test_addLiquidity_reverts() public {
        _expectHookRevert(
            c, IHooks.beforeAddLiquidity.selector, abi.encodeWithSelector(GemelHook.NoNativeLiquidity.selector)
        );
        c.lpRouter
            .modifyLiquidity(
                c.key, ModifyLiquidityParams({tickLower: -60, tickUpper: 60, liquidityDelta: 1e18, salt: 0}), ""
            );
    }

    function test_orientation_independentOfAddressOrder() public {
        GemelChain memory flipped = _deployChain(1, rc, BASE_DOMAIN, false);
        assertEq(Currency.unwrap(c.key.currency0), address(c.gEth));
        assertEq(Currency.unwrap(flipped.key.currency1), address(flipped.gEth));
        assertEq(Currency.unwrap(flipped.hook.currencyFor(Asset.Base)), address(flipped.gEth));
        assertEq(Currency.unwrap(flipped.hook.currencyFor(Asset.Quote)), address(flipped.usdc));

        _fund(flipped, trader, 1e18, 100e6);
        // Paying USDC is zeroForOne here and oneForZero on the default chain; both are buys.
        assertTrue(_zeroForOne(flipped, true));
        assertFalse(_zeroForOne(c, true));

        vm.expectEmit(true, true, false, true, address(flipped.hook));
        emit IGemelHook.OrderPlaced(1, recipient, true, 100e6, 0, 0, T0);
        _swapExactIn(flipped, trader, true, 100e6, _hookData(recipient, 0, 0));

        vm.expectEmit(true, true, false, true, address(flipped.hook));
        emit IGemelHook.OrderPlaced(2, recipient, false, 1e18, 0, 0, T0);
        _swapExactIn(flipped, trader, false, 1e18, _hookData(recipient, 0, 0));

        assertTrue(flipped.hook.orders(1).isBuy);
        assertFalse(flipped.hook.orders(2).isBuy);
        assertEq(flipped.hook.custody(Asset.Quote), 100e6);
        assertEq(flipped.hook.custody(Asset.Base), 1e18);

        // Same trade on the default orientation records the same order.
        _swapExactIn(c, trader, true, 100e6, _hookData(recipient, 0, 0));
        assertTrue(c.hook.orders(1).isBuy);
        assertEq(c.hook.custody(Asset.Quote), 100e6);
    }

    // ---------------------------------------------------------------- wiring

    function test_permissions_matchAddressFlags() public view {
        Hooks.Permissions memory p = c.hook.getHookPermissions();
        assertTrue(p.beforeInitialize);
        assertTrue(p.beforeAddLiquidity);
        assertTrue(p.beforeSwap);
        assertTrue(p.beforeSwapReturnDelta);
        assertFalse(p.afterInitialize);
        assertFalse(p.beforeRemoveLiquidity);
        assertFalse(p.afterAddLiquidity);
        assertFalse(p.afterRemoveLiquidity);
        assertFalse(p.afterSwap);
        assertFalse(p.beforeDonate);
        assertFalse(p.afterDonate);
        assertFalse(p.afterSwapReturnDelta);
        assertFalse(p.afterAddLiquidityReturnDelta);
        assertFalse(p.afterRemoveLiquidityReturnDelta);
        assertEq(uint160(address(c.hook)) & Hooks.ALL_HOOK_MASK, HOOK_FLAGS);
    }

    function test_constructor_wiring() public view {
        assertEq(address(c.hook.poolManager()), address(c.manager));
        assertEq(address(c.hook.gEth()), address(c.gEth));
        assertEq(address(c.hook.usdc()), address(c.usdc));
        assertEq(c.hook.tokenMessenger(), address(c.messenger));
        assertEq(c.hook.remoteDomain(), UNICHAIN_DOMAIN);
        assertEq(c.hook.owner(), address(this));
        assertEq(address(c.hook._SERVICE_PROVIDER()), address(c.proxy));
        assertEq(c.hook._CALLBACK_SENDER(), rc);

        PoolKey memory k = c.hook.poolKey();
        assertEq(Currency.unwrap(k.currency0), address(c.gEth));
        assertEq(Currency.unwrap(k.currency1), address(c.usdc));
        assertEq(k.fee, 0);
        assertEq(k.tickSpacing, 1);
        assertEq(address(k.hooks), address(c.hook));
    }

    function test_setRemoteHook_ownerOnlyOnce() public {
        address remote = makeAddr("remote");

        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, trader));
        vm.prank(trader);
        c.hook.setRemoteHook(remote);

        vm.expectRevert(GemelHook.ZeroAddress.selector);
        c.hook.setRemoteHook(address(0));

        c.hook.setRemoteHook(remote);
        assertEq(c.hook.remoteHook(), remote);

        vm.expectRevert(GemelHook.RemoteHookAlreadySet.selector);
        c.hook.setRemoteHook(makeAddr("other"));
    }

    function test_constructor_rejectsBadTokensAndMessenger() public {
        address gEth = address(c.gEth);
        address usdc = address(c.usdc);
        address messenger = address(c.messenger);

        (bool ok, bytes memory err) = _tryDeployHook(gEth, gEth, messenger);
        assertFalse(ok);
        assertEq(err, abi.encodeWithSelector(GemelHook.BadTokens.selector));

        (ok, err) = _tryDeployHook(address(0), usdc, messenger);
        assertFalse(ok);
        assertEq(err, abi.encodeWithSelector(GemelHook.BadTokens.selector));

        (ok, err) = _tryDeployHook(gEth, usdc, address(0));
        assertFalse(ok);
        assertEq(err, abi.encodeWithSelector(GemelHook.ZeroAddress.selector));

        (ok,) = _tryDeployHook(gEth, usdc, messenger);
        assertTrue(ok);
    }

    /// @dev Runs the hook's creation code at a flag-carrying address and returns the raw outcome.
    function _tryDeployHook(address gEth, address usdc, address messenger) internal returns (bool, bytes memory) {
        address target = _hookAddress(9);
        bytes memory args =
            abi.encode(c.manager, address(c.proxy), rc, gEth, usdc, messenger, UNICHAIN_DOMAIN, address(this));
        vm.etch(target, abi.encodePacked(vm.getCode("GemelHook.sol:GemelHook"), args));
        return target.call("");
    }

    function _sortedKey(address a, address b, GemelHook hook) internal pure returns (PoolKey memory) {
        if (b < a) (a, b) = (b, a);
        return PoolKey(Currency.wrap(a), Currency.wrap(b), 0, 1, IHooks(address(hook)));
    }
}
