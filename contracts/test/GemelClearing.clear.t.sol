// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test, Vm} from "forge-std/Test.sol";
import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";

import {Asset, Fill, SkipReason} from "../src/GemelTypes.sol";
import {IGemelClearing} from "../src/interfaces/IGemelClearing.sol";
import {IGemelHook} from "../src/interfaces/IGemelHook.sol";
import {GemelClearing} from "../src/clearing/GemelClearing.sol";
import {Book} from "../src/clearing/Book.sol";
import {ClearingEngine} from "../src/clearing/ClearingEngine.sol";
import {Outbox} from "../src/clearing/Outbox.sol";
import {BatchMath, Clearing, MathOrder} from "../src/libraries/BatchMath.sol";
import {MockSystem, MockSystemLib, VmEtch} from "./utils/MockSystem.sol";
import {GemelClearingHarness} from "./utils/GemelClearingHarness.sol";

/// @notice Stand-in for the Reactive system contract when metering a reaction. On Lasna a callback request
///         costs about as much as an event carrying its payload; the recording mock instead stores every
///         payload, which would swamp the measurement.
contract MeterSystem {
    event CallbackRequested(uint256 chainId, address recipient, uint64 gasLimit, bytes payload);

    function subscribe(uint256, address, uint256, uint256, uint256, uint256) external {}

    function unsubscribe(uint256, address, uint256, uint256, uint256, uint256) external {}

    function requestCallbackV_1_0(ISystemContract.CallbackConfiguration_V_1_0 memory c) external {
        emit CallbackRequested(c.chainId, c.recipient, c.gasLimit, c.payload);
    }
}

