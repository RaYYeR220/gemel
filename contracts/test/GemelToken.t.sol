// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {GemelToken} from "../src/token/GemelToken.sol";

contract GemelTokenTest is Test {
    GemelToken token;
    address owner = makeAddr("owner");
    address hook = makeAddr("hook");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        token = new GemelToken(owner);
        vm.prank(owner);
        token.setHook(hook);
    }

    function test_metadata() public view {
        assertEq(token.name(), "Gemel ETH");
        assertEq(token.symbol(), "gETH");
        assertEq(token.decimals(), 18);
        assertEq(token.owner(), owner);
    }

    function test_constructor_zeroOwnerReverts() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new GemelToken(address(0));
    }

    function test_onlyHookMintsBurns() public {
        vm.prank(alice);
        vm.expectRevert(GemelToken.NotHook.selector);
        token.mint(alice, 1e18);

        vm.prank(owner);
        vm.expectRevert(GemelToken.NotHook.selector);
        token.mint(alice, 1e18);

        vm.prank(hook);
        token.mint(alice, 1e18);
        assertEq(token.balanceOf(alice), 1e18);

        vm.prank(alice);
        vm.expectRevert(GemelToken.NotHook.selector);
        token.burn(alice, 1e18);

        vm.prank(hook);
        token.burn(alice, 4e17);
        assertEq(token.balanceOf(alice), 6e17);
        assertEq(token.totalSupply(), 6e17);
    }

    function test_faucet_rateLimited() public {
        vm.prank(alice);
        token.faucet();
        assertEq(token.balanceOf(alice), 0.01e18);

        uint256 availableAt = block.timestamp + 3600;
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(GemelToken.FaucetCooldown.selector, availableAt));
        token.faucet();

        vm.warp(block.timestamp + 3599);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(GemelToken.FaucetCooldown.selector, availableAt));
        token.faucet();

        vm.warp(block.timestamp + 1);
        vm.prank(alice);
        token.faucet();
        assertEq(token.balanceOf(alice), 0.02e18);

        // other addresses are independent
        vm.prank(bob);
        token.faucet();
        assertEq(token.balanceOf(bob), 0.01e18);
    }

    function test_faucet_firstCallAtTimestampZero() public {
        vm.warp(0);
        vm.prank(alice);
        token.faucet();
        assertEq(token.balanceOf(alice), 0.01e18);
    }

    function test_setHook_once() public {
        GemelToken fresh = new GemelToken(owner);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        fresh.setHook(hook);

        vm.prank(owner);
        vm.expectRevert(GemelToken.ZeroAddress.selector);
        fresh.setHook(address(0));

        vm.expectEmit(address(fresh));
        emit GemelToken.HookSet(hook);
        vm.prank(owner);
        fresh.setHook(hook);
        assertEq(fresh.hook(), hook);

        vm.prank(owner);
        vm.expectRevert(GemelToken.HookAlreadySet.selector);
        fresh.setHook(bob);
    }

    function test_ownerMint_capped() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        token.ownerMint(alice, 1e18);

        vm.startPrank(owner);
        token.ownerMint(alice, 600e18);
        token.ownerMint(bob, 400e18);
        assertEq(token.ownerMinted(), 1_000e18);

        vm.expectRevert(GemelToken.SeedCapExceeded.selector);
        token.ownerMint(alice, 1);
        vm.stopPrank();

        assertEq(token.balanceOf(alice), 600e18);
        assertEq(token.balanceOf(bob), 400e18);
    }

    function test_ownerMint_capIsLifetimeNotSupply() public {
        vm.prank(owner);
        token.ownerMint(alice, 1_000e18);
        vm.prank(hook);
        token.burn(alice, 1_000e18);

        vm.prank(owner);
        vm.expectRevert(GemelToken.SeedCapExceeded.selector);
        token.ownerMint(alice, 1);
    }
}
