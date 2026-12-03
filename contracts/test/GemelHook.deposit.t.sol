// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {IGemelHook} from "../src/interfaces/IGemelHook.sol";
import {GemelHook} from "../src/hook/GemelHook.sol";
import {GemelFixture} from "./utils/GemelFixture.sol";

/// @notice R44: the hook takes no dust deposits. Each nonzero leg of a deposit is at least 0.001 gETH or 1 USDC;
///         a dust deposit would only be refunded, and each one is work for the clearing contract.
contract GemelHookDepositTest is GemelFixture {
    GemelChain internal c;
    address internal alice;

    function setUp() public {
        vm.warp(1_700_000_000);
        c = _deployChain(0, makeAddr("rc"), 10);
        alice = makeAddr("alice");
        c.gEth.ownerMint(alice, 10e18);
        c.usdc.mint(alice, 10_000e6);
        vm.startPrank(alice);
        c.gEth.approve(address(c.hook), type(uint256).max);
        c.usdc.approve(address(c.hook), type(uint256).max);
        vm.stopPrank();
    }

    function test_deposit_minimums() public view {
        assertEq(c.hook.MIN_DEPOSIT_BASE(), 1e15);
        assertEq(c.hook.MIN_DEPOSIT_QUOTE(), 1e6);
    }

    function test_deposit_dustLegRefused() public {
        vm.startPrank(alice);
        vm.expectRevert(GemelHook.DepositTooSmall.selector);
        c.hook.deposit(1, 0);
        vm.expectRevert(GemelHook.DepositTooSmall.selector);
        c.hook.deposit(0, 1);
        vm.expectRevert(GemelHook.DepositTooSmall.selector);
        c.hook.deposit(1e15 - 1, 0);
        vm.expectRevert(GemelHook.DepositTooSmall.selector);
        c.hook.deposit(0, 1e6 - 1);
        // A dust leg is refused even beside a large one.
        vm.expectRevert(GemelHook.DepositTooSmall.selector);
        c.hook.deposit(1e18, 1);
        vm.expectRevert(GemelHook.DepositTooSmall.selector);
        c.hook.deposit(1, 1_000e6);
        vm.expectRevert(GemelHook.ZeroDeposit.selector);
        c.hook.deposit(0, 0);
        vm.stopPrank();
        assertEq(c.gEth.balanceOf(alice), 10e18);
        assertEq(c.usdc.balanceOf(alice), 10_000e6);
    }

    function test_deposit_atTheMinimumsAccepted() public {
        uint64 id = c.hook.nextDepositId();
        vm.startPrank(alice);
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.LiquidityDeposited(id, alice, 1e15, 0);
        c.hook.deposit(1e15, 0);
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.LiquidityDeposited(id + 1, alice, 0, 1e6);
        c.hook.deposit(0, 1e6);
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.LiquidityDeposited(id + 2, alice, 1e15, 1e6);
        c.hook.deposit(1e15, 1e6);
        vm.stopPrank();
        assertEq(c.gEth.balanceOf(alice), 10e18 - 2e15);
        assertEq(c.usdc.balanceOf(alice), 10_000e6 - 2e6);
    }
}