contract GemelClearingClearTest is Test {
    address internal constant SYSTEM = 0x8888888888888888888888888888888888888888;
    address internal constant CRON = 0x0000000000000000000000000000000000fffFfF;
    uint256 internal constant CRON1 = 0xf02d6ea5c22a71cffe930a4523fcb4f129be6c804db50e4202fb4e0b07ccb514;

    uint256 internal constant BASE_ID = 84532;
    uint256 internal constant UNI_ID = 1301;
    uint40 internal constant T0 = 1_700_000_000;

    uint256 internal constant ORDER_PLACED =
        uint256(keccak256("OrderPlaced(uint64,address,bool,uint128,uint128,uint40,uint40)"));
    uint256 internal constant ORDER_RECLAIMED = uint256(keccak256("OrderReclaimed(uint64)"));
    uint256 internal constant SETTLEMENT_APPLIED = uint256(keccak256("SettlementApplied(uint64,uint8,uint8,uint8)"));
    uint256 internal constant FILL_SKIPPED = uint256(keccak256("FillSkipped(uint64,uint64,uint8)"));

    // 100 gETH and 200,000 USDC: a mid price of 2,000 USDC per gETH, split evenly across the two chains.
    uint128 internal constant RB = 100e18;
    uint128 internal constant RQ = 200_000e6;
    uint128 internal constant HALF_B = 50e18;
    uint128 internal constant HALF_Q = 100_000e6;
    uint24 internal constant FEE = 3000;

    MockSystem internal sys;
    GemelClearingHarness internal rc;
    /// @dev Order ids for `_staleEntries`, clear of every id the tests use.
    uint64 internal nextFiller = 5000;
    address internal owner;
    address internal hook0;
    address internal hook1;
    address internal messenger0;
    address internal messenger1;
    address internal alice;

    /// @dev One decoded `settle` callback request.
    struct Sent {
        uint8 chain;
        uint64 gasLimit;
        uint64 settleId;
        uint64 batchId;
        uint256 priceX96;
        Fill[] fills;
    }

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
        rc = new GemelClearingHarness(owner);
        vm.startPrank(owner);
        rc.configureChain(0, BASE_ID, hook0, messenger0);
        rc.configureChain(1, UNI_ID, hook1, messenger1);
        vm.stopPrank();
        rc.seedPool(RB, RQ, HALF_B, HALF_Q, HALF_B, HALF_Q);
    }

    // ---------------------------------------------------------------- harness and guards

    function test_seedReserves_viaHarness() public view {
        (uint256 b, uint256 q) = rc.reserves();
        assertEq(b, RB);
        assertEq(q, RQ);
        assertEq(rc.custodyOf(0, Asset.Base), HALF_B);
        assertEq(rc.custodyOf(1, Asset.Quote), HALF_Q);
        _assertBooksBalance();
    }

    function test_clearStep_onlySelf() public {
        vm.expectRevert(GemelClearing.OnlySelf.selector);
        rc.clearStep();
        vm.expectRevert(GemelClearing.OnlySelf.selector);
        rc.refundStep(type(uint64).max);
    }

    function test_engine_runsOnlyByDelegatecall() public {
        ClearingEngine engine = rc.engine();
        vm.expectRevert(ClearingEngine.NotDelegated.selector);
        engine.clearStep();
        vm.expectRevert(ClearingEngine.NotDelegated.selector);
        engine.refundStep(type(uint64).max);
        // Run by the clearing contract, the same step works on the clearing contract's storage.
        _place(0, 1, true, 1000e6, 0, 0);
        _tick();
        assertEq(rc.batchId(), 1);
        assertEq(engine.batchId(), 0);
    }

    function test_orderPlaced_wrongDataLength_ignored() public {
        bytes memory good = abi.encode(true, uint128(1000e6), uint128(0), uint40(0), uint40(T0));
        bytes memory short_ = new bytes(128);
        bytes memory long_ = bytes.concat(good, bytes32(0));
        for (uint256 i; i < 128; ++i) {
            short_[i] = good[i];
        }
        bytes[2] memory bad = [short_, long_];
        for (uint256 i; i < bad.length; ++i) {
            vm.record();
            vm.recordLogs();
            _react(_log(BASE_ID, hook0, ORDER_PLACED, 1, uint160(alice), bad[i]));
            (, bytes32[] memory writes) = vm.accesses(address(rc));
            assertEq(writes.length, 0, "storage written");
            assertEq(vm.getRecordedLogs().length, 0, "event emitted");
        }
        assertEq(rc.orderOf(0, 1).state, Book.NONE);
        assertEq(rc.openCount(), 0);

        // The well-formed copy of the same order is taken.
        _react(_log(BASE_ID, hook0, ORDER_PLACED, 1, uint160(alice), good));
        assertEq(rc.orderOf(0, 1).state, Book.OPEN);
    }

    function test_book_setState_validatesTransitions() public {
        _place(0, 1, true, 1000e6, 0, 0);

        // `to` is checked before anything else, including a move to the state the order is already in.
        _expectBadTransition(0, 1, Book.OPEN, Book.OPEN);
        _expectBadTransition(0, 1, Book.OPEN, Book.NONE);
        _expectBadTransition(0, 1, Book.OPEN, 6);
        // 9 would alias Resting → Open in a table indexed by from * 8 + to.
        _expectBadTransition(0, 1, Book.OPEN, 9);
        _expectBadTransition(0, 1, Book.OPEN, Book.REVERSED);
        // A key the book never saw.
        _expectBadTransition(0, 2, Book.NONE, Book.DONE);

        rc.setState(0, 1, Book.DONE);
        assertEq(rc.openCount(), 0);
        _expectBadTransition(0, 1, Book.DONE, Book.OPEN);
        _expectBadTransition(0, 1, Book.DONE, Book.SETTLING);
        rc.setState(0, 1, Book.REVERSED);
        _expectBadTransition(0, 1, Book.REVERSED, Book.DONE);
        _expectBadTransition(0, 1, Book.REVERSED, Book.OPEN);

        // Resting → Open queues the order again.
        _place(0, 3, true, 1000e6, 0.1e18, T0 + 600);
        rc.rest(0, 3);
        (, uint64 tailBefore) = rc.queueBounds();
        rc.setState(0, 3, Book.OPEN);
        (, uint64 tailAfter) = rc.queueBounds();
        assertEq(tailAfter, tailBefore + 1);
        assertEq(rc.openCount(), 1);
        assertEq(rc.restingCount(), 0);
        (bool found, uint256 key) = rc.popOpen();
        assertTrue(found);
        assertEq(key, Book.keyOf(0, 3));
        // Settling → Resting and Settling → Open are the retry moves.
        rc.setState(0, 3, Book.RESTING);
        assertEq(rc.restingCount(), 1);
    }

    // ---------------------------------------------------------------- batch window and selection

    function test_clear_waitsForBatchWindow() public {
        vm.prank(owner);
        rc.setBatchBlocks(2);

        _place(0, 1, true, 1000e6, 0, 0); // arrives in block 100
        _tick(); // block 101 = arrival + 1
        assertEq(sys.queuedLength(), 0);
        assertEq(rc.batchId(), 0);
        assertEq(rc.orderOf(0, 1).state, Book.OPEN);

        // An order arriving inside the window joins the same batch.
        _place(1, 1, false, 0.5e18, 0, 0); // block 101
        _tick(); // block 102 = arrival + 2
        Sent[] memory s = _sent();
        assertEq(s.length, 2);
        assertEq(rc.batchId(), 1);
        assertEq(s[0].batchId, 1);
        assertEq(s[1].batchId, 1);
        assertEq(rc.orderOf(0, 1).state, Book.SETTLING);
        assertEq(rc.orderOf(1, 1).state, Book.SETTLING);

        // With the default window of one block, an order clears in the very next block.
        vm.prank(owner);
        rc.setBatchBlocks(1);
        _place(0, 2, true, 1000e6, 0, 0);
        _tick();
        assertEq(_sent().length, 1);
        assertEq(rc.batchId(), 2);
    }

    function test_clear_sendsOneSettlePerChain_withUniformPrice() public {
        _place(0, 1, true, 1000e6, 0, 0); // market buy on Base
        _place(1, 1, false, 0.5e18, 0, 0); // market sell on Unichain
        _place(1, 2, true, 400e6, 0, 0); // market buy on Unichain

        MathOrder[] memory o = new MathOrder[](3);
        o[0] = MathOrder(true, 1000e6, 0);
        o[1] = MathOrder(false, 0.5e18, 0);
        o[2] = MathOrder(true, 400e6, 0);
        Clearing memory c = BatchMath.clear(o, RB, RQ, FEE);

        vm.expectEmit(address(rc));
        emit IGemelClearing.BatchCleared(
            1, c.priceX96, c.buyQuoteIn, c.sellBaseIn, c.ammBaseDelta, c.ammQuoteDelta, 3, 0
        );
        vm.expectEmit(address(rc));
        emit IGemelClearing.CallbackSent(Outbox.SETTLE, 1, 0, 1);
        vm.expectEmit(address(rc));
        emit IGemelClearing.CallbackSent(Outbox.SETTLE, 2, 1, 1);
        _tick();

        Sent[] memory s = _sent();
        assertEq(s.length, 2);
        // One callback per chain, both carrying the same batch and the same price.
        assertEq(s[0].chain, 0);
        assertEq(s[0].settleId, 1);
        assertEq(s[0].gasLimit, 300_000 + 110_000);
        assertEq(s[0].fills.length, 1);
        _assertFill(s[0].fills[0], 1, c.amountOut[0], false);
        assertEq(s[1].chain, 1);
        assertEq(s[1].settleId, 2);
        assertEq(s[1].gasLimit, 300_000 + 2 * 110_000);
        assertEq(s[1].fills.length, 2);
        _assertFill(s[1].fills[0], 1, c.amountOut[1], false);
        _assertFill(s[1].fills[1], 2, c.amountOut[2], false);
        for (uint256 i; i < 2; ++i) {
            assertEq(s[i].batchId, 1);
            assertEq(s[i].priceX96, c.priceX96);
        }

        // Reserves move by the curve's deltas; each chain's custody by what was paid in and out there.
        (uint256 rb, uint256 rq) = rc.reserves();
        assertEq(int256(rb), int256(uint256(RB)) + c.ammBaseDelta);
        assertEq(int256(rq), int256(uint256(RQ)) + c.ammQuoteDelta);
        assertEq(rc.custodyOf(0, Asset.Base), HALF_B - c.amountOut[0]);
        assertEq(rc.custodyOf(0, Asset.Quote), HALF_Q + 1000e6);
        assertEq(rc.custodyOf(1, Asset.Base), HALF_B + 0.5e18 - c.amountOut[2]);
        assertEq(rc.custodyOf(1, Asset.Quote), HALF_Q + 400e6 - c.amountOut[1]);
        _assertBooksBalance();

        // Per-chain payout demand: the first batch moves each average (seeded at 1/256 of a raw unit) 1/8 of the
        // way to what that chain paid out.
        assertEq(rc.demandOf(0, Asset.Base), 1 + (uint256(c.amountOut[0]) << 8) / 8);
        assertEq(rc.demandOf(1, Asset.Base), 1 + (uint256(c.amountOut[2]) << 8) / 8);
        assertEq(rc.demandOf(1, Asset.Quote), 1 + (uint256(c.amountOut[1]) << 8) / 8);
        assertEq(rc.demandOf(0, Asset.Quote), 1);

        // Every order is in its settlement, and each settlement is tracked until it is acknowledged.
        Book.Rec memory r = rc.orderOf(1, 2);
        assertEq(r.state, Book.SETTLING);
        assertEq(r.settleId, 2);
        // A fill's amount is kept in its record, where the trader's limit was.
        assertEq(r.minOut, c.amountOut[2]);
        assertEq(rc.settledOut(1, 2), c.amountOut[2]);
        assertEq(rc.orderOf(0, 1).settleId, 1);
        assertEq(rc.openCount(), 0);
        assertEq(rc.outboxLive(), 2);
        assertEq(rc.lastSettleId(), 2);
        Outbox.Entry memory e = rc.outboxOf(Outbox.SETTLE, 2);
        assertEq(e.kind, Outbox.SETTLE);
        assertEq(e.chain, 1);
        assertEq(e.attempts, 1);
        assertEq(e.count, 2);
        assertEq(e.sentBlock, vm.getBlockNumber());
        assertEq(e.ref, 1);
        assertEq(e.data, c.priceX96);

        // What is stored rebuilds exactly the payload that was sent, for a resend.
        for (uint256 i; i < 2; ++i) {
            (uint8 chain, uint64 batch, uint256 price, Fill[] memory fills) = rc.settlementOf(s[i].settleId);
            assertEq(chain, s[i].chain);
            assertEq(batch, s[i].batchId);
            assertEq(price, s[i].priceX96);
            assertEq(abi.encode(fills), abi.encode(s[i].fills));
        }
        assertTrue(rc.cronActive());
    }

    function test_clear_splitsCallbacksAt12Items() public {
        uint256 maxOpen = rc.MAX_OPEN_PER_CLEAR();
        uint256 total = 13;
        require(total <= maxOpen + Book.MAX_RESTING, "batch caps too small for the split");
        uint256 resting = total > maxOpen ? total - maxOpen : 0;

        // Thirteen limit buys on Base that all cross: the first ones rest, the rest wait in the queue.
        for (uint64 id = 1; id <= total; ++id) {
            _place(0, id, true, 100e6, 0.01e18, uint40(vm.getBlockTimestamp() + 600));
            if (id <= resting) rc.rest(0, id);
        }
        _tick();

        Sent[] memory s = _sent();
        assertEq(s.length, 2);
        assertEq(s[0].chain, 0);
        assertEq(s[1].chain, 0);
        assertEq(s[0].fills.length, 12);
        assertEq(s[1].fills.length, 1);
        assertEq(s[0].gasLimit, 300_000 + 12 * 110_000);
        assertEq(s[1].gasLimit, 300_000 + 110_000);
        assertEq(s[0].settleId + 1, s[1].settleId);
        assertEq(s[0].priceX96, s[1].priceX96);
        assertEq(s[0].batchId, s[1].batchId);
        for (uint64 id = 1; id <= total; ++id) {
            assertEq(rc.orderOf(0, id).state, Book.SETTLING);
        }
        assertEq(rc.restingCount(), 0);
        assertEq(rc.outboxLive(), 2);
        _assertBooksBalance();
    }

    function test_clear_skipsOrdersNearReclaimWindow() public {
        uint256 tickAt = vm.getBlockTimestamp() + 1; // the clearing tick's time
        // Market order: reclaim opens at placedAt + 420. Placed 360 s before the tick, that is 60 s away.
        _placeAt(0, 1, true, 1000e6, 0, 0, uint40(tickAt - 360));
        // The origin clock runs ahead of Lasna's: an order stamped 2 s in the RC's future is fresh, not stale.
        _placeAt(0, 2, true, 1000e6, 0, 0, uint40(tickAt + 2));
        // A limit order far from its window.
        _placeAt(0, 3, true, 1000e6, 0.1e18, uint40(tickAt + 3000), uint40(tickAt - 10));

        vm.warp(tickAt);
        assertEq(rc.refundReason(0, 1), rc.REFUND_RECLAIM_NEAR());
        assertEq(rc.refundReason(0, 2), rc.REFUND_NONE());
        assertEq(rc.refundReason(0, 3), rc.REFUND_NONE());
        vm.warp(tickAt - 1);
        _tick();

        Sent[] memory s = _sent();
        assertEq(s.length, 1);
        assertEq(s[0].fills.length, 3);
        // Fills first, then refunds: the near-window order is refunded, never filled.
        _assertFill(s[0].fills[2], 1, 0, true);
        assertEq(s[0].fills[0].orderId, 2);
        assertFalse(s[0].fills[0].refund);
        assertEq(s[0].fills[1].orderId, 3);
        assertFalse(s[0].fills[1].refund);

        // The curve only saw the two fills.
        MathOrder[] memory o = new MathOrder[](2);
        o[0] = MathOrder(true, 1000e6, 0);
        o[1] = MathOrder(true, 1000e6, 0.1e18);
        Clearing memory c = BatchMath.clear(o, RB, RQ, FEE);
        (uint256 rb, uint256 rq) = rc.reserves();
        assertEq(int256(rb), int256(uint256(RB)) + c.ammBaseDelta);
        assertEq(rq, RQ + 2000e6);

        // The reclaim-window rule is checked first and sits on its exact boundary.
        _placeAt(1, 1, true, 1000e6, 0, 0, uint40(vm.getBlockTimestamp() - 360));
        _placeAt(1, 2, true, 1000e6, 0, 0, uint40(vm.getBlockTimestamp() - 359));
        assertEq(rc.refundReason(1, 1), rc.REFUND_RECLAIM_NEAR());
        assertEq(rc.refundReason(1, 2), rc.REFUND_STALE_MARKET());
    }

    function test_clear_refundsStaleMarketOrder() public {
        uint256 tickAt = vm.getBlockTimestamp() + 1;
        _placeAt(0, 1, true, 1000e6, 0, 0, uint40(tickAt - 31)); // waited 31 s: refunded
        _placeAt(0, 2, true, 1000e6, 0, 0, uint40(tickAt - 30)); // waited 30 s: still fills
        _tick();

        Sent[] memory s = _sent();
        assertEq(s.length, 1);
        assertEq(s[0].fills.length, 2);
        MathOrder[] memory o = new MathOrder[](1);
        o[0] = MathOrder(true, 1000e6, 0);
        Clearing memory c = BatchMath.clear(o, RB, RQ, FEE);
        _assertFill(s[0].fills[0], 2, c.amountOut[0], false);
        _assertFill(s[0].fills[1], 1, 0, true);
        assertEq(s[0].priceX96, c.priceX96);

        // A refund moves no reserves and no custody: the trader's own input goes back.
        (uint256 rb, uint256 rq) = rc.reserves();
        assertEq(int256(rb), int256(uint256(RB)) + c.ammBaseDelta);
        assertEq(rq, RQ + 1000e6);
        assertEq(rc.custodyOf(0, Asset.Quote), HALF_Q + 1000e6);
        assertEq(rc.orderOf(0, 1).state, Book.SETTLING);
        assertEq(rc.orderOf(0, 1).flags & Book.REFUND, Book.REFUND);
        assertEq(rc.orderOf(0, 2).flags & Book.REFUND, 0);
        _assertBooksBalance();
    }

    function test_clear_refundsExpiredLimitOrder() public {
        uint256 tickAt = vm.getBlockTimestamp() + 1;
        _placeAt(1, 1, false, 1e18, 1000e6, uint40(tickAt), uint40(tickAt - 100)); // deadline reached at the tick
        _placeAt(1, 2, false, 1e18, 1000e6, uint40(tickAt + 1), uint40(tickAt - 100)); // one second left
        vm.warp(tickAt);
        assertEq(rc.refundReason(1, 1), rc.REFUND_EXPIRED());
        assertEq(rc.refundReason(1, 2), rc.REFUND_NONE());
        vm.warp(tickAt - 1);
        _tick();

        Sent[] memory s = _sent();
        assertEq(s.length, 1);
        assertEq(s[0].fills.length, 2);
        assertEq(s[0].fills[0].orderId, 2);
        assertFalse(s[0].fills[0].refund);
        _assertFill(s[0].fills[1], 1, 0, true);
    }

    function test_limitOrder_restsThenFills() public {
        // A buy capped at about 1,667 USDC per gETH does not cross a 2,000 market: it rests.
        _place(0, 1, true, 1000e6, 0.6e18, uint40(vm.getBlockTimestamp() + 600));
        _tick();
        assertEq(_sent().length, 0);
        assertEq(rc.orderOf(0, 1).state, Book.RESTING);
        assertEq(rc.restingCount(), 1);
        assertEq(rc.batchId(), 1);
        // Resting orders do not keep Cron1 alive.
        assertFalse(rc.cronActive());

        // A large sell drags the price (to about 1,430) under the limit and the resting buy fills with it.
        _place(1, 1, false, 40e18, 0, 0);
        assertTrue(rc.cronActive());
        _tick();
        Sent[] memory s = _sent();
        assertEq(s.length, 2);
        assertEq(rc.orderOf(0, 1).state, Book.SETTLING);
        assertEq(rc.restingCount(), 0);
        assertEq(s[0].chain, 0);
        assertGe(s[0].fills[0].amountOut, 0.6e18);
        _assertBooksBalance();
    }

    function test_restingFull_refundsNewLimitOrder() public {
        uint256 cap = Book.MAX_RESTING;
        for (uint64 id = 1; id <= cap; ++id) {
            _place(0, id, true, 100e6, 1e18, uint40(vm.getBlockTimestamp() + 600)); // never crosses
            rc.rest(0, id);
        }
        _place(1, 1, true, 100e6, 1e18, uint40(vm.getBlockTimestamp() + 600)); // would rest, but the set is full
        _tick();

        Sent[] memory s = _sent();
        assertEq(s.length, 1);
        assertEq(s[0].chain, 1);
        _assertFill(s[0].fills[0], 1, 0, true);
        assertEq(rc.restingCount(), cap);
    }

    // ---------------------------------------------------------------- custody feasibility

    function test_clear_custodyShortfall_ordersWait_andShortfallRecorded() public {
        // Base holds only 0.1 gETH; Unichain holds the rest.
        rc.seedPool(RB, RQ, 0.1e18, HALF_Q, RB - 0.1e18, HALF_Q);
        _place(0, 1, true, 2000e6, 0, 0); // wants about 1 gETH on Base
        _place(0, 2, true, 100e6, 0, 0); // wants about 0.05 gETH on Base
        _place(1, 1, false, 0.2e18, 0, 0); // pays USDC on Unichain

        MathOrder[] memory o = new MathOrder[](3);
        o[0] = MathOrder(true, 2000e6, 0);
        o[1] = MathOrder(true, 100e6, 0);
        o[2] = MathOrder(false, 0.2e18, 0);
        Clearing memory c1 = BatchMath.clear(o, RB, RQ, FEE);
        uint256 need = uint256(c1.amountOut[0]) + c1.amountOut[1] - 0.1e18;

        // The largest Base payout waits; the rest clears again without it.
        MathOrder[] memory o2 = new MathOrder[](2);
        o2[0] = o[1];
        o2[1] = o[2];
        Clearing memory c2 = BatchMath.clear(o2, RB, RQ, FEE);
        vm.expectEmit(address(rc));
        emit IGemelClearing.BatchCleared(
            1, c2.priceX96, c2.buyQuoteIn, c2.sellBaseIn, c2.ammBaseDelta, c2.ammQuoteDelta, 2, 1
        );
        _tick();

        assertEq(rc.shortfallOf(0, Asset.Base), need);
        assertEq(rc.shortfallOf(0, Asset.Quote), 0);
        assertEq(rc.shortfallOf(1, Asset.Base), 0);
        assertEq(rc.shortfallOf(1, Asset.Quote), 0);
        assertEq(rc.orderOf(0, 1).state, Book.OPEN);
        assertEq(rc.openCount(), 1);
        Sent[] memory s = _sent();
        assertEq(s.length, 2);
        _assertFill(s[0].fills[0], 2, c2.amountOut[0], false);
        _assertFill(s[1].fills[0], 1, c2.amountOut[1], false);
        assertEq(rc.custodyOf(0, Asset.Base), 0.1e18 - c2.amountOut[0]);
        // Demand counts what each chain was asked to pay, including the order that had to wait.
        assertEq(rc.demandOf(0, Asset.Base), 1 + ((uint256(c1.amountOut[0]) + c1.amountOut[1]) << 8) / 8);
        _assertBooksBalance();

        // Still short next block: the market order keeps waiting, and nothing is sent.
        _tick();
        assertEq(_sent().length, 0);
        assertEq(rc.orderOf(0, 1).state, Book.OPEN);

        // After 30 s of waiting it is refunded instead.
        vm.warp(T0 + 31);
        _tick();
        s = _sent();
        assertEq(s.length, 1);
        _assertFill(s[0].fills[0], 1, 0, true);
        assertEq(rc.openCount(), 0);
        _assertBooksBalance();
    }

    function test_shortfall_recordedPerChainAsset() public {
        // Base is short of gETH and Unichain of USDC.
        rc.seedPool(RB, RQ, 0.01e18, RQ - 10e6, RB - 0.01e18, 10e6);
        _place(0, 1, true, 1000e6, 0, 0);
        _place(1, 1, false, 1e18, 0, 0);

        MathOrder[] memory o = new MathOrder[](2);
        o[0] = MathOrder(true, 1000e6, 0);
        o[1] = MathOrder(false, 1e18, 0);
        Clearing memory c = BatchMath.clear(o, RB, RQ, FEE);
        _tick();

        assertEq(rc.shortfallOf(0, Asset.Base), c.amountOut[0] - 0.01e18);
        assertEq(rc.shortfallOf(1, Asset.Quote), c.amountOut[1] - 10e6);
        assertEq(rc.shortfallOf(0, Asset.Quote), 0);
        assertEq(rc.shortfallOf(1, Asset.Base), 0);
        // Both had to wait: nothing was paid and nothing moved.
        assertEq(_sent().length, 0);
        assertEq(rc.orderOf(0, 1).state, Book.OPEN);
        assertEq(rc.orderOf(1, 1).state, Book.OPEN);
        (uint256 rb, uint256 rq) = rc.reserves();
        assertEq(rb, RB);
        assertEq(rq, RQ);
    }

    // ---------------------------------------------------------------- acknowledgements and reversals

    function test_ack_finalizesOrders() public {
        _place(0, 1, true, 1000e6, 0, 0);
        _place(1, 1, false, 0.5e18, 0, 0);
        _tick();
        _sent();
        assertEq(rc.outboxLive(), 2);

        _ack(0, 1);
        assertEq(rc.orderOf(0, 1).state, Book.DONE);
        assertEq(rc.orderOf(0, 1).settleId, 1);
        assertEq(rc.outboxOf(Outbox.SETTLE, 1).kind, 0);
        assertEq(rc.outboxLive(), 1);
        assertEq(rc.orderOf(1, 1).state, Book.SETTLING);
        assertTrue(rc.cronActive());
        (,,, Fill[] memory left) = rc.settlementOf(1);
        assertEq(left.length, 0);

        // An acknowledgement from the wrong chain, or a replay, changes nothing.
        IReactive.LogRecord[] memory strays = new IReactive.LogRecord[](2);
        strays[0] = _log(BASE_ID, hook0, SETTLEMENT_APPLIED, 2, 0, abi.encode(uint8(1), uint8(0), uint8(0)));
        strays[1] = _log(BASE_ID, hook0, SETTLEMENT_APPLIED, 1, 0, abi.encode(uint8(1), uint8(0), uint8(0)));
        for (uint256 i; i < strays.length; ++i) {
            vm.record();
            vm.recordLogs();
            _react(strays[i]);
            (, bytes32[] memory writes) = vm.accesses(address(rc));
            assertEq(writes.length, 0, "storage written");
            assertEq(vm.getRecordedLogs().length, 0, "event emitted");
        }
        assertEq(rc.orderOf(1, 1).state, Book.SETTLING);

        _ack(1, 2);
        assertEq(rc.orderOf(1, 1).state, Book.DONE);
        assertEq(rc.outboxLive(), 0);
        // Nothing left to do: Cron1 goes off in the same reaction.
        assertFalse(rc.cronActive());

        // Closed orders stay as tombstones: a replayed OrderPlaced cannot reopen one.
        _place(0, 1, true, 1000e6, 0, 0);
        assertEq(rc.orderOf(0, 1).state, Book.DONE);
        assertEq(rc.openCount(), 0);
        _assertBooksBalance();
    }

    function test_fillSkipped_reversesAtBatchPrice() public {
        _place(0, 1, true, 1000e6, 0, 0);
        _place(1, 1, false, 0.5e18, 0, 0);
        _tick();
        Sent[] memory s = _sent();
        uint128 out = s[0].fills[0].amountOut;
        uint256 price = s[0].priceX96;
        (uint256 rb1, uint256 rq1) = rc.reserves();
        uint256 base0 = rc.custodyOf(0, Asset.Base);
        uint256 quote0 = rc.custodyOf(0, Asset.Quote);

        _skip(0, 1, 1, SkipReason.InsufficientCustody);
        // Too little custody on Base for the gETH it was to pay: that is recorded for the inventory policy.
        assertEq(rc.shortfallOf(0, Asset.Base), out);

        // The pool takes back the gETH it paid and gives back the USDC it took: no value moves at P.
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertEq(rb2, rb1 + out);
        assertEq(rq2, rq1 - 1000e6);
        uint256 valueAtP = (uint256(out) * price) >> 96;
        assertApproxEqAbs(valueAtP, 1000e6, 2);
        assertLe(valueAtP, 1000e6);
        assertEq(rc.custodyOf(0, Asset.Base), base0 + out);
        assertEq(rc.custodyOf(0, Asset.Quote), quote0 - 1000e6);
        _assertBooksBalance();

        // The order is back in the queue for another try, at no less than the fill it was refused; the other
        // chain's fill stands.
        Book.Rec memory r = rc.orderOf(0, 1);
        assertEq(r.state, Book.OPEN);
        assertEq(r.settleId, 0);
        assertEq(r.minOut, out);
        assertEq(rc.openCount(), 1);
        assertEq(rc.orderOf(1, 1).state, Book.SETTLING);

        // A repeat of the same skip, and the settlement's acknowledgement, leave it alone.
        _skip(0, 1, 1, SkipReason.InsufficientCustody);
        _ack(0, 1);
        assertEq(rc.orderOf(0, 1).state, Book.OPEN);
        (uint256 rb3,) = rc.reserves();
        assertEq(rb3, rb2);

        // The next batch fills it again under a new settlement, for no less than the fill it was refused.
        _tick();
        s = _sent();
        assertEq(s.length, 1);
        assertEq(s[0].settleId, 3);
        assertEq(s[0].batchId, 2);
        assertGe(s[0].fills[0].amountOut, out);
        assertEq(rc.orderOf(0, 1).settleId, 3);
        _assertBooksBalance();
    }

    function test_staleEchoes_leaveRetriedOrderAlone() public {
        _place(0, 1, true, 1000e6, 0, 0);
        _place(1, 1, false, 0.5e18, 0, 0);
        _tick();
        _sent();
        _skip(0, 1, 1, SkipReason.InsufficientCustody);
        // Retried and settled again, under settlement 3, before the first settlement's echoes arrive.
        _tick();
        assertEq(_sent()[0].settleId, 3);
        assertEq(rc.orderOf(0, 1).settleId, 3);
        (uint256 rb, uint256 rq) = rc.reserves();

        // A repeat of the old skip and the old settlement's acknowledgement do not touch the new settlement.
        _skip(0, 1, 1, SkipReason.InsufficientCustody);
        _ack(0, 1);
        Book.Rec memory r = rc.orderOf(0, 1);
        assertEq(r.state, Book.SETTLING);
        assertEq(r.settleId, 3);
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertEq(rb2, rb);
        assertEq(rq2, rq);
        assertEq(rc.outboxOf(Outbox.SETTLE, 1).kind, 0);

        _ack(0, 3);
        assertEq(rc.orderOf(0, 1).state, Book.DONE);
        _assertBooksBalance();
    }

    function test_refusals_countTowardStuck() public {
        _place(0, 1, true, 1000e6, 0, 0);
        _tick();
        _sent();
        _skip(0, 1, 1, SkipReason.BelowMinOut);
        assertEq(rc.orderOf(0, 1).state, Book.OPEN);
        assertEq(rc.settledOut(0, 1), 0);

        _tick();
        Sent[] memory s = _sent();
        assertEq(s[0].settleId, 2);
        // A second refusal of any kind gives the order up; too little custody is recorded as a shortfall.
        vm.expectEmit(address(rc));
        emit IGemelClearing.OrderStuck(0, 1);
        _skip(0, 1, 2, SkipReason.InsufficientCustody);
        assertEq(rc.orderOf(0, 1).state, Book.REVERSED);
        assertEq(rc.shortfallOf(0, Asset.Base), s[0].fills[0].amountOut);
        assertEq(rc.openCount(), 0);
        _assertBooksBalance();
    }

    function test_reversalDeficit_blocksPayoutsUntilRepaid() public {
        // Base holds none of the pool's USDC.
        rc.seedPool(RB, RQ, HALF_B, 0, HALF_B, RQ);
        _place(0, 1, true, 1000e6, 0, 0);
        _place(0, 2, false, 0.5e18, 0, 0);
        _tick();
        Sent[] memory s = _sent();
        assertEq(s.length, 1);
        uint128 sellOut = s[0].fills[1].amountOut;
        // The seller on Base is paid out of the buyer's USDC on Base.
        assertEq(rc.custodyOf(0, Asset.Quote), 1000e6 - sellOut);

        // The buy is refused after its USDC already paid the seller: Base now owes that much USDC.
        _skip(0, 1, 1, SkipReason.NotPending);
        assertEq(rc.custodyOf(0, Asset.Quote), 0);
        assertEq(rc.deficitOf(0, Asset.Quote), sellOut);
        assertEq(rc.shortfallOf(0, Asset.Quote), 0);
        _assertBooksBalance();

        // A batch that asks Base for no USDC is not held up by the debt, and does not count it as short.
        _place(1, 1, true, 100e6, 0, 0);
        _tick();
        assertEq(_sent().length, 1);
        assertEq(rc.orderOf(1, 1).state, Book.SETTLING);
        assertEq(rc.shortfallOf(0, Asset.Quote), 0);

        // A sell on Base would be paid in USDC that Base does not have: it waits, and the shortfall counts the debt.
        _place(0, 3, false, 0.1e18, 0, 0);
        _tick();
        assertEq(_sent().length, 0);
        assertEq(rc.orderOf(0, 3).state, Book.OPEN);
        assertGt(rc.shortfallOf(0, Asset.Quote), sellOut);

        // A buy on Base brings USDC in: it repays the debt first, and with it the waiting sell fits.
        _place(0, 4, true, 1500e6, 0, 0);
        _tick();
        s = _sent();
        assertEq(s.length, 1);
        assertEq(s[0].fills.length, 2);
        assertEq(s[0].fills[0].orderId, 3);
        assertEq(rc.deficitOf(0, Asset.Quote), 0);
        assertEq(rc.custodyOf(0, Asset.Quote), 1500e6 - s[0].fills[0].amountOut - sellOut);
        _assertBooksBalance();
    }

    function test_interleavedStale_boundedPerStep() public {
        uint256 budget = rc.MAX_STALE_PER_STEP();
        uint64[3] memory buys = [uint64(1), 2, 3];
        for (uint256 k; k < 3; ++k) {
            _place(0, buys[k], true, 100e6, 0, 0);
            _staleEntries(budget + 2);
        }
        // Each step passes over at most `budget` closed entries, counting those its tick skipped first, so the
        // three buys clear one per tick.
        for (uint256 k; k < 3; ++k) {
            _tick();
            Sent[] memory s = _sent();
            assertEq(s.length, 1);
            assertEq(s[0].fills.length, 1);
            assertEq(s[0].fills[0].orderId, buys[k]);
        }
    }

    function test_staleBudget_sharedWithTickSkips() public {
        uint256 budget = rc.MAX_STALE_PER_STEP();
        uint256 before = budget / 2;
        // Closed entries before the first buy and, one more than the rest of the budget, between the two buys.
        _staleEntries(before);
        _place(0, 1, true, 100e6, 0, 0);
        _staleEntries(budget - before + 1);
        _place(0, 2, true, 100e6, 0, 0);

        // The step only has what its tick did not spend skipping to the first buy: it stops before the second.
        _tick();
        Sent[] memory s = _sent();
        assertEq(s.length, 1);
        assertEq(s[0].fills.length, 1);
        assertEq(s[0].fills[0].orderId, 1);
        _tick();
        s = _sent();
        assertEq(s[0].fills.length, 1);
        assertEq(s[0].fills[0].orderId, 2);
    }

    function test_retry_neverFillsBelowRefusedFill() public {
        _place(0, 1, true, 1000e6, 0, 0);
        _place(1, 1, false, 0.5e18, 0, 0);
        _tick();
        uint128 out = _sent()[0].fills[0].amountOut;
        _skip(0, 1, 1, SkipReason.BelowMinOut);
        assertEq(rc.orderOf(0, 1).minOut, out);

        // A large buy in the same batch lifts the price: the retried order would get less than it was refused,
        // so it waits while the large buy fills.
        _place(1, 2, true, 20_000e6, 0, 0);
        _tick();
        Sent[] memory s = _sent();
        assertEq(s.length, 1);
        assertEq(s[0].chain, 1);
        assertEq(s[0].fills[0].orderId, 2);
        assertEq(rc.orderOf(0, 1).state, Book.OPEN);
        assertEq(rc.orderOf(0, 1).minOut, out);
        _assertBooksBalance();
    }

    function test_fillSkipped_notPending_closesOrder() public {
        _place(0, 1, true, 1000e6, 0, 0);
        _tick();
        _sent();
        (uint256 rb1, uint256 rq1) = rc.reserves();
        uint128 out = rc.settledOut(0, 1);

        _skip(0, 1, 1, SkipReason.NotPending);
        assertEq(rc.orderOf(0, 1).state, Book.REVERSED);
        // An undone settlement pays nothing.
        assertEq(rc.settledOut(0, 1), 0);
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertEq(rb2, rb1 + out);
        assertEq(rq2, rq1 - 1000e6);
        assertEq(rc.openCount(), 0);

        // Its OrderReclaimed, arriving afterwards, finds the order already reversed.
        _reclaim(0, 1);
        (uint256 rb3,) = rc.reserves();
        assertEq(rb3, rb2);
        assertEq(rc.orderOf(0, 1).state, Book.REVERSED);
        _assertBooksBalance();
    }

    function test_payoutFailedTwice_closesStuck() public {
        _place(0, 1, true, 1000e6, 0, 0);
        _tick();
        _sent();
        _skip(0, 1, 1, SkipReason.PayoutFailed);
        assertEq(rc.orderOf(0, 1).state, Book.OPEN);
        assertEq(rc.orderOf(0, 1).flags & Book.FAILS_MASK, Book.FAIL_STEP);

        _tick();
        Sent[] memory s = _sent();
        assertEq(s[0].settleId, 2);
        vm.expectEmit(address(rc));
        emit IGemelClearing.OrderStuck(0, 1);
        _skip(0, 1, 2, SkipReason.PayoutFailed);
        assertEq(rc.orderOf(0, 1).state, Book.REVERSED);
        assertEq(rc.openCount(), 0);
        _assertBooksBalance();
    }

    function test_refundPayoutFailed_closesAsStuck() public {
        _placeAt(0, 1, true, 1000e6, 0, 0, uint40(vm.getBlockTimestamp() - 60)); // stale: refunded
        _tick();
        Sent[] memory s = _sent();
        _assertFill(s[0].fills[0], 1, 0, true);
        (uint256 rb1, uint256 rq1) = rc.reserves();

        vm.expectEmit(address(rc));
        emit IGemelClearing.OrderStuck(0, 1);
        _skip(0, 1, 1, SkipReason.PayoutFailed);
        // A refund that cannot be paid is not retried; it moved nothing, so nothing is undone.
        assertEq(rc.orderOf(0, 1).state, Book.REVERSED);
        assertEq(rc.openCount(), 0);
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertEq(rb2, rb1);
        assertEq(rq2, rq1);
        assertEq(rc.custodyOf(0, Asset.Quote), HALF_Q);

        _ack(0, 1);
        assertEq(rc.orderOf(0, 1).state, Book.REVERSED);
        _reclaim(0, 1);
        assertEq(rc.orderOf(0, 1).state, Book.REVERSED);
        _tick();
        assertEq(_sent().length, 0);
        assertFalse(rc.cronActive());
    }

    function test_lateReclaim_reversedOnce() public {
        _place(0, 1, true, 1000e6, 0, 0);
        _place(1, 1, false, 0.5e18, 0, 0);
        _tick();
        Sent[] memory s = _sent();
        uint128 buyOut = s[0].fills[0].amountOut;
        uint128 sellOut = s[1].fills[0].amountOut;
        (uint256 rb1, uint256 rq1) = rc.reserves();

        // Reclaimed while its settlement is still in flight.
        _reclaim(0, 1);
        assertEq(rc.orderOf(0, 1).state, Book.REVERSED);
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertEq(rb2, rb1 + buyOut);
        assertEq(rq2, rq1 - 1000e6);
        _assertBooksBalance();

        // A second reclaim, the skip the hook then reports and the acknowledgement change nothing more.
        _reclaim(0, 1);
        _skip(0, 1, 1, SkipReason.NotPending);
        _ack(0, 1);
        (uint256 rb3, uint256 rq3) = rc.reserves();
        assertEq(rb3, rb2);
        assertEq(rq3, rq2);
        assertEq(rc.orderOf(0, 1).state, Book.REVERSED);

        // Reclaimed after its settlement was acknowledged (its skip never arrived): reversed once as well.
        _ack(1, 2);
        assertEq(rc.orderOf(1, 1).state, Book.DONE);
        _reclaim(1, 1);
        assertEq(rc.orderOf(1, 1).state, Book.REVERSED);
        (uint256 rb4, uint256 rq4) = rc.reserves();
        assertEq(rb4, rb3 - 0.5e18);
        assertEq(rq4, rq3 + sellOut);
        _reclaim(1, 1);
        (uint256 rb5, uint256 rq5) = rc.reserves();
        assertEq(rb5, rb4);
        assertEq(rq5, rq4);
        _assertBooksBalance();
    }

    function test_ackBeforeSkip_reversesOnce() public {
        _place(0, 1, true, 1000e6, 0, 0);
        _tick();
        _sent();
        uint128 out = rc.settledOut(0, 1);
        (uint256 rb1,) = rc.reserves();

        // The acknowledgement is handled before the skip that came with it.
        _ack(0, 1);
        assertEq(rc.orderOf(0, 1).state, Book.DONE);
        _skip(0, 1, 1, SkipReason.InsufficientCustody);
        assertEq(rc.orderOf(0, 1).state, Book.REVERSED);
        (uint256 rb2,) = rc.reserves();
        assertEq(rb2, rb1 + out);

        _skip(0, 1, 1, SkipReason.InsufficientCustody);
        _reclaim(0, 1);
        (uint256 rb3,) = rc.reserves();
        assertEq(rb3, rb2);
        _assertBooksBalance();
    }

    // ---------------------------------------------------------------- failures and pause

    function test_clearStepRevert_emitsClearFailed_andRefundsAfter3() public {
        _place(0, 1, true, 1000e6, 0, 0);
        _place(1, 1, true, 1000e6, 0, 0);
        vm.mockCallRevert(SYSTEM, abi.encodeWithSelector(ISystemContract.requestCallbackV_1_0.selector), "busy");

        for (uint8 i = 1; i <= 3; ++i) {
            vm.expectEmit(address(rc));
            emit IGemelClearing.ClearFailed(bytes("busy"));
            _tick();
            // Nothing of the failed step stays behind.
            assertEq(rc.batchId(), 0);
            assertEq(rc.orderOf(0, 1).state, Book.OPEN);
            assertEq(rc.consecutiveFailures(), i < 3 ? i : 0);
        }
        (, uint64 tail) = rc.queueBounds();
        assertEq(rc.drainUntil(), tail);

        // The next tick refunds the queue instead of clearing it.
        vm.clearMockedCalls();
        _place(0, 2, true, 1000e6, 0, 0); // arrives after the failures: cleared normally later
        _tick();
        Sent[] memory s = _sent();
        assertEq(s.length, 2);
        _assertFill(s[0].fills[0], 1, 0, true);
        _assertFill(s[1].fills[0], 1, 0, true);
        assertEq(s[0].batchId, 0);
        assertEq(rc.batchId(), 0);
        assertEq(rc.drainUntil(), 0);
        assertEq(rc.orderOf(0, 2).state, Book.OPEN);

        _tick();
        s = _sent();
        assertEq(s.length, 1);
        assertFalse(s[0].fills[0].refund);
        assertEq(rc.batchId(), 1);
    }

    function test_clearFailure_counterResetsOnSuccess() public {
        _place(0, 1, true, 1000e6, 0, 0);
        vm.mockCallRevert(SYSTEM, abi.encodeWithSelector(ISystemContract.requestCallbackV_1_0.selector), "busy");
        _tick();
        _tick();
        assertEq(rc.consecutiveFailures(), 2);
        vm.clearMockedCalls();
        _tick();
        assertEq(rc.consecutiveFailures(), 0);
        assertEq(rc.drainUntil(), 0);
        assertEq(_sent().length, 1);
    }

    function test_pause_refundsBookThenCronOff() public {
        // A resting limit order alone keeps nothing running.
        _place(0, 1, true, 1000e6, 1e18, uint40(vm.getBlockTimestamp() + 600));
        _tick();
        assertEq(rc.orderOf(0, 1).state, Book.RESTING);
        assertFalse(rc.cronActive());

        // Pausing with only resting orders starts Cron1 so they are refunded.
        vm.prank(owner);
        rc.setPaused(true);
        assertTrue(rc.cronActive());

        // Orders keep arriving while paused; they are refunded too, at most 24 a tick.
        uint256 cap = rc.MAX_REFUNDS_PER_TICK();
        for (uint64 id = 1; id <= 13; ++id) {
            _place(1, id, true, 100e6, 0, 0);
            _place(0, id + 1, false, 0.05e18, 0, 0);
        }
        assertEq(rc.openCount(), 26);

        _tick();
        Sent[] memory s = _sent();
        uint256 refunded;
        for (uint256 i; i < s.length; ++i) {
            assertLe(s[i].fills.length, 12);
            assertEq(s[i].batchId, 0);
            for (uint256 j; j < s[i].fills.length; ++j) {
                assertTrue(s[i].fills[j].refund);
            }
            refunded += s[i].fills.length;
        }
        assertEq(refunded, cap);
        assertEq(rc.batchId(), 1);
        assertEq(rc.orderOf(0, 1).state, Book.SETTLING);
        assertEq(rc.restingCount(), 0);

        _tick();
        s = _sent();
        refunded = 0;
        for (uint256 i; i < s.length; ++i) {
            refunded += s[i].fills.length;
        }
        assertEq(refunded, 27 - cap);
        assertEq(rc.openCount(), 0);

        // Cron1 stays on until every refund is acknowledged, then goes off.
        uint64 last = rc.lastSettleId();
        for (uint64 sid = 1; sid <= last; ++sid) {
            assertTrue(rc.cronActive());
            _ack(rc.outboxOf(Outbox.SETTLE, sid).chain, sid);
        }
        assertEq(rc.outboxLive(), 0);
        assertFalse(rc.cronActive());
        (uint256 rb, uint256 rq) = rc.reserves();
        assertEq(rb, RB);
        assertEq(rq, RQ);
    }

    // ---------------------------------------------------------------- gas

    /// @dev Worst clearing reaction, first shape: a full queue step and a full resting set, custody short of gETH
    ///      on Base and of USDC on Unichain so the batch is cleared twice and both shortfalls are recorded, and
    ///      every other order paid out. Measured as a whole reaction transaction (including the 21,000 base),
    ///      against a system contract that charges an event per callback request as Lasna does.
    function test_clearStep_worstCase_under750k() public {
        uint64 maxOpen = uint64(rc.MAX_OPEN_PER_CLEAR());
        uint64 maxRest = uint64(Book.MAX_RESTING);
        rc.seedPool(1000e18, 2_000_000e6, 2e18, 1_996_000e6, 998e18, 4000e6);
        _warmUp();
        _restCrossingOrders(maxRest);

        // Open: the largest buy on Base and sell on Unichain overdraw those chains' custody and must wait; one
        // small buy on Unichain; the rest are small limit and market orders on Base.
        uint40 deadline = uint40(vm.getBlockTimestamp() + 600);
        _place(0, 100, true, 20_000e6, 0, 0);
        _place(1, 100, false, 10e18, 0, 0);
        _place(1, 101, true, 100e6, 0.01e18, deadline);
        _placeSmallOnBase(102, maxOpen - 3, deadline);
        assertEq(rc.openCount(), maxOpen);

        (uint256 used, uint256 callbacks) = _meteredTick();

        // Both shortfalls, both overdrawing orders waiting, every other order paid: all but three on Base, in
        // settlements of at most 12, and one on Unichain.
        assertGt(rc.shortfallOf(0, Asset.Base), 0);
        assertGt(rc.shortfallOf(1, Asset.Quote), 0);
        assertEq(rc.orderOf(0, 100).state, Book.OPEN);
        assertEq(rc.orderOf(1, 100).state, Book.OPEN);
        assertEq(rc.orderOf(1, 101).state, Book.SETTLING);
        assertEq(rc.restingCount(), 0);
        assertEq(rc.openCount(), 2);
        assertEq(callbacks, (maxRest + maxOpen - 3 + 11) / 12 + 1);

        emit log_named_uint("queued + resting orders per clearing", maxOpen + maxRest);
        emit log_named_uint("settle callbacks", callbacks);
        emit log_named_uint("worst clearing reaction gas, custody short on both assets", used);
        assertLt(used, 750_000);
    }

    /// @dev Worst clearing reaction, second shape: every order of a full batch fills, all but one on Base, which
    ///      takes the most settle callbacks a batch can need.
    function test_clearStep_worstCase_mostCallbacks_under750k() public {
        uint64 maxOpen = uint64(rc.MAX_OPEN_PER_CLEAR());
        uint64 maxRest = uint64(Book.MAX_RESTING);
        rc.seedPool(1000e18, 2_000_000e6, 500e18, 1_000_000e6, 500e18, 1_000_000e6);
        _warmUp();
        _restCrossingOrders(maxRest);
        uint40 deadline = uint40(vm.getBlockTimestamp() + 600);
        _place(1, 100, true, 100e6, 0.01e18, deadline);
        _placeSmallOnBase(101, maxOpen - 1, deadline);

        (uint256 used, uint256 callbacks) = _meteredTick();

        assertEq(rc.openCount(), 0);
        assertEq(rc.restingCount(), 0);
        assertEq(callbacks, (maxRest + maxOpen - 1 + 11) / 12 + 1);
        emit log_named_uint("settle callbacks", callbacks);
        emit log_named_uint("worst clearing reaction gas, every order filled", used);
        assertLt(used, 750_000);
    }

    /// @dev Worst refund reaction: a paused tick refunding `MAX_REFUNDS_PER_TICK` orders, resting ones first, in
    ///      three settle callbacks.
    function test_refundStep_worstCase_under750k() public {
        uint256 cap = rc.MAX_REFUNDS_PER_TICK();
        uint64 maxRest = uint64(Book.MAX_RESTING);
        _warmUp();
        _restCrossingOrders(maxRest);
        // 13 refunds on Base (12 + 1) and the rest on Unichain: three callbacks.
        _placeSmallOnBase(100, 13 - maxRest, uint40(vm.getBlockTimestamp() + 600));
        for (uint64 id = 1; id <= cap - 13; ++id) {
            _place(1, id, true, 100e6, 0, 0);
        }
        vm.prank(owner);
        rc.setPaused(true);

        (uint256 used, uint256 callbacks) = _meteredTick();

        assertEq(callbacks, 3);
        assertEq(rc.openCount(), 0);
        assertEq(rc.restingCount(), 0);
        emit log_named_uint("worst refund reaction gas", used);
        assertLt(used, 750_000);
    }

    /// @dev The first worst shape with closed queue entries in the way: as many as a step may pass over, half
    ///      before the first open order and half between open orders, and many more behind them.
    function test_clearStep_worstCase_staleEntries_under750k() public {
        uint64 maxOpen = uint64(rc.MAX_OPEN_PER_CLEAR());
        uint64 maxRest = uint64(Book.MAX_RESTING);
        uint256 budget = rc.MAX_STALE_PER_STEP();
        rc.seedPool(1000e18, 2_000_000e6, 2e18, 1_996_000e6, 998e18, 4000e6);
        _warmUp();
        _restCrossingOrders(maxRest);

        uint40 deadline = uint40(vm.getBlockTimestamp() + 600);
        _staleEntries(budget / 2);
        _place(0, 100, true, 20_000e6, 0, 0);
        _staleEntries(1);
        _place(1, 100, false, 10e18, 0, 0);
        _staleEntries(1);
        _place(1, 101, true, 100e6, 0.01e18, deadline);
        _staleEntries(budget / 2 - 2);
        _placeSmallOnBase(102, maxOpen - 3, deadline);
        _staleEntries(50);
        assertEq(rc.openCount(), maxOpen);

        (uint256 used,) = _meteredTick();

        assertGt(rc.shortfallOf(0, Asset.Base), 0);
        assertGt(rc.shortfallOf(1, Asset.Quote), 0);
        assertEq(rc.orderOf(0, 100).state, Book.OPEN);
        assertEq(rc.orderOf(1, 101).state, Book.SETTLING);
        assertEq(rc.openCount(), 2);
        emit log_named_uint("worst clearing reaction gas, with closed queue entries", used);
        assertLt(used, 750_000);
    }

    function test_longStaleRun_clearsOnTheNextTick() public {
        uint256 stale = rc.MAX_STALE_PER_STEP() + 1;
        for (uint64 id = 1; id <= stale + 1; ++id) {
            _place(0, id, true, 100e6, 0, 0);
        }
        // Reclaimed while still queued: their entries are left behind as stale.
        for (uint64 id = 1; id <= stale; ++id) {
            _reclaim(0, id);
        }
        _tick();
        assertEq(_sent().length, 0);
        (uint64 head,) = rc.queueBounds();
        assertEq(head, 1 + stale);
        _tick();
        Sent[] memory s = _sent();
        assertEq(s.length, 1);
        assertEq(s[0].fills[0].orderId, stale + 1);
    }

    /// @dev One small batch first, so measurements are of a running pool rather than its very first batch.
    function _warmUp() internal {
        _place(0, 1000, true, 100e6, 0, 0);
        _place(1, 1000, false, 0.05e18, 0, 0);
        _tick();
        _sent();
    }

    /// @dev Fills the resting set with limit orders on Base that cross, buys and sells, then ticks so the queue's
    ///      head moves past their entries, as the clearing that rested them would have.
    function _restCrossingOrders(uint64 n) internal {
        uint40 deadline = uint40(vm.getBlockTimestamp() + 600);
        for (uint64 id = 1; id <= n; ++id) {
            if (id % 2 == 1) _place(0, id, true, 100e6, 0.01e18, deadline);
            else _place(0, id, false, 0.05e18, 50e6, deadline);
            rc.rest(0, id);
        }
        _tick();
    }

    /// @dev `n` small orders on Base from id `first`: buys and sells, limit and market, all crossing.
    function _placeSmallOnBase(uint64 first, uint64 n, uint40 deadline) internal {
        for (uint64 id = first; id < first + n; ++id) {
            bool market = id % 3 == 0;
            if (id % 2 == 0) _place(0, id, true, 100e6, market ? 0 : 0.01e18, market ? 0 : deadline);
            else _place(0, id, false, 0.05e18, market ? 0 : 50e6, market ? 0 : deadline);
        }
    }

    /// @dev One tick against the metering system contract: the reaction's whole-transaction gas and the number of
    ///      callbacks it requested. The step must not have failed.
    function _meteredTick() internal returns (uint256 used, uint256 callbacks) {
        vm.etch(SYSTEM, address(new MeterSystem()).code);
        vm.roll(vm.getBlockNumber() + 1);
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.recordLogs();
        _react(_log(block.chainid, CRON, CRON1, vm.getBlockNumber() - 1, 0, ""));
        used = vm.lastFrameGas().gasTotalUsed;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == MeterSystem.CallbackRequested.selector) ++callbacks;
            assertTrue(logs[i].topics[0] != IGemelClearing.ClearFailed.selector, "step failed");
        }
    }

    // ---------------------------------------------------------------- helpers

    function _place(uint8 chain, uint64 id, bool isBuy, uint128 amountIn, uint128 minOut, uint40 deadline) internal {
        _placeAt(chain, id, isBuy, amountIn, minOut, deadline, uint40(vm.getBlockTimestamp()));
    }

    function _placeAt(
        uint8 chain,
        uint64 id,
        bool isBuy,
        uint128 amountIn,
        uint128 minOut,
        uint40 deadline,
        uint40 placedAt
    ) internal {
        _react(
            _log(
                _chainId(chain),
                _hook(chain),
                ORDER_PLACED,
                id,
                uint160(alice),
                abi.encode(isBuy, amountIn, minOut, deadline, placedAt)
            )
        );
    }

    /// @dev One Reactive block later, the Cron1 tick of the block before.
    function _tick() internal {
        vm.roll(vm.getBlockNumber() + 1);
        vm.warp(vm.getBlockTimestamp() + 1);
        _react(_log(block.chainid, CRON, CRON1, vm.getBlockNumber() - 1, 0, ""));
    }

    function _ack(uint8 chain, uint64 settleId) internal {
        _react(
            _log(
                _chainId(chain), _hook(chain), SETTLEMENT_APPLIED, settleId, 0, abi.encode(uint8(0), uint8(0), uint8(0))
            )
        );
    }

    function _skip(uint8 chain, uint64 orderId, uint64 settleId, SkipReason reason) internal {
        _react(_log(_chainId(chain), _hook(chain), FILL_SKIPPED, orderId, settleId, abi.encode(uint8(reason))));
    }

    function _reclaim(uint8 chain, uint64 orderId) internal {
        _react(_log(_chainId(chain), _hook(chain), ORDER_RECLAIMED, orderId, 0, ""));
    }

    function _react(IReactive.LogRecord memory l) internal {
        vm.prank(SYSTEM);
        rc.react(l);
    }

    /// @dev Drains and decodes every queued callback; each must be a `settle` to a configured hook.
    function _sent() internal returns (Sent[] memory out) {
        ISystemContract.CallbackConfiguration_V_1_0[] memory q = sys.drain();
        out = new Sent[](q.length);
        for (uint256 i; i < q.length; ++i) {
            uint8 chain = q[i].chainId == BASE_ID ? 0 : 1;
            assertEq(q[i].chainId, _chainId(chain));
            assertEq(q[i].recipient, _hook(chain));
            bytes memory p = q[i].payload;
            bytes4 selector;
            assembly ("memory-safe") {
                selector := mload(add(p, 32))
            }
            assertEq(selector, IGemelHook.settle.selector);
            (address rcArg, uint64 settleId, uint64 batchId, uint256 priceX96, Fill[] memory fills) =
                abi.decode(_args(p), (address, uint64, uint64, uint256, Fill[]));
            assertEq(rcArg, address(0));
            out[i] = Sent(chain, q[i].gasLimit, settleId, batchId, priceX96, fills);
        }
    }

    function _args(bytes memory p) internal pure returns (bytes memory a) {
        a = new bytes(p.length - 4);
        for (uint256 i; i < a.length; ++i) {
            a[i] = p[i + 4];
        }
    }

    function _assertFill(Fill memory f, uint64 orderId, uint128 amountOut, bool refund) internal pure {
        assertEq(f.orderId, orderId, "orderId");
        assertEq(f.amountOut, amountOut, "amountOut");
        assertEq(f.refund, refund, "refund");
    }

    /// @dev The pool's inventory on the two chains, less what they owe, always adds up to its reserves.
    /// @dev Per asset: inventory less deficits equals the reserve less the reserve debt.
    function _assertBooksBalance() internal view {
        (uint256 rb, uint256 rq) = rc.reserves();
        (uint256 db, uint256 dq) = rc.reserveDebt();
        assertEq(
            rc.custodyOf(0, Asset.Base) + rc.custodyOf(1, Asset.Base) + db,
            rb + rc.deficitOf(0, Asset.Base) + rc.deficitOf(1, Asset.Base),
            "gETH custody - deficit != reserve - debt"
        );
        assertEq(
            rc.custodyOf(0, Asset.Quote) + rc.custodyOf(1, Asset.Quote) + dq,
            rq + rc.deficitOf(0, Asset.Quote) + rc.deficitOf(1, Asset.Quote),
            "USDC custody - deficit != reserve - debt"
        );
    }

    /// @dev `n` orders on Base that are reclaimed while still queued, leaving closed entries in the queue.
    function _staleEntries(uint256 n) internal {
        for (uint256 i; i < n; ++i) {
            uint64 id = nextFiller++;
            _place(0, id, true, 100e6, 0, 0);
            _reclaim(0, id);
        }
    }

    function _expectBadTransition(uint8 chain, uint64 orderId, uint8 from, uint8 to) internal {
        vm.expectRevert(abi.encodeWithSelector(Book.BadTransition.selector, from, to));
        rc.setState(chain, orderId, to);
    }

    function _chainId(uint8 chain) internal pure returns (uint256) {
        return chain == 0 ? BASE_ID : UNI_ID;
    }

    function _hook(uint8 chain) internal view returns (address) {
        return chain == 0 ? hook0 : hook1;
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
        l.blockNumber = 4_242;
        l.txHash = uint256(keccak256(abi.encode(chainId, source, topic0, topic1, topic2, data)));
    }
}
