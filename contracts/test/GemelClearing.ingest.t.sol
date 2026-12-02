// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test, Vm} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {AbstractPayer} from "@reactive/src/base/AbstractPayer.sol";
import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {ISubscriptionService} from "@reactive/src/interfaces/ISubscriptionService.sol";

import {Asset} from "../src/GemelTypes.sol";
import {IGemelClearing} from "../src/interfaces/IGemelClearing.sol";
import {GemelClearing} from "../src/clearing/GemelClearing.sol";
import {Book} from "../src/clearing/Book.sol";
import {MockSystem, MockSystemLib, VmEtch} from "./utils/MockSystem.sol";
import {GemelClearingHarness} from "./utils/GemelClearingHarness.sol";

/// @notice Records which handler each routed event reached, with its decoded arguments.
contract RoutingProbe is GemelClearingHarness {
    event Routed(bytes call);

    constructor(address owner_) GemelClearingHarness(owner_) {}

    function _onLateReclaim(uint8 chain, uint64 orderId) internal override {
        emit Routed(abi.encode("LateReclaim", chain, orderId));
    }

    function _onSettlementApplied(uint8 chain, uint64 settleId, uint8 filled, uint8 refunded, uint8 skipped)
        internal
        override
    {
        emit Routed(abi.encode("SettlementApplied", chain, settleId, filled, refunded, skipped));
    }

    function _onFillSkipped(uint8 chain, uint64 orderId, uint64 settleId, uint8 reason) internal override {
        emit Routed(abi.encode("FillSkipped", chain, orderId, settleId, reason));
    }

    function _onLiquidityDeposited(uint8 chain, uint64 depositId, address lp, uint128 baseAmount, uint128 quoteAmount)
        internal
        override
    {
        emit Routed(abi.encode("LiquidityDeposited", chain, depositId, lp, baseAmount, quoteAmount));
    }

    function _onWithdrawRequested(
        uint8 chain,
        uint64 withdrawId,
        address lp,
        uint128 shares,
        uint128 minBase,
        uint128 minQuote
    ) internal override {
        emit Routed(abi.encode("WithdrawRequested", chain, withdrawId, lp, shares, minBase, minQuote));
    }

    function _onLpPaid(uint8 chain, uint64 opId, address lp, uint128 baseAmount, uint128 quoteAmount)
        internal
        override
    {
        emit Routed(abi.encode("LpPaid", chain, opId, lp, baseAmount, quoteAmount));
    }

    function _onLpPayFailed(uint8 chain, uint64 opId) internal override {
        emit Routed(abi.encode("LpPayFailed", chain, opId));
    }

    function _onTeleportedOut(uint8 chain, uint64 teleportId, uint128 amount) internal override {
        emit Routed(abi.encode("TeleportedOut", chain, teleportId, amount));
    }

    function _onTeleportedIn(uint8 chain, uint64 teleportId, uint128 amount) internal override {
        emit Routed(abi.encode("TeleportedIn", chain, teleportId, amount));
    }

    function _onTeleportFailed(uint8 chain, uint64 teleportId, uint8 reason) internal override {
        emit Routed(abi.encode("TeleportFailed", chain, teleportId, reason));
    }

    function _onUsdcBridgedOut(uint8 chain, uint64 bridgeId, uint128 amount) internal override {
        emit Routed(abi.encode("UsdcBridgedOut", chain, bridgeId, amount));
    }

    function _onUsdcAbsorbed(uint8 chain, uint64 bridgeId, uint128 amount) internal override {
        emit Routed(abi.encode("UsdcAbsorbed", chain, bridgeId, amount));
    }

    function _onBridgeFailed(uint8 chain, uint64 bridgeId, uint8 reason) internal override {
        emit Routed(abi.encode("BridgeFailed", chain, bridgeId, reason));
    }

    function _onUsdcMinted(uint8 chain, address mintToken, uint256 amount, uint256 feeCollected) internal override {
        emit Routed(abi.encode("UsdcMinted", chain, mintToken, amount, feeCollected));
    }

    function _onCronTick(uint256 blockNumber) internal override {
        emit Routed(abi.encode("CronTick", blockNumber));
    }
}

