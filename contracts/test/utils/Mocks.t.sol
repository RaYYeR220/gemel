// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test, Vm} from "forge-std/Test.sol";
import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";
import {MockSystem, MockSystemLib, VmEtch} from "./MockSystem.sol";
import {MockCallbackProxy} from "./MockCallbackProxy.sol";
import {MockTokenMessenger} from "./MockTokenMessenger.sol";
import {MockUSDC} from "./MockUSDC.sol";

contract Target {
    address public got;
    uint256 public second;

    function cb(address rvmId, uint256 x) external {
        got = rvmId;
        second = x;
    }

    function boom(address, uint256) external pure {
        revert("nope");
    }
}

contract MocksTest is Test {
    MockSystem sys;

    function setUp() public {
        sys = MockSystemLib.install(VmEtch(address(vm)));
    }

    function test_system_ignoresLowGas() public {
        ISystemContract.CallbackConfiguration_V_1_0 memory c =
            ISystemContract.CallbackConfiguration_V_1_0(1, address(0xBEEF), 99_999, hex"01");
        sys.requestCallbackV_1_0(c);
        assertEq(sys.queuedLength(), 0);
        c.gasLimit = 100_000;
        sys.requestCallbackV_1_0(c);
        assertEq(sys.queuedLength(), 1);
        assertEq(sys.drain().length, 1);
        assertEq(sys.queuedLength(), 0);
    }

    function test_system_subscribeUnsubscribe() public {
        sys.subscribe(1, address(2), 3, 4, 5, 6);
        assertTrue(sys.isSubscribed(address(this), 1, address(2), 3, 4, 5, 6));
        sys.unsubscribe(1, address(2), 3, 4, 5, 6);
        assertFalse(sys.isSubscribed(address(this), 1, address(2), 3, 4, 5, 6));
    }

    function test_proxy_overwritesFirstArg() public {
        MockCallbackProxy proxy = new MockCallbackProxy();
        Target t = new Target();
        address rc = makeAddr("rc");
        bool ok = proxy.deliver(address(t), abi.encodeCall(Target.cb, (address(0), 42)), rc, 200_000);
        assertTrue(ok);
        assertEq(t.got(), rc);
        assertEq(t.second(), 42);
    }

    function test_proxy_doesNotBubbleRevert() public {
        MockCallbackProxy proxy = new MockCallbackProxy();
        Target t = new Target();
        vm.expectEmit(true, false, false, true, address(proxy));
        emit MockCallbackProxy.CallbackDelivered(address(t), false);
        assertFalse(proxy.deliver(address(t), abi.encodeCall(Target.boom, (address(0), 1)), address(1), 200_000));
    }

    function test_messenger_burnEmitsRealTopic() public {
        MockUSDC usdc = new MockUSDC();
        MockTokenMessenger m = new MockTokenMessenger(usdc);
        usdc.mint(address(this), 1000e6);
        usdc.approve(address(m), 1000e6);
        vm.recordLogs();
        m.depositForBurnWithHook(1000e6, 7, bytes32(uint256(1)), address(usdc), bytes32(0), 1e6, 1000, hex"abcd");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == 0x0c8c1cbdc5190613ebd485511d4e2812cfa45eecb79d845893331fedad5130a5) found = true;
        }
        assertTrue(found);
        assertEq(usdc.balanceOf(address(this)), 0);
        assertEq(usdc.totalSupply(), 0);
        (uint256 amount,,,,,,,,) = m.lastBurn();
        assertEq(amount, 1000e6);
    }

    function test_messenger_revertsLikeReal() public {
        MockUSDC usdc = new MockUSDC();
        MockTokenMessenger m = new MockTokenMessenger(usdc);
        usdc.mint(address(this), 10e6);
        usdc.approve(address(m), 10e6);
        vm.expectRevert();
        m.depositForBurnWithHook(10e6, 7, bytes32(uint256(1)), address(usdc), bytes32(0), 1e6, 1000, "");
        vm.expectRevert();
        m.depositForBurnWithHook(10e6, 7, bytes32(0), address(usdc), bytes32(0), 1e6, 1000, hex"01");
        vm.expectRevert();
        m.depositForBurnWithHook(10e6, 7, bytes32(uint256(1)), address(usdc), bytes32(0), 10e6, 1000, hex"01");
        vm.expectRevert();
        m.depositForBurnWithHook(0, 7, bytes32(uint256(1)), address(usdc), bytes32(0), 0, 1000, hex"01");
    }

    function test_messenger_mintEmitsMintAndWithdraw() public {
        MockUSDC usdc = new MockUSDC();
        MockTokenMessenger m = new MockTokenMessenger(usdc);
        address r = makeAddr("r");
        vm.recordLogs();
        m.mintTo(r, 100e6, 1e6);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs[logs.length - 1].topics[0], 0x50c55e915134d457debfa58eb6f4342956f8b0616d51a89a3659360178e1ab63);
        assertEq(usdc.balanceOf(r), 99e6);
    }
}