contract GemelClearingIngestTest is Test {
    address internal constant SYSTEM = 0x8888888888888888888888888888888888888888;
    address internal constant CRON = 0x0000000000000000000000000000000000fffFfF;
    uint256 internal constant CRON1 = 0xf02d6ea5c22a71cffe930a4523fcb4f129be6c804db50e4202fb4e0b07ccb514;
    uint256 internal constant IGNORE = 0xa65f96fc951c35ead38878e0f0b7a3c744a6f5ccc1476b313353ce31712313ad;
    uint256 internal constant MINT_AND_WITHDRAW = 0x50c55e915134d457debfa58eb6f4342956f8b0616d51a89a3659360178e1ab63;

    uint256 internal constant BASE_ID = 84532;
    uint256 internal constant UNI_ID = 1301;
    uint40 internal constant T0 = 1_700_000_000;
    uint256 internal constant ORIGIN_BLOCK = 4_242;

    // Topic0 of every hook event, from the event signatures rather than the interface under test.
    uint256 internal constant ORDER_PLACED =
        uint256(keccak256("OrderPlaced(uint64,address,bool,uint128,uint128,uint40,uint40)"));
    uint256 internal constant ORDER_RECLAIMED = uint256(keccak256("OrderReclaimed(uint64)"));
    uint256 internal constant SETTLEMENT_APPLIED = uint256(keccak256("SettlementApplied(uint64,uint8,uint8,uint8)"));
    uint256 internal constant FILL_SKIPPED = uint256(keccak256("FillSkipped(uint64,uint64,uint8)"));
    uint256 internal constant LIQUIDITY_DEPOSITED =
        uint256(keccak256("LiquidityDeposited(uint64,address,uint128,uint128)"));
    uint256 internal constant WITHDRAW_REQUESTED =
        uint256(keccak256("WithdrawRequested(uint64,address,uint128,uint128,uint128)"));
    uint256 internal constant LP_PAID = uint256(keccak256("LpPaid(uint64,address,uint128,uint128)"));
    uint256 internal constant LP_PAY_FAILED = uint256(keccak256("LpPayFailed(uint64)"));
    uint256 internal constant TELEPORTED_OUT = uint256(keccak256("TeleportedOut(uint64,uint128)"));
    uint256 internal constant TELEPORTED_IN = uint256(keccak256("TeleportedIn(uint64,uint128)"));
    uint256 internal constant TELEPORT_FAILED = uint256(keccak256("TeleportFailed(uint64,uint8)"));
    uint256 internal constant USDC_BRIDGED_OUT = uint256(keccak256("UsdcBridgedOut(uint64,uint128)"));
    uint256 internal constant USDC_ABSORBED = uint256(keccak256("UsdcAbsorbed(uint64,uint128)"));
    uint256 internal constant BRIDGE_FAILED = uint256(keccak256("BridgeFailed(uint64,uint8)"));

    MockSystem internal sys;
    GemelClearing internal rc;
    address internal owner;
    address internal hook0;
    address internal hook1;
    address internal messenger0;
    address internal messenger1;
    address internal alice;

    function setUp() public {
        vm.warp(T0);
        vm.roll(100);
        sys = MockSystemLib.install(VmEtch(address(vm)));
        owner = makeAddr("owner");
        hook0 = makeAddr("hook0");
        hook1 = makeAddr("hook1");
        messenger0 = makeAddr("messenger0");
        messenger1 = makeAddr("messenger1");
        alice = makeAddr("alice");
        rc = new GemelClearing(owner);
        _configure(rc);
    }

    // ---------------------------------------------------------------- ingest

    function test_orderPlaced_storedAndOrderSeenEmitted() public {
        IReactive.LogRecord memory l = _orderLog(UNI_ID, hook1, 7, true, 250e6, 0.1e18, T0 + 600);

        vm.expectEmit(true, true, false, true, address(rc));
        emit IGemelClearing.OrderSeen(1, 7, l.txHash, ORIGIN_BLOCK);
        _react(l);

        Book.Rec memory r = rc.orderOf(1, 7);
        assertEq(r.orderId, 7);
        assertEq(r.chain, 1);
        assertTrue(r.isBuy);
        assertEq(r.amountIn, 250e6);
        assertEq(r.minOut, 0.1e18);
        assertEq(r.deadline, T0 + 600);
        assertEq(r.placedAt, T0);
        assertEq(r.arrivalBlock, 100);
        assertEq(r.state, Book.OPEN);
        assertEq(r.amountOut, 0);
        assertEq(r.settleId, 0);
        assertEq(rc.openCount(), 1);
        assertEq(rc.restingCount(), 0);

        // Same id on the other chain is a different order.
        assertEq(rc.orderOf(0, 7).state, Book.NONE);
        _react(_orderLog(BASE_ID, hook0, 7, false, 0.5e18, 900e6, 0));
        Book.Rec memory s = rc.orderOf(0, 7);
        assertEq(s.chain, 0);
        assertFalse(s.isBuy);
        assertEq(s.amountIn, 0.5e18);
        assertEq(s.deadline, 0);
        assertEq(rc.openCount(), 2);
    }

    function test_duplicateOrderPlaced_ignored() public {
        IReactive.LogRecord memory l = _orderLog(BASE_ID, hook0, 3, true, 100e6, 0, 0);
        _react(l);

        // A replay, and a conflicting copy of the same id, change nothing and emit nothing.
        IReactive.LogRecord memory conflicting = _orderLog(BASE_ID, hook0, 3, false, 9e18, 1, T0 + 60);
        vm.roll(105);
        vm.recordLogs();
        _react(l);
        _react(conflicting);
        assertEq(vm.getRecordedLogs().length, 0);

        Book.Rec memory r = rc.orderOf(0, 3);
        assertTrue(r.isBuy);
        assertEq(r.amountIn, 100e6);
        assertEq(r.arrivalBlock, 100);
        assertEq(rc.openCount(), 1);
    }

    function test_reclaimOpenOrder_removed() public {
        _react(_orderLog(BASE_ID, hook0, 1, true, 100e6, 0, 0));
        _react(_orderLog(UNI_ID, hook1, 1, false, 1e18, 0, 0));
        assertEq(rc.openCount(), 2);

        // A reclaim for an order the book never saw is ignored.
        _react(_reclaimLog(BASE_ID, hook0, 99));
        assertEq(rc.openCount(), 2);
        assertEq(rc.orderOf(0, 99).state, Book.NONE);

        _react(_reclaimLog(BASE_ID, hook0, 1));
        assertEq(rc.openCount(), 1);
        assertEq(rc.orderOf(0, 1).state, Book.DONE);
        assertTrue(rc.cronActive());

        _react(_reclaimLog(UNI_ID, hook1, 1));
        assertEq(rc.openCount(), 0);
        assertEq(rc.orderOf(1, 1).state, Book.DONE);
        assertFalse(rc.cronActive());
        assertFalse(_cronSubscribed(address(rc)));

        // The closed record stays as a tombstone: a replayed OrderPlaced cannot reopen it.
        _react(_orderLog(BASE_ID, hook0, 1, true, 100e6, 0, 0));
        assertEq(rc.openCount(), 0);
        assertEq(rc.orderOf(0, 1).state, Book.DONE);
        assertFalse(rc.cronActive());
    }

    function test_reclaimRestingOrder_removedFromRestingSet() public {
        GemelClearingHarness h = _harness();
        for (uint64 id = 1; id <= 3; ++id) {
            _reactOn(h, _orderLog(BASE_ID, hook0, id, true, 100e6, 0.05e18, T0 + 600));
        }
        h.rest(0, 1);
        h.rest(0, 2);
        h.rest(0, 3);
        assertEq(h.restingCount(), 3);
        assertEq(h.openCount(), 0);
        // Resting orders never keep Cron1 alive; the next reaction turns it off.
        _reactOn(h, _cronLog(101));
        assertFalse(h.cronActive());

        _reactOn(h, _reclaimLog(BASE_ID, hook0, 1));
        assertEq(h.restingCount(), 2);
        assertEq(h.orderOf(0, 1).state, Book.DONE);
        uint72[] memory keys = h.restingKeys();
        assertEq(keys[0], Book.keyOf(0, 3));
        assertEq(keys[1], Book.keyOf(0, 2));
        assertFalse(h.cronActive());
    }

    // ---------------------------------------------------------------- Cron1

    function test_firstOrder_subscribesCron_once() public {
        assertFalse(rc.cronActive());
        assertFalse(_cronSubscribed(address(rc)));

        vm.expectCall(
            SYSTEM,
            abi.encodeCall(ISubscriptionService.subscribe, (block.chainid, CRON, CRON1, IGNORE, IGNORE, IGNORE)),
            1
        );
        _react(_orderLog(BASE_ID, hook0, 1, true, 100e6, 0, 0));
        assertTrue(rc.cronActive());
        assertTrue(_cronSubscribed(address(rc)));

        _react(_orderLog(UNI_ID, hook1, 1, true, 100e6, 0, 0));
        _react(_orderLog(BASE_ID, hook0, 2, false, 1e18, 0, 0));
        _react(_cronLog(101));
        assertTrue(rc.cronActive());
        assertTrue(_cronSubscribed(address(rc)));
    }

    function test_cronUnsubscribes_whenQueueEmpties() public {
        GemelClearingHarness h = _harness();
        _reactOn(h, _orderLog(BASE_ID, hook0, 1, true, 100e6, 0, 0));
        _reactOn(h, _orderLog(UNI_ID, hook1, 2, true, 100e6, 0, 0));
        assertTrue(h.cronActive());

        (bool found, uint256 key) = h.popOpen();
        assertTrue(found);
        assertEq(key, Book.keyOf(0, 1));
        assertEq(h.orderOf(0, 1).state, Book.SETTLING);
        _reactOn(h, _cronLog(101));
        assertTrue(h.cronActive());

        (found, key) = h.popOpen();
        assertTrue(found);
        assertEq(key, Book.keyOf(1, 2));
        assertEq(h.openCount(), 0);
        // The flag only follows the work at the end of a reaction.
        assertTrue(h.cronActive());

        vm.expectCall(
            SYSTEM,
            abi.encodeCall(ISubscriptionService.unsubscribe, (block.chainid, CRON, CRON1, IGNORE, IGNORE, IGNORE)),
            1
        );
        _reactOn(h, _cronLog(102));
        assertFalse(h.cronActive());
        assertFalse(_cronSubscribed(address(h)));

        // A stray tick after the unsubscribe changes nothing and does not unsubscribe twice.
        _reactOn(h, _cronLog(103));
        assertFalse(h.cronActive());

        (found,) = h.popOpen();
        assertFalse(found);
    }

    function test_popOpen_skipsRemovedOrders() public {
        GemelClearingHarness h = _harness();
        for (uint64 id = 1; id <= 5; ++id) {
            _reactOn(h, _orderLog(BASE_ID, hook0, id, true, 100e6, 0, 0));
        }
        _reactOn(h, _reclaimLog(BASE_ID, hook0, 1));
        _reactOn(h, _reclaimLog(BASE_ID, hook0, 2));
        h.rest(0, 4);
        assertEq(h.openCount(), 2);

        (bool found, uint256 key) = h.popOpen();
        assertTrue(found);
        assertEq(key, Book.keyOf(0, 3));
        (found, key) = h.popOpen();
        assertTrue(found);
        assertEq(key, Book.keyOf(0, 5));
        (found,) = h.popOpen();
        assertFalse(found);
        assertEq(h.openCount(), 0);
        assertEq(h.restingCount(), 1);
    }

    function test_cronSubscribeFailure_keepsOrder_retriesNextReaction() public {
        vm.mockCallRevert(SYSTEM, abi.encodeWithSelector(ISubscriptionService.subscribe.selector), "busy");
        _react(_orderLog(BASE_ID, hook0, 1, true, 100e6, 0, 0));
        assertEq(rc.openCount(), 1);
        assertFalse(rc.cronActive());

        vm.clearMockedCalls();
        _react(_orderLog(BASE_ID, hook0, 2, true, 100e6, 0, 0));
        assertTrue(rc.cronActive());
        assertTrue(_cronSubscribed(address(rc)));
        assertEq(rc.openCount(), 2);
    }

    // ---------------------------------------------------------------- routing

    function test_unknownEvent_ignoredNoRevert() public {
        _react(_orderLog(BASE_ID, hook0, 1, true, 100e6, 0, 0));

        IReactive.LogRecord[] memory logs = new IReactive.LogRecord[](5);
        // An event the hook does not have.
        logs[0] = _log(BASE_ID, hook0, uint256(keccak256("Transfer(address,address,uint256)")), 1, 2, "");
        // A messenger event other than MintAndWithdraw.
        logs[1] = _log(BASE_ID, messenger0, ORDER_PLACED, 1, 2, abi.encode(true, 1, 1, 0, T0));
        // A MintAndWithdraw to someone other than the hook.
        logs[2] = _log(BASE_ID, messenger0, MINT_AND_WITHDRAW, uint160(alice), 0, abi.encode(uint256(10e6), uint256(0)));
        // A Cron topic other than Cron1, and Cron1 from another chain.
        logs[3] = _log(block.chainid, CRON, uint256(keccak256("Cron10(uint256)")), 101, 0, "");
        logs[4] = _log(BASE_ID, CRON, CRON1, 101, 0, "");
        _expectIgnored(address(rc), logs);
        assertEq(rc.openCount(), 1);
    }

    function test_unknownChainOrContract_ignored() public {
        IReactive.LogRecord[] memory logs = new IReactive.LogRecord[](4);
        // Unknown chain carrying a known hook address.
        logs[0] = _orderLog(1, hook0, 1, true, 100e6, 0, 0);
        // Known chain, unknown contract.
        logs[1] = _orderLog(BASE_ID, makeAddr("impostor"), 1, true, 100e6, 0, 0);
        // The other chain's hook seen on this chain.
        logs[2] = _orderLog(BASE_ID, hook1, 1, true, 100e6, 0, 0);
        // The Reactive chain itself is not a configured chain.
        logs[3] = _orderLog(block.chainid, hook0, 1, true, 100e6, 0, 0);
        _expectIgnored(address(rc), logs);
        assertEq(rc.openCount(), 0);
        assertFalse(rc.cronActive());

        // The same order from its own chain and hook is taken.
        _react(_orderLog(BASE_ID, hook0, 1, true, 100e6, 0, 0));
        assertEq(rc.openCount(), 1);
    }

    function test_react_onlySystem() public {
        IReactive.LogRecord memory l = _orderLog(BASE_ID, hook0, 1, true, 100e6, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, address(this), SYSTEM));
        rc.react(l);
        vm.prank(hook0);
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, hook0, SYSTEM));
        rc.react(l);
        assertEq(rc.openCount(), 0);

        _react(l);
        assertEq(rc.openCount(), 1);
    }

    function test_routesEveryEventToItsHandler() public {
        RoutingProbe p = new RoutingProbe(owner);
        _configure(p);
        address usdc = makeAddr("usdc");

        _expectRouted(
            p,
            _log(UNI_ID, hook1, SETTLEMENT_APPLIED, 9, 0, abi.encode(uint8(3), uint8(1), uint8(2))),
            abi.encode("SettlementApplied", uint8(1), uint64(9), uint8(3), uint8(1), uint8(2))
        );
        _expectRouted(
            p,
            _log(BASE_ID, hook0, FILL_SKIPPED, 11, 9, abi.encode(uint8(3))),
            abi.encode("FillSkipped", uint8(0), uint64(11), uint64(9), uint8(3))
        );
        _expectRouted(
            p,
            _log(BASE_ID, hook0, LIQUIDITY_DEPOSITED, 4, uint160(alice), abi.encode(uint128(2e18), uint128(4000e6))),
            abi.encode("LiquidityDeposited", uint8(0), uint64(4), alice, uint128(2e18), uint128(4000e6))
        );
        _expectRouted(
            p,
            _log(
                UNI_ID,
                hook1,
                WITHDRAW_REQUESTED,
                5,
                uint160(alice),
                abi.encode(uint128(1e18), uint128(0.4e18), uint128(800e6))
            ),
            abi.encode("WithdrawRequested", uint8(1), uint64(5), alice, uint128(1e18), uint128(0.4e18), uint128(800e6))
        );
        _expectRouted(
            p,
            _log(UNI_ID, hook1, LP_PAID, 6, uint160(alice), abi.encode(uint128(1e18), uint128(2000e6))),
            abi.encode("LpPaid", uint8(1), uint64(6), alice, uint128(1e18), uint128(2000e6))
        );
        _expectRouted(p, _log(BASE_ID, hook0, LP_PAY_FAILED, 6, 0, ""), abi.encode("LpPayFailed", uint8(0), uint64(6)));
        _expectRouted(
            p,
            _log(BASE_ID, hook0, TELEPORTED_OUT, 12, 0, abi.encode(uint128(3e18))),
            abi.encode("TeleportedOut", uint8(0), uint64(12), uint128(3e18))
        );
        _expectRouted(
            p,
            _log(UNI_ID, hook1, TELEPORTED_IN, 12, 0, abi.encode(uint128(3e18))),
            abi.encode("TeleportedIn", uint8(1), uint64(12), uint128(3e18))
        );
        _expectRouted(
            p,
            _log(BASE_ID, hook0, TELEPORT_FAILED, 13, 0, abi.encode(uint8(1))),
            abi.encode("TeleportFailed", uint8(0), uint64(13), uint8(1))
        );
        _expectRouted(
            p,
            _log(UNI_ID, hook1, USDC_BRIDGED_OUT, 14, 0, abi.encode(uint128(500e6))),
            abi.encode("UsdcBridgedOut", uint8(1), uint64(14), uint128(500e6))
        );
        _expectRouted(
            p,
            _log(BASE_ID, hook0, USDC_ABSORBED, 14, 0, abi.encode(uint128(499e6))),
            abi.encode("UsdcAbsorbed", uint8(0), uint64(14), uint128(499e6))
        );
        _expectRouted(
            p,
            _log(UNI_ID, hook1, BRIDGE_FAILED, 15, 0, abi.encode(uint8(3))),
            abi.encode("BridgeFailed", uint8(1), uint64(15), uint8(3))
        );
        _expectRouted(
            p,
            _log(
                BASE_ID, messenger0, MINT_AND_WITHDRAW, uint160(hook0), uint160(usdc), abi.encode(499e6, uint256(1e6))
            ),
            abi.encode("UsdcMinted", uint8(0), usdc, uint256(499e6), uint256(1e6))
        );
        _expectRouted(p, _cronLog(777), abi.encode("CronTick", uint256(777)));

        // Mints to anyone but the hook, or reported by the other chain's messenger, reach no handler.
        IReactive.LogRecord[] memory strays = new IReactive.LogRecord[](2);
        strays[0] =
            _log(BASE_ID, messenger0, MINT_AND_WITHDRAW, uint160(alice), uint160(usdc), abi.encode(10e6, uint256(0)));
        strays[1] =
            _log(BASE_ID, messenger1, MINT_AND_WITHDRAW, uint160(hook0), uint160(usdc), abi.encode(10e6, uint256(0)));
        _expectIgnored(address(p), strays);

        // A reclaim reaching an order already in a settlement is handed on; a closed one is not.
        _reactOn(p, _orderLog(UNI_ID, hook1, 5, true, 100e6, 0, 0));
        _reactOn(p, _orderLog(UNI_ID, hook1, 6, true, 100e6, 0, 0));
        p.popOpen();
        _expectRouted(p, _reclaimLog(UNI_ID, hook1, 5), abi.encode("LateReclaim", uint8(1), uint64(5)));
        _reactOn(p, _reclaimLog(UNI_ID, hook1, 6));
        vm.recordLogs();
        _reactOn(p, _reclaimLog(UNI_ID, hook1, 6));
        assertEq(vm.getRecordedLogs().length, 0);
    }

    // ---------------------------------------------------------------- configuration

    function test_configureChain_subscribesAllTopics() public view {
        uint256[14] memory topics = _hookTopics();
        for (uint256 i; i < topics.length; ++i) {
            assertTrue(sys.isSubscribed(address(rc), BASE_ID, hook0, topics[i], IGNORE, IGNORE, IGNORE));
            assertTrue(sys.isSubscribed(address(rc), UNI_ID, hook1, topics[i], IGNORE, IGNORE, IGNORE));
            assertFalse(sys.isSubscribed(address(rc), BASE_ID, hook1, topics[i], IGNORE, IGNORE, IGNORE));
        }
        assertEq(MINT_AND_WITHDRAW, uint256(keccak256("MintAndWithdraw(address,uint256,address,uint256)")));
        assertTrue(
            sys.isSubscribed(address(rc), BASE_ID, messenger0, MINT_AND_WITHDRAW, uint160(hook0), IGNORE, IGNORE)
        );
        assertTrue(sys.isSubscribed(address(rc), UNI_ID, messenger1, MINT_AND_WITHDRAW, uint160(hook1), IGNORE, IGNORE));
        assertFalse(sys.isSubscribed(address(rc), BASE_ID, messenger0, MINT_AND_WITHDRAW, IGNORE, IGNORE, IGNORE));

        (uint64 chainId, address hook, address messenger) = rc.lanes(1);
        assertEq(chainId, UNI_ID);
        assertEq(hook, hook1);
        assertEq(messenger, messenger1);
    }

    function test_configureChain_twice_reverts() public {
        vm.prank(owner);
        vm.expectRevert(GemelClearing.AlreadyConfigured.selector);
        rc.configureChain(0, 11155111, makeAddr("hook2"), messenger0);

        GemelClearing fresh = new GemelClearing(owner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        fresh.configureChain(0, BASE_ID, hook0, messenger0);

        vm.startPrank(owner);
        vm.expectRevert(GemelClearing.BadChainIndex.selector);
        fresh.configureChain(2, BASE_ID, hook0, messenger0);
        vm.expectRevert(GemelClearing.BadChainId.selector);
        fresh.configureChain(0, 0, hook0, messenger0);
        vm.expectRevert(GemelClearing.ZeroAddress.selector);
        fresh.configureChain(0, BASE_ID, address(0), messenger0);
        vm.expectRevert(GemelClearing.ZeroAddress.selector);
        fresh.configureChain(0, BASE_ID, hook0, address(0));

        fresh.configureChain(0, BASE_ID, hook0, messenger0);
        vm.expectRevert(GemelClearing.AlreadyConfigured.selector);
        fresh.configureChain(0, BASE_ID, hook0, messenger0);
        // One chain id cannot back both indices.
        vm.expectRevert(GemelClearing.BadChainId.selector);
        fresh.configureChain(1, BASE_ID, hook1, messenger1);
        vm.stopPrank();
    }

    function test_ownerSettings() public {
        assertEq(rc.batchBlocks(), 1);
        assertFalse(rc.paused());

        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        rc.setBatchBlocks(2);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        rc.setPaused(true);

        vm.startPrank(owner);
        vm.expectRevert(GemelClearing.BadBatchBlocks.selector);
        rc.setBatchBlocks(0);
        vm.expectRevert(GemelClearing.BadBatchBlocks.selector);
        rc.setBatchBlocks(11);
        rc.setBatchBlocks(10);
        rc.setPaused(true);
        vm.stopPrank();
        assertEq(rc.batchBlocks(), 10);
        assertTrue(rc.paused());

        // The ledger starts empty.
        (uint256 base, uint256 quote) = rc.reserves();
        assertEq(base, 0);
        assertEq(quote, 0);
        assertEq(rc.custodyOf(1, Asset.Quote), 0);
        assertEq(rc.sharesOf(alice), 0);
        assertEq(rc.totalShares(), 0);
    }

    // ---------------------------------------------------------------- gas

    /// @dev Measured as a whole reaction transaction, including the 21,000 base and calldata cost.
    function test_ingestGas_under150k() public {
        uint256 used = _gasOf(_orderLog(BASE_ID, hook0, 1, true, 100e6, 0.05e18, T0 + 600));
        assertTrue(rc.cronActive());
        emit log_named_uint("OrderPlaced reaction, first order (incl. Cron1 subscribe)", used);
        assertLt(used, 150_000);

        used = _gasOf(_orderLog(UNI_ID, hook1, 1, false, 1e18, 1900e6, 0));
        emit log_named_uint("OrderPlaced reaction, Cron1 already on", used);
        assertLt(used, 150_000);

        // Worst later case: the queue drained and Cron1 went off, and the next order opens a fresh queue slot.
        _react(_reclaimLog(BASE_ID, hook0, 1));
        _react(_reclaimLog(UNI_ID, hook1, 1));
        assertFalse(rc.cronActive());
        used = _gasOf(_orderLog(BASE_ID, hook0, 2, true, 100e6, 0, 0));
        assertTrue(rc.cronActive());
        emit log_named_uint("OrderPlaced reaction, Cron1 back on, new queue slot", used);
        assertLt(used, 150_000);
    }

    // ---------------------------------------------------------------- helpers

    function _configure(GemelClearing c) internal {
        vm.startPrank(owner);
        c.configureChain(0, BASE_ID, hook0, messenger0);
        c.configureChain(1, UNI_ID, hook1, messenger1);
        vm.stopPrank();
    }

    function _harness() internal returns (GemelClearingHarness h) {
        h = new GemelClearingHarness(owner);
        _configure(h);
    }

    function _react(IReactive.LogRecord memory l) internal {
        _reactOn(rc, l);
    }

    function _reactOn(GemelClearing c, IReactive.LogRecord memory l) internal {
        vm.prank(SYSTEM);
        c.react(l);
    }

    function _gasOf(IReactive.LogRecord memory l) internal returns (uint256) {
        _react(l);
        return vm.lastFrameGas().gasTotalUsed;
    }

    function _expectRouted(RoutingProbe p, IReactive.LogRecord memory l, bytes memory call) internal {
        vm.expectEmit(address(p));
        emit RoutingProbe.Routed(call);
        _reactOn(p, l);
    }

    /// @dev Each log must be accepted without a revert, a storage write or an event.
    function _expectIgnored(address c, IReactive.LogRecord[] memory logs) internal {
        for (uint256 i; i < logs.length; ++i) {
            vm.record();
            vm.recordLogs();
            _reactOn(GemelClearing(payable(c)), logs[i]);
            (, bytes32[] memory writes) = vm.accesses(c);
            assertEq(writes.length, 0, "storage written");
            assertEq(vm.getRecordedLogs().length, 0, "event emitted");
        }
    }

    function _log(uint256 chainId, address source, uint256 topic0, uint256 topic1, uint256 topic2, bytes memory data)
        internal
        pure
        returns (IReactive.LogRecord memory l)
    {
        l.chainId = chainId;
        l.contractAddress = source;
        l.topic0 = topic0;
        l.topic1 = topic1;
        l.topic2 = topic2;
        l.data = data;
        l.blockNumber = ORIGIN_BLOCK;
        l.txHash = uint256(keccak256(abi.encode(chainId, source, topic0, topic1)));
    }

    function _orderLog(
        uint256 chainId,
        address hook,
        uint64 orderId,
        bool isBuy,
        uint128 amountIn,
        uint128 minOut,
        uint40 deadline
    ) internal view returns (IReactive.LogRecord memory) {
        return _log(
            chainId,
            hook,
            ORDER_PLACED,
            orderId,
            uint160(alice),
            abi.encode(isBuy, amountIn, minOut, deadline, uint40(T0))
        );
    }

    function _reclaimLog(uint256 chainId, address hook, uint64 orderId)
        internal
        pure
        returns (IReactive.LogRecord memory)
    {
        return _log(chainId, hook, ORDER_RECLAIMED, orderId, 0, "");
    }

    function _cronLog(uint256 blockNumber) internal view returns (IReactive.LogRecord memory) {
        return _log(block.chainid, CRON, CRON1, blockNumber, 0, "");
    }

    function _cronSubscribed(address c) internal view returns (bool) {
        return sys.isSubscribed(c, block.chainid, CRON, CRON1, IGNORE, IGNORE, IGNORE);
    }

    function _hookTopics() internal pure returns (uint256[14] memory) {
        return [
            ORDER_PLACED,
            ORDER_RECLAIMED,
            SETTLEMENT_APPLIED,
            FILL_SKIPPED,
            LIQUIDITY_DEPOSITED,
            WITHDRAW_REQUESTED,
            LP_PAID,
            LP_PAY_FAILED,
            TELEPORTED_OUT,
            TELEPORTED_IN,
            TELEPORT_FAILED,
            USDC_BRIDGED_OUT,
            USDC_ABSORBED,
            BRIDGE_FAILED
        ];
    }
}
