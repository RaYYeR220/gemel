// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Vm} from "forge-std/Vm.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IPausable} from "@openzeppelin/contracts/utils/IPausable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {BaseHook} from "@openzeppelin/uniswap-hooks/base/BaseHook.sol";
import {AbstractPayer} from "@reactive/src/base/AbstractPayer.sol";
import {AbstractCallback} from "@reactive/src/base/AbstractCallback.sol";

import {Asset, Fill, MoveFailure, SkipReason} from "../src/GemelTypes.sol";
import {IGemelHook} from "../src/interfaces/IGemelHook.sol";
import {GemelHook} from "../src/hook/GemelHook.sol";
import {MockTokenMessenger} from "./utils/MockTokenMessenger.sol";
import {GemelFixture} from "./utils/GemelFixture.sol";

contract GemelHookCallbacksTest is GemelFixture {
    uint40 internal constant T0 = 1_700_000_000;
    uint32 internal constant BASE_DOMAIN = 6;
    uint32 internal constant UNICHAIN_DOMAIN = 10;
    uint64 internal constant SETTLE_GAS_LIMIT = 1_000_000;
    uint64 internal constant BATCH = 7;
    /// @dev 2,000 USDC per gETH in raw units, times 2**96.
    uint256 internal constant PRICE_X96 = (uint256(2_000e6) << 96) / 1e18;
    bytes internal constant FORWARD_HOOK = hex"636374702d666f72776172640000000000000000000000000000000000000000";

    uint128 internal constant SEED_BASE = 5e18;
    uint128 internal constant SEED_QUOTE = 10_000e6;

    GemelChain internal c;
    address internal rc;
    address internal trader;
    address internal lp;
    address internal alice;
    address internal bob;
    address internal stranger;

    function setUp() public {
        vm.warp(T0);
        rc = makeAddr("rc");
        trader = makeAddr("trader");
        lp = makeAddr("lp");
        alice = makeAddr("alice");
        bob = makeAddr("bob");
        stranger = makeAddr("stranger");
        c = _deployChain(0, rc, UNICHAIN_DOMAIN);
        _fund(c, trader, 20e18, 100_000e6);
        _seed(c, SEED_BASE, SEED_QUOTE);
    }

    // ---------------------------------------------------------------- settle

    function test_settle_fillsAndPays() public {
        uint64 buyId = _buy(alice, 100e6, 0.04e18, 0);
        uint64 sellId = _sell(bob, 0.1e18, 150e6, T0 + 600);

        Fill[] memory fills = new Fill[](2);
        fills[0] = Fill(buyId, 0.05e18, false);
        fills[1] = Fill(sellId, 200e6, false);

        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.SettlementApplied(1, 2, 0, 0);
        assertTrue(_settle(1, fills));

        assertEq(c.gEth.balanceOf(alice), 0.05e18);
        assertEq(c.usdc.balanceOf(bob), 200e6);
        assertEq(c.hook.orders(buyId).status, c.hook.STATUS_FILLED());
        assertEq(c.hook.orders(sellId).status, c.hook.STATUS_FILLED());
        assertEq(c.hook.custody(Asset.Base), SEED_BASE + 0.1e18 - 0.05e18);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE + 100e6 - 200e6);
        _assertBacked(c);

        assertEq(c.hook.lastPriceX96(), PRICE_X96);
        assertEq(c.hook.lastBatchId(), BATCH);
        _assertSettlement(1, true, 2, 0, 0);
    }

    function test_settle_refundReturnsInput() public {
        // Refunds ignore the limit: these minimums could never be met.
        uint64 buyId = _buy(alice, 100e6, 1e18, 0);
        uint64 sellId = _sell(bob, 0.1e18, 1_000e6, T0 + 600);

        Fill[] memory fills = new Fill[](2);
        fills[0] = Fill(buyId, 0, true);
        fills[1] = Fill(sellId, 0, true);

        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.SettlementApplied(1, 0, 2, 0);
        assertTrue(_settle(1, fills));

        // The input goes back to the order's recipient.
        assertEq(c.usdc.balanceOf(alice), 100e6);
        assertEq(c.gEth.balanceOf(bob), 0.1e18);
        assertEq(c.gEth.balanceOf(alice), 0);
        assertEq(c.usdc.balanceOf(bob), 0);
        assertEq(c.hook.orders(buyId).status, c.hook.STATUS_REFUNDED());
        assertEq(c.hook.orders(sellId).status, c.hook.STATUS_REFUNDED());
        assertEq(c.hook.custody(Asset.Base), SEED_BASE);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE);
        _assertBacked(c);
    }

    function test_settle_belowMinOut_skipped() public {
        uint64 short = _buy(alice, 100e6, 0.05e18, 0);
        uint64 exact = _buy(bob, 100e6, 0.05e18, 0);

        Fill[] memory fills = new Fill[](2);
        fills[0] = Fill(short, 0.05e18 - 1, false);
        fills[1] = Fill(exact, 0.05e18, false);

        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.FillSkipped(short, 1, uint8(SkipReason.BelowMinOut));
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.SettlementApplied(1, 1, 0, 1);
        assertTrue(_settle(1, fills));

        assertEq(c.gEth.balanceOf(alice), 0);
        assertEq(c.hook.orders(short).status, c.hook.STATUS_PENDING());
        assertEq(c.gEth.balanceOf(bob), 0.05e18);
        assertEq(c.hook.orders(exact).status, c.hook.STATUS_FILLED());
        assertEq(c.hook.custody(Asset.Base), SEED_BASE - 0.05e18);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE + 200e6);
    }

    function test_settle_insufficientCustody_skipped() public {
        uint64 buyId = _buy(alice, 100e6, 0, 0);
        uint64 sellRefund = _sell(bob, 0.1e18, 0, 0);
        uint64 sellFill = _sell(alice, 0.1e18, 0, 0);

        // Pending inputs are reserved: an inventory move cannot take them off the chain.
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.TeleportFailed(1, uint8(MoveFailure.InsufficientCustody));
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.teleportOut, (address(0), 1, SEED_BASE + 0.19e18))));
        assertEq(c.hook.custody(Asset.Base), SEED_BASE + 0.2e18);

        // Every free gETH may go; the two sells' inputs stay.
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.teleportOut, (address(0), 2, SEED_BASE))));
        assertEq(c.hook.custody(Asset.Base), 0.2e18);
        assertEq(c.hook.owed(Asset.Base), 0.2e18);
        uint256 quote = c.hook.custody(Asset.Quote);

        Fill[] memory fills = new Fill[](3);
        // Its gETH could only come from the sell below, which cannot be paid.
        fills[0] = Fill(buyId, 0.05e18, false);
        // A refund returns the order's own escrow, so it is always payable.
        fills[1] = Fill(sellRefund, 0, true);
        // More USDC than free custody plus the buy's input.
        fills[2] = Fill(sellFill, uint128(quote + 1), false);

        uint8 reason = uint8(SkipReason.InsufficientCustody);
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.FillSkipped(buyId, 1, reason);
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.FillSkipped(sellFill, 1, reason);
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.SettlementApplied(1, 0, 1, 2);
        assertTrue(_settle(1, fills));

        assertEq(c.hook.orders(buyId).status, c.hook.STATUS_PENDING());
        assertEq(c.hook.orders(sellRefund).status, c.hook.STATUS_REFUNDED());
        assertEq(c.hook.orders(sellFill).status, c.hook.STATUS_PENDING());
        assertEq(c.gEth.balanceOf(bob), 0.1e18);
        assertEq(c.hook.custody(Asset.Base), 0.1e18);
        assertEq(c.hook.custody(Asset.Quote), quote);
        assertEq(c.gEth.balanceOf(alice), 0);
        assertEq(c.usdc.balanceOf(alice) + c.usdc.balanceOf(bob), 0);
        _assertCovered(c);
    }

    function test_settle_crossedBatch_fundsFillsFromItsOwnInputs() public {
        // No free inventory at all: every payout must come from the other side of the batch.
        _drainFreeCustody();
        uint64 resting = _buy(makeAddr("carol"), 3_000e6, 100e18, T0 + 3_000);
        uint64 buyId = _buy(alice, 2_000e6, 0.9e18, 0);
        uint64 sellId = _sell(bob, 1e18, 1_900e6, 0);

        Fill[] memory fills = new Fill[](2);
        fills[0] = Fill(sellId, 2_000e6, false);
        fills[1] = Fill(buyId, 1e18, false);
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.SettlementApplied(1, 2, 0, 0);
        assertTrue(_settle(1, fills));

        assertEq(c.usdc.balanceOf(bob), 2_000e6);
        assertEq(c.gEth.balanceOf(alice), 1e18);
        assertEq(c.hook.orders(sellId).status, c.hook.STATUS_FILLED());
        assertEq(c.hook.orders(buyId).status, c.hook.STATUS_FILLED());

        // The order outside the batch keeps its escrow.
        assertEq(c.hook.custody(Asset.Quote), 3_000e6);
        assertEq(c.hook.owed(Asset.Quote), 3_000e6);
        assertEq(c.hook.orders(resting).status, c.hook.STATUS_PENDING());
        _assertCovered(c);
    }

    function test_settle_reclaimedCounterparty_neverSpendsAnotherOrdersInput() public {
        // The pool holds 1 gETH / 2,500 USDC here, and a limit buy rests with 3,000 USDC escrowed.
        assertTrue(
            _deliver(c, abi.encodeCall(IGemelHook.payLp, (address(0), 99, lp, SEED_BASE - 1e18, SEED_QUOTE - 2_500e6)))
        );
        address carol = makeAddr("carol");
        uint64 resting = _buy(carol, 3_000e6, 100e18, T0 + 3_000);

        // A sell and a buy cross; the settlement is lost, and the buyer reclaims before it is sent again.
        uint64 sellId = _sell(bob, 2e18, 0, 0);
        uint64 buyId = _buy(alice, 5_000e6, 0, 0);
        vm.warp(T0 + 420);
        c.hook.reclaim(buyId);

        // The resend cannot pay the seller from the resting order's USDC: free custody is only 2,500.
        Fill[] memory fills = new Fill[](2);
        fills[0] = Fill(sellId, 5_000e6, false);
        fills[1] = Fill(buyId, 2e18, false);
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.FillSkipped(sellId, 1, uint8(SkipReason.InsufficientCustody));
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.FillSkipped(buyId, 1, uint8(SkipReason.NotPending));
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.SettlementApplied(1, 0, 0, 2);
        assertTrue(_settle(1, fills));

        assertEq(c.usdc.balanceOf(bob), 0);
        assertEq(c.hook.orders(sellId).status, c.hook.STATUS_PENDING());
        assertEq(c.hook.custody(Asset.Quote), 2_500e6 + 3_000e6);
        _assertCovered(c);

        // Both pending orders still get their whole input back.
        assertTrue(_settle(2, _one(sellId, 0, true)));
        assertEq(c.gEth.balanceOf(bob), 2e18);
        vm.warp(c.hook.reclaimAt(resting));
        c.hook.reclaim(resting);
        assertEq(c.usdc.balanceOf(carol), 3_000e6);
        assertEq(c.hook.owed(Asset.Quote), 0);
    }

    function test_settle_unbalancedCross_spendsNoSkippedOrdersInput() public {
        _drainFreeCustody();
        uint64 sellId = _sell(bob, 1e18, 0, 0);
        uint64 buyA = _buy(alice, 1_000e6, 0, 0);
        uint64 buyB = _buy(makeAddr("dave"), 1_000e6, 0, 0);

        // The sell is paid by both buys' USDC, but the sell's gETH covers only one buy. Paying in order would
        // hand the seller the USDC of a buy that is then skipped; no subset balances, so nothing is paid.
        Fill[] memory fills = new Fill[](3);
        fills[0] = Fill(sellId, 2_000e6, false);
        fills[1] = Fill(buyA, 0.5e18, false);
        fills[2] = Fill(buyB, 0.6e18, false);
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.SettlementApplied(1, 0, 0, 3);
        assertTrue(_settle(1, fills));

        assertEq(c.usdc.balanceOf(bob), 0);
        assertEq(c.gEth.balanceOf(alice), 0);
        _assertCovered(c);

        // Without the buy that does not fit, the rest of the cross balances and settles.
        Fill[] memory again = new Fill[](2);
        again[0] = Fill(sellId, 1_000e6, false);
        again[1] = Fill(buyA, 1e18, false);
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.SettlementApplied(2, 2, 0, 0);
        assertTrue(_settle(2, again));
        _assertCovered(c);
        assertEq(c.hook.custody(Asset.Quote), 1_000e6);
        assertEq(c.hook.owed(Asset.Quote), 1_000e6);
    }

    function test_settle_itemsThatCannotFill_lendNoInput() public {
        _drainFreeCustody();
        uint64 resting = _buy(makeAddr("carol"), 3_000e6, 100e18, T0 + 3_000);
        uint64 buyId = _buy(alice, 1_000e6, 0.6e18, 0);
        // Enough gETH for the buy twice over: only USDC can hold the sell back.
        uint64 sellId = _sell(bob, 2e18, 0, 0);

        // Below its limit, the buy will not fill, so its USDC cannot pay the seller.
        Fill[] memory fills = new Fill[](2);
        fills[0] = Fill(buyId, 0.5e18, false);
        fills[1] = Fill(sellId, 1_000e6, false);
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.FillSkipped(buyId, 1, uint8(SkipReason.BelowMinOut));
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.FillSkipped(sellId, 1, uint8(SkipReason.InsufficientCustody));
        assertTrue(_settle(1, fills));
        _assertCovered(c);

        // Named twice, the buy's USDC still counts once: it cannot pay for a sell twice its size.
        fills = new Fill[](3);
        fills[0] = Fill(buyId, 0.6e18, false);
        fills[1] = Fill(buyId, 0.6e18, false);
        fills[2] = Fill(sellId, 2_000e6, false);
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.SettlementApplied(2, 0, 0, 3);
        assertTrue(_settle(2, fills));

        assertEq(c.usdc.balanceOf(bob), 0);
        assertEq(c.gEth.balanceOf(alice), 0);
        assertEq(c.hook.orders(buyId).status, c.hook.STATUS_PENDING());
        assertEq(c.hook.orders(sellId).status, c.hook.STATUS_PENDING());
        assertEq(c.hook.orders(resting).status, c.hook.STATUS_PENDING());
        assertEq(c.hook.custody(Asset.Quote), 4_000e6);
        _assertCovered(c);
    }

    function test_owed_followsOrderLifecycle() public {
        address carol = makeAddr("carol");
        uint64 filled = _buy(alice, 100e6, 0, 0);
        uint64 refunded = _sell(bob, 0.1e18, 0, 0);
        uint64 failed = _buy(carol, 50e6, 0, 0);
        uint64 reclaimed = _sell(alice, 0.2e18, 0, 0);
        assertEq(c.hook.owed(Asset.Quote), 150e6);
        assertEq(c.hook.owed(Asset.Base), 0.3e18);

        c.usdc.blacklist(carol);
        Fill[] memory fills = new Fill[](3);
        fills[0] = Fill(filled, 0.05e18, false); // the input becomes pool inventory
        fills[1] = Fill(refunded, 0, true);
        fills[2] = Fill(failed, 0, true); // the payout fails, so the input stays owed
        assertTrue(_settle(1, fills));
        assertEq(c.hook.owed(Asset.Quote), 50e6);
        assertEq(c.hook.owed(Asset.Base), 0.2e18);

        vm.warp(T0 + 420);
        c.hook.reclaim(reclaimed);
        assertEq(c.hook.owed(Asset.Base), 0);

        c.usdc.unBlacklist(carol);
        c.hook.reclaim(failed);
        assertEq(c.hook.owed(Asset.Quote), 0);
        assertEq(c.usdc.balanceOf(carol), 50e6);
    }

    function test_inventoryMoves_onlyUseFreeCustody() public {
        uint64 buyId = _buy(alice, 100e6, 0, 0);
        uint64 sellId = _sell(bob, 0.1e18, 0, 0);
        c.hook.setRemoteHook(makeAddr("remoteHook"));

        // One unit past the free custody fails on every kind of move, and nothing moves.
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.TeleportFailed(1, uint8(MoveFailure.InsufficientCustody));
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.teleportOut, (address(0), 1, SEED_BASE + 1))));
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.BridgeFailed(1, uint8(MoveFailure.InsufficientCustody));
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), 1, SEED_QUOTE + 1, 2.1e6))));
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.LpPayFailed(1);
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.payLp, (address(0), 1, lp, SEED_BASE + 1, 0))));
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.LpPayFailed(2);
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.payLp, (address(0), 2, lp, 0, SEED_QUOTE + 1))));
        assertEq(c.hook.custody(Asset.Base), SEED_BASE + 0.1e18);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE + 100e6);
        assertEq(c.gEth.balanceOf(lp) + c.usdc.balanceOf(lp), 0);

        // Exactly the free custody can leave.
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.teleportOut, (address(0), 2, SEED_BASE))));
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), 2, SEED_QUOTE / 2, 2.1e6))));
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.LpPaid(3, lp, 0, SEED_QUOTE / 2);
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.payLp, (address(0), 3, lp, 0, SEED_QUOTE / 2))));
        assertEq(c.hook.custody(Asset.Base), c.hook.owed(Asset.Base));
        assertEq(c.hook.custody(Asset.Quote), c.hook.owed(Asset.Quote));

        // Both pending orders still get their input back in full.
        vm.warp(T0 + 420);
        c.hook.reclaim(buyId);
        c.hook.reclaim(sellId);
        assertEq(c.usdc.balanceOf(alice), 100e6);
        assertEq(c.gEth.balanceOf(bob), 0.1e18);
        assertEq(c.hook.custody(Asset.Base), 0);
        assertEq(c.hook.custody(Asset.Quote), 0);
    }

    /// @dev Any mix of swaps and inventory moves (teleports, CCTP burns, LP payouts of any size) keeps the
    ///      input of every pending order in custody, so each one can still be reclaimed in full.
    function testFuzz_inventoryMoves_neverStrandPendingOrders(uint256 seed) public {
        c.hook.setRemoteHook(makeAddr("remoteHook"));
        uint64 firstId = c.hook.nextOrderId();
        uint256 owedToAlice;
        uint256 owedToBob;

        for (uint64 step = 1; step <= 16; step++) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            uint256 action = r % 5;
            uint256 baseCustody = c.hook.custody(Asset.Base);
            uint256 quoteCustody = c.hook.custody(Asset.Quote);
            if (action == 0) {
                uint256 quoteIn = bound(r >> 8, 0.1e6, 2_000e6);
                _buy(alice, quoteIn, 0, 0);
                owedToAlice += quoteIn;
            } else if (action == 1) {
                uint256 baseIn = bound(r >> 8, 1e14, 1e18);
                _sell(bob, baseIn, 0, 0);
                owedToBob += baseIn;
            } else if (action == 2) {
                uint128 amount = uint128(bound(r >> 8, 0, baseCustody));
                assertTrue(_deliver(c, abi.encodeCall(IGemelHook.teleportOut, (address(0), step, amount))));
            } else if (action == 3) {
                uint128 amount = uint128(bound(r >> 8, 0, quoteCustody));
                assertTrue(_deliver(c, abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), step, amount, 0))));
            } else {
                uint128 baseAmount = uint128(bound(r >> 8, 0, baseCustody));
                uint128 quoteAmount = uint128(bound(r >> 128, 0, quoteCustody));
                assertTrue(
                    _deliver(c, abi.encodeCall(IGemelHook.payLp, (address(0), step, lp, baseAmount, quoteAmount)))
                );
            }
            assertGe(c.hook.custody(Asset.Base), c.hook.owed(Asset.Base));
            assertGe(c.hook.custody(Asset.Quote), c.hook.owed(Asset.Quote));
        }

        vm.warp(T0 + 420);
        for (uint64 id = firstId; id < c.hook.nextOrderId(); id++) {
            c.hook.reclaim(id);
        }
        assertEq(c.usdc.balanceOf(alice), owedToAlice);
        assertEq(c.gEth.balanceOf(bob), owedToBob);
        assertEq(c.hook.owed(Asset.Base), 0);
        assertEq(c.hook.owed(Asset.Quote), 0);
    }

    function test_settle_payoutFailure_isolatedAndSkipped() public {
        address carol = makeAddr("carol");
        uint64 sellOk = _sell(bob, 0.1e18, 0, 0);
        uint64 sellBlocked = _sell(carol, 0.1e18, 0, 0);
        uint64 buyBlocked = _buy(carol, 50e6, 0, 0);
        uint64 buyOk = _buy(alice, 50e6, 0, 0);
        c.usdc.blacklist(carol);

        Fill[] memory fills = new Fill[](4);
        fills[0] = Fill(sellOk, 200e6, false);
        fills[1] = Fill(sellBlocked, 200e6, false);
        fills[2] = Fill(buyBlocked, 0, true);
        fills[3] = Fill(buyOk, 0, true);

        uint8 reason = uint8(SkipReason.PayoutFailed);
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.FillSkipped(sellBlocked, 1, reason);
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.FillSkipped(buyBlocked, 1, reason);
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.SettlementApplied(1, 1, 1, 2);
        assertTrue(_settle(1, fills));

        assertEq(c.usdc.balanceOf(bob), 200e6);
        assertEq(c.usdc.balanceOf(alice), 50e6);
        assertEq(c.usdc.balanceOf(carol), 0);
        assertEq(c.hook.orders(sellOk).status, c.hook.STATUS_FILLED());
        assertEq(c.hook.orders(sellBlocked).status, c.hook.STATUS_PENDING());
        assertEq(c.hook.orders(buyBlocked).status, c.hook.STATUS_PENDING());
        assertEq(c.hook.orders(buyOk).status, c.hook.STATUS_REFUNDED());
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE + 100e6 - 200e6 - 50e6);
        assertEq(c.hook.custody(Asset.Base), SEED_BASE + 0.2e18);
        _assertBacked(c);

        // Once the recipient can receive again, a later settlement pays the same order.
        c.usdc.unBlacklist(carol);
        assertTrue(_settle(2, _one(sellBlocked, 200e6, false)));
        assertEq(c.usdc.balanceOf(carol), 200e6);
        assertEq(c.hook.orders(sellBlocked).status, c.hook.STATUS_FILLED());
    }

    function test_settle_replayIsNoopButAcks() public {
        uint64 a = _buy(alice, 100e6, 0, 0);
        uint64 b = _buy(bob, 100e6, 0.06e18, 0);

        Fill[] memory first = new Fill[](2);
        first[0] = Fill(a, 0.05e18, false);
        first[1] = Fill(b, 0.05e18, false); // below bob's minimum
        assertTrue(_settle(1, first));
        _assertSettlement(1, true, 1, 0, 1);

        uint256 aliceGeth = c.gEth.balanceOf(alice);
        uint256 baseCustody = c.hook.custody(Asset.Base);
        uint256 quoteCustody = c.hook.custody(Asset.Quote);

        // A resend under the same id acts on nothing, whatever it carries, and repeats the stored ack.
        Fill[] memory second = new Fill[](2);
        second[0] = Fill(b, 0.06e18, false);
        second[1] = Fill(a, 0, true);
        vm.recordLogs();
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.settle, (address(0), 1, BATCH + 1, PRICE_X96 * 2, second))));
        Vm.Log[] memory logs = _hookLogs(c);
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], IGemelHook.SettlementApplied.selector);
        assertEq(logs[0].topics[1], bytes32(uint256(1)));
        assertEq(logs[0].data, abi.encode(uint8(1), uint8(0), uint8(1)));

        assertEq(c.gEth.balanceOf(alice), aliceGeth);
        assertEq(c.gEth.balanceOf(bob), 0);
        assertEq(c.hook.custody(Asset.Base), baseCustody);
        assertEq(c.hook.custody(Asset.Quote), quoteCustody);
        assertEq(c.hook.orders(a).status, c.hook.STATUS_FILLED());
        assertEq(c.hook.orders(b).status, c.hook.STATUS_PENDING());
        assertEq(c.hook.lastBatchId(), BATCH);
        assertEq(c.hook.lastPriceX96(), PRICE_X96);

        // A new id is a new settlement.
        assertTrue(_settle(2, _one(b, 0.06e18, false)));
        assertEq(c.gEth.balanceOf(bob), 0.06e18);
    }

    function test_settle_lastClearingNeverMovesBack() public {
        uint64 a = _buy(alice, 100e6, 0, 0);
        assertTrue(_deliver(c, _settlePayload(1, BATCH, PRICE_X96, _one(a, 0.05e18, false))));
        // A late resend of an older batch, under its own settle id, still applies but keeps the newest price.
        uint64 b = _buy(bob, 100e6, 0, 0);
        assertTrue(_deliver(c, _settlePayload(2, BATCH - 1, PRICE_X96 / 2, _one(b, 0.05e18, false))));
        assertEq(c.hook.orders(b).status, c.hook.STATUS_FILLED());
        assertEq(c.hook.lastBatchId(), BATCH);
        assertEq(c.hook.lastPriceX96(), PRICE_X96);
        // A newer batch moves it forward, even with no items for this chain.
        assertTrue(_deliver(c, _settlePayload(3, BATCH + 1, PRICE_X96 + 1, new Fill[](0))));
        assertEq(c.hook.lastBatchId(), BATCH + 1);
        assertEq(c.hook.lastPriceX96(), PRICE_X96 + 1);
        _assertSettlement(3, true, 0, 0, 0);
    }

    function test_settle_rejectsWrongSenderOrCaller() public {
        uint64 a = _buy(alice, 100e6, 0, 0);
        Fill[] memory fills = _one(a, 0.05e18, false);

        // Not through the callback proxy.
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, stranger, address(c.proxy)));
        vm.prank(stranger);
        c.hook.settle(rc, 1, BATCH, PRICE_X96, fills);

        // Through the proxy, but requested by another reactive contract.
        vm.expectRevert(abi.encodeWithSelector(AbstractCallback.CallbackNotAuthorized.selector, stranger, rc));
        vm.prank(address(c.proxy));
        c.hook.settle(stranger, 1, BATCH, PRICE_X96, fills);

        assertFalse(
            c.proxy.deliver(address(c.hook), _settlePayload(1, BATCH, PRICE_X96, fills), stranger, SETTLE_GAS_LIMIT)
        );

        assertEq(c.hook.orders(a).status, c.hook.STATUS_PENDING());
        assertEq(c.gEth.balanceOf(alice), 0);
        _assertSettlement(1, false, 0, 0, 0);

        // The clearing contract, through the proxy, settles.
        assertTrue(_settle(1, fills));
        assertEq(c.hook.orders(a).status, c.hook.STATUS_FILLED());
    }

    function test_callbacks_allRejectWrongSenderOrCaller() public {
        c.hook.setRemoteHook(makeAddr("remoteHook"));
        c.messenger.mintTo(address(c.hook), 10e6, 0);

        bytes[] memory payloads = new bytes[](5);
        payloads[0] = abi.encodeCall(IGemelHook.payLp, (address(0), 1, lp, 1e18, 1_000e6));
        payloads[1] = abi.encodeCall(IGemelHook.teleportOut, (address(0), 1, 1e18));
        payloads[2] = abi.encodeCall(IGemelHook.teleportIn, (address(0), 1, 1e18));
        payloads[3] = abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), 1, 1_000e6, 2.1e6));
        payloads[4] = abi.encodeCall(IGemelHook.absorbUsdc, (address(0), 1));

        uint256 gEthSupply = c.gEth.totalSupply();
        for (uint256 i; i < payloads.length; i++) {
            assertFalse(c.proxy.deliver(address(c.hook), payloads[i], stranger, SETTLE_GAS_LIMIT));

            vm.prank(stranger);
            (bool ok, bytes memory err) = address(c.hook).call(payloads[i]);
            assertFalse(ok);
            assertEq(err, abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, stranger, address(c.proxy)));
        }

        assertEq(c.hook.custody(Asset.Base), SEED_BASE);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE);
        assertEq(c.gEth.totalSupply(), gEthSupply);
        assertEq(c.usdc.balanceOf(address(c.hook)), 10e6);
        assertEq(c.messenger.burnCount(), 0);
        assertEq(c.gEth.balanceOf(lp), 0);

        // Custody only moves inside the hook's own PoolManager unlock.
        vm.expectRevert(BaseHook.NotPoolManager.selector);
        vm.prank(stranger);
        c.hook.unlockCallback(abi.encode(GemelHook.CustodyAction.Pay, stranger, uint256(1e18), uint256(0)));
    }

    function test_settle_rejectsMoreItemsThanItCounts() public {
        vm.expectRevert(GemelHook.TooManyFills.selector);
        vm.prank(address(c.proxy));
        c.hook.settle(rc, 1, BATCH, PRICE_X96, new Fill[](256));
        _assertSettlement(1, false, 0, 0, 0);

        // 255 items still fit the counters; unknown orders are skipped as not pending.
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.SettlementApplied(1, 0, 0, 255);
        vm.prank(address(c.proxy));
        c.hook.settle(rc, 1, BATCH, PRICE_X96, new Fill[](255));
    }

    function test_settle_twelveItems_fitsGasLimit() public {
        Fill[] memory fills = new Fill[](12);
        for (uint256 i; i < 12; i++) {
            // Fresh recipients are the worst case: every payout creates a token balance.
            address to = address(uint160(0xA11CE000 + i));
            fills[i] = i % 2 == 0
                ? Fill(_buy(to, 100e6, 0.04e18, 0), 0.05e18, false)
                : Fill(_sell(to, 0.1e18, 150e6, 0), 200e6, false);
            vm.cool(to);
        }
        // Settlement arrives in its own transaction, so nothing it touches is warm.
        vm.cool(address(c.hook));
        vm.cool(address(c.manager));
        vm.cool(address(c.gEth));
        vm.cool(address(c.usdc));
        vm.cool(address(c.proxy));

        uint256 before = gasleft();
        assertTrue(_settle(1, fills));
        uint256 used = before - gasleft();
        emit log_named_uint("settle of 12 fills, gas through the proxy", used);

        _assertSettlement(1, true, 12, 0, 0);
        for (uint256 i; i < 12; i++) {
            assertEq(c.hook.orders(fills[i].orderId).status, c.hook.STATUS_FILLED());
        }
        assertLt(used, SETTLE_GAS_LIMIT);
    }

    function test_settle_starvedDelivery_revertsWholeCall() public {
        Fill[] memory fills = new Fill[](2);
        fills[0] = Fill(_sell(address(0xF1), 0.1e18, 0, 0), 200e6, false);
        fills[1] = Fill(_sell(address(0xF2), 0.1e18, 0, 0), 200e6, false);
        bytes memory payload = abi.encodeCall(IGemelHook.settle, (rc, 1, BATCH, PRICE_X96, fills));
        bytes memory guard = abi.encodeWithSelector(GemelHook.OutOfGasForItem.selector);

        bool sawGuard;
        bool sawSettled;
        for (uint256 gasLimit = 30_000; gasLimit <= 400_000; gasLimit += 1_000) {
            uint256 snapshot = vm.snapshotState();
            _coolChain(c);
            vm.prank(address(c.proxy));
            (bool ok, bytes memory err) = address(c.hook).call{gas: gasLimit}(payload);
            if (ok) {
                // Enough gas: the settlement is applied normally, never with a spurious skip.
                sawSettled = true;
                _assertSettlement(1, true, 2, 0, 0);
            } else {
                // Starved: nothing is recorded or paid, so the clearing contract's resend starts clean.
                if (keccak256(err) == keccak256(guard)) sawGuard = true;
                _assertSettlement(1, false, 0, 0, 0);
                assertEq(c.hook.orders(fills[0].orderId).status, c.hook.STATUS_PENDING());
                assertEq(c.hook.orders(fills[1].orderId).status, c.hook.STATUS_PENDING());
                assertEq(c.usdc.balanceOf(address(0xF1)) + c.usdc.balanceOf(address(0xF2)), 0);
            }
            vm.revertToState(snapshot);
        }
        assertTrue(sawGuard);
        assertTrue(sawSettled);

        // Through the proxy: a tight limit fails cleanly, and the resend with the real limit settles.
        assertFalse(c.proxy.deliver(address(c.hook), _settlePayload(1, BATCH, PRICE_X96, fills), rc, 80_000));
        _assertSettlement(1, false, 0, 0, 0);
        assertTrue(_settle(1, fills));
        _assertSettlement(1, true, 2, 0, 0);
    }

    // ---------------------------------------------------------------- reclaim

    function test_reclaim_onlyAfterWindow() public {
        uint64 market = _buy(alice, 100e6, 0, 0); // opens at placedAt + 300 + 120
        uint64 limit = _sell(bob, 0.1e18, 0, T0 + 1_000); // opens at deadline + 120
        assertEq(c.hook.reclaimAt(market), T0 + 420);
        assertEq(c.hook.reclaimAt(limit), T0 + 1_120);

        vm.warp(T0 + 419);
        vm.expectRevert(GemelHook.TooEarly.selector);
        vm.prank(stranger);
        c.hook.reclaim(market);

        vm.warp(T0 + 420);
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.OrderReclaimed(market);
        vm.prank(stranger);
        c.hook.reclaim(market);

        // Anyone may trigger it; the input goes to the order's recipient.
        assertEq(c.usdc.balanceOf(alice), 100e6);
        assertEq(c.usdc.balanceOf(stranger), 0);
        assertEq(c.hook.orders(market).status, c.hook.STATUS_RECLAIMED());

        vm.expectRevert(GemelHook.NotPending.selector);
        c.hook.reclaim(market);

        // A limit order is not reclaimable while it may still rest.
        vm.warp(T0 + 1_119);
        vm.expectRevert(GemelHook.TooEarly.selector);
        c.hook.reclaim(limit);

        vm.warp(T0 + 1_120);
        c.hook.reclaim(limit);
        assertEq(c.gEth.balanceOf(bob), 0.1e18);
        assertEq(c.hook.orders(limit).status, c.hook.STATUS_RECLAIMED());

        assertEq(c.hook.custody(Asset.Base), SEED_BASE);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE);

        vm.expectRevert(GemelHook.NotPending.selector);
        c.hook.reclaim(99);
    }

    function test_reclaimThenLateFill_skippedNotPaidTwice() public {
        uint64 a = _buy(alice, 100e6, 0, 0);
        vm.warp(T0 + 420);
        c.hook.reclaim(a);

        uint8 reason = uint8(SkipReason.NotPending);
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.FillSkipped(a, 1, reason);
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.SettlementApplied(1, 0, 0, 1);
        assertTrue(_settle(1, _one(a, 0.05e18, false)));

        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.FillSkipped(a, 2, reason);
        assertTrue(_settle(2, _one(a, 0, true)));

        assertEq(c.usdc.balanceOf(alice), 100e6);
        assertEq(c.gEth.balanceOf(alice), 0);
        assertEq(c.hook.orders(a).status, c.hook.STATUS_RECLAIMED());
        assertEq(c.hook.custody(Asset.Base), SEED_BASE);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE);
    }

    // ---------------------------------------------------------------- liquidity

    function test_deposit_movesTokensToClaims() public {
        assertEq(c.hook.nextDepositId(), 2);
        c.gEth.ownerMint(alice, 2e18);
        c.usdc.mint(alice, 3_500e6);

        vm.startPrank(alice);
        c.gEth.approve(address(c.hook), type(uint256).max);
        c.usdc.approve(address(c.hook), type(uint256).max);

        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.LiquidityDeposited(2, alice, 2e18, 3_000e6);
        c.hook.deposit(2e18, 3_000e6);

        // One side may be empty.
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.LiquidityDeposited(3, alice, 0, 500e6);
        c.hook.deposit(0, 500e6);

        vm.expectRevert(GemelHook.ZeroDeposit.selector);
        c.hook.deposit(0, 0);
        vm.stopPrank();

        assertEq(c.gEth.balanceOf(alice), 0);
        assertEq(c.usdc.balanceOf(alice), 0);
        assertEq(c.hook.custody(Asset.Base), SEED_BASE + 2e18);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE + 3_500e6);
        assertEq(c.gEth.balanceOf(address(c.hook)), 0);
        assertEq(c.usdc.balanceOf(address(c.hook)), 0);
        _assertBacked(c);
        assertEq(c.hook.nextDepositId(), 4);
    }

    function test_requestWithdraw_onlyEmits() public {
        assertEq(c.hook.nextWithdrawId(), 1);

        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.WithdrawRequested(1, lp, 1_000, 0.1e18, 100e6);
        vm.prank(lp);
        c.hook.requestWithdraw(1_000, 0.1e18, 100e6);

        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.WithdrawRequested(2, alice, 5, 0, 0);
        vm.prank(alice);
        c.hook.requestWithdraw(5, 0, 0);

        vm.expectRevert(GemelHook.ZeroShares.selector);
        c.hook.requestWithdraw(0, 1, 1);

        assertEq(c.hook.nextWithdrawId(), 3);
        assertEq(c.hook.custody(Asset.Base), SEED_BASE);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE);
    }

    function test_payLp_idempotent() public {
        address payee = makeAddr("payee");

        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.LpPaid(1, payee, 1e18, 500e6);
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.payLp, (address(0), 1, payee, 1e18, 500e6))));

        assertEq(c.gEth.balanceOf(payee), 1e18);
        assertEq(c.usdc.balanceOf(payee), 500e6);
        assertEq(c.hook.custody(Asset.Base), SEED_BASE - 1e18);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE - 500e6);

        // A resend pays nothing and repeats what was paid.
        vm.recordLogs();
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.payLp, (address(0), 1, payee, 2e18, 900e6))));
        Vm.Log[] memory logs = _hookLogs(c);
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], IGemelHook.LpPaid.selector);
        assertEq(logs[0].topics[1], bytes32(uint256(1)));
        assertEq(logs[0].topics[2], bytes32(uint256(uint160(payee))));
        assertEq(logs[0].data, abi.encode(uint128(1e18), uint128(500e6)));
        assertEq(c.gEth.balanceOf(payee), 1e18);
        assertEq(c.usdc.balanceOf(payee), 500e6);
        assertEq(c.hook.custody(Asset.Base), SEED_BASE - 1e18);

        // One side may be empty.
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.LpPaid(2, payee, 0, 100e6);
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.payLp, (address(0), 2, payee, 0, 100e6))));
        assertEq(c.usdc.balanceOf(payee), 600e6);
        _assertBacked(c);
    }

    function test_payLp_failureNotMarkedDone_resendPays() public {
        address payee = makeAddr("payee");
        c.usdc.blacklist(payee);
        bytes memory payload = abi.encodeCall(IGemelHook.payLp, (address(0), 1, payee, 1e18, 500e6));

        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.LpPayFailed(1);
        assertTrue(_deliver(c, payload));

        // Both legs share one payout: the gETH leg is not paid either.
        assertEq(c.gEth.balanceOf(payee), 0);
        assertEq(c.hook.custody(Asset.Base), SEED_BASE);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE);

        // More than custody fails the same way instead of reverting.
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.LpPayFailed(2);
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.payLp, (address(0), 2, lp, SEED_BASE + 1, 0))));

        c.usdc.unBlacklist(payee);
        vm.expectEmit(true, true, false, true, address(c.hook));
        emit IGemelHook.LpPaid(1, payee, 1e18, 500e6);
        assertTrue(_deliver(c, payload));
        assertEq(c.gEth.balanceOf(payee), 1e18);
        assertEq(c.usdc.balanceOf(payee), 500e6);
    }

    // ---------------------------------------------------------------- inventory moves

    function test_teleport_burnThenMint_conservesSupply() public {
        GemelChain memory d = _deployChain(1, rc, BASE_DOMAIN);
        uint256 supply = c.gEth.totalSupply() + d.gEth.totalSupply();

        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.TeleportedOut(1, 2e18);
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.teleportOut, (address(0), 1, 2e18))));

        assertEq(c.hook.custody(Asset.Base), SEED_BASE - 2e18);
        assertEq(c.gEth.balanceOf(address(c.hook)), 0);
        assertEq(c.gEth.totalSupply() + d.gEth.totalSupply(), supply - 2e18); // in flight
        _assertBacked(c);

        vm.expectEmit(true, false, false, true, address(d.hook));
        emit IGemelHook.TeleportedIn(1, 2e18);
        assertTrue(_deliver(d, abi.encodeCall(IGemelHook.teleportIn, (address(0), 1, 2e18))));

        assertEq(d.hook.custody(Asset.Base), 2e18);
        assertEq(d.gEth.balanceOf(address(d.hook)), 0);
        assertEq(c.gEth.totalSupply() + d.gEth.totalSupply(), supply);
        _assertBacked(d);

        // Resends acknowledge with the stored amount and move nothing.
        vm.recordLogs();
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.teleportOut, (address(0), 1, 3e18))));
        Vm.Log[] memory logs = _hookLogs(c);
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], IGemelHook.TeleportedOut.selector);
        assertEq(logs[0].data, abi.encode(uint128(2e18)));

        vm.recordLogs();
        assertTrue(_deliver(d, abi.encodeCall(IGemelHook.teleportIn, (address(0), 1, 3e18))));
        logs = _hookLogs(d);
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], IGemelHook.TeleportedIn.selector);
        assertEq(logs[0].data, abi.encode(uint128(2e18)));

        assertEq(c.hook.custody(Asset.Base), SEED_BASE - 2e18);
        assertEq(d.hook.custody(Asset.Base), 2e18);
        assertEq(c.gEth.totalSupply() + d.gEth.totalSupply(), supply);
    }

    function test_teleportOut_insufficientCustody_emitsFailure_noRevert() public {
        assertEq(uint8(MoveFailure.InsufficientCustody), 1);
        uint256 supply = c.gEth.totalSupply();
        bytes memory payload = abi.encodeCall(IGemelHook.teleportOut, (address(0), 1, SEED_BASE + 1));

        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.TeleportFailed(1, uint8(MoveFailure.InsufficientCustody));
        assertTrue(_deliver(c, payload));

        assertEq(c.hook.custody(Asset.Base), SEED_BASE);
        assertEq(c.gEth.totalSupply(), supply);
        assertEq(c.gEth.balanceOf(address(c.hook)), 0);
        _assertMove(c.hook.teleportsOut, 1, MoveFailure.InsufficientCustody, 0);

        // The id is closed: even once custody would cover it, a resend repeats the failure and moves nothing.
        _seed(c, 1e18, 0);
        vm.recordLogs();
        assertTrue(_deliver(c, payload));
        _assertOnlyFailure(c, IGemelHook.TeleportFailed.selector, 1, MoveFailure.InsufficientCustody);
        assertEq(c.hook.custody(Asset.Base), SEED_BASE + 1e18);
        assertEq(c.gEth.totalSupply(), supply + 1e18);
    }

    function test_bridgeUsdcOut_callsMessengerWithForwardHook() public {
        address remote = makeAddr("remoteHook");
        bytes memory payload = abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), 1, 1_000e6, 2.1e6));
        c.hook.setRemoteHook(remote);
        uint256 supply = c.usdc.totalSupply();

        vm.expectCall(
            address(c.messenger),
            abi.encodeCall(
                MockTokenMessenger.depositForBurnWithHook,
                (
                    1_000e6,
                    UNICHAIN_DOMAIN,
                    bytes32(uint256(uint160(remote))),
                    address(c.usdc),
                    bytes32(0),
                    2.1e6,
                    1000,
                    FORWARD_HOOK
                )
            )
        );
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.UsdcBridgedOut(1, 1_000e6);
        assertTrue(_deliver(c, payload));

        (
            uint256 amount,
            uint32 destinationDomain,
            bytes32 mintRecipient,
            address burnToken,
            bytes32 destinationCaller,
            uint256 maxFee,
            uint32 minFinalityThreshold,
            bytes memory hookData,
            address depositor
        ) = c.messenger.lastBurn();
        assertEq(amount, 1_000e6);
        assertEq(destinationDomain, UNICHAIN_DOMAIN);
        assertEq(mintRecipient, bytes32(uint256(uint160(remote))));
        assertEq(burnToken, address(c.usdc));
        assertEq(destinationCaller, bytes32(0));
        assertEq(maxFee, 2.1e6);
        assertEq(minFinalityThreshold, 1000);
        assertEq(hookData, FORWARD_HOOK);
        assertEq(hookData.length, 32);
        assertEq(depositor, address(c.hook));

        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE - 1_000e6);
        assertEq(c.usdc.totalSupply(), supply - 1_000e6);
        assertEq(c.usdc.balanceOf(address(c.hook)), 0);
        assertEq(c.usdc.allowance(address(c.hook), address(c.messenger)), 0);
        _assertBacked(c);

        // A resend acknowledges and burns nothing more.
        vm.recordLogs();
        assertTrue(_deliver(c, payload));
        Vm.Log[] memory logs = _hookLogs(c);
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], IGemelHook.UsdcBridgedOut.selector);
        assertEq(logs[0].data, abi.encode(uint128(1_000e6)));
        assertEq(c.messenger.burnCount(), 1);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE - 1_000e6);
    }

    function test_bridgeUsdcOut_messengerRevert_reabsorbs() public {
        c.hook.setRemoteHook(makeAddr("remoteHook"));
        uint256 supply = c.usdc.totalSupply();

        // The messenger refuses a fee cap that is not below the amount.
        assertEq(uint8(MoveFailure.MessengerReverted), 3);
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.BridgeFailed(1, uint8(MoveFailure.MessengerReverted));
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), 1, 1_000e6, 1_000e6))));

        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE);
        assertEq(c.usdc.balanceOf(address(c.hook)), 0);
        assertEq(c.usdc.allowance(address(c.hook), address(c.messenger)), 0);
        assertEq(c.usdc.totalSupply(), supply);
        assertEq(c.messenger.burnCount(), 0);
        _assertBacked(c);

        _assertMove(c.hook.usdcBridgesOut, 1, MoveFailure.MessengerReverted, 0);

        // The id is closed: a resend, even with a fee the messenger would take, repeats the failure.
        vm.recordLogs();
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), 1, 1_000e6, 2.1e6))));
        _assertOnlyFailure(c, IGemelHook.BridgeFailed.selector, 1, MoveFailure.MessengerReverted);
        assertEq(c.messenger.burnCount(), 0);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE);

        // The clearing contract re-plans under a new id.
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.UsdcBridgedOut(2, 1_000e6);
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), 2, 1_000e6, 2.1e6))));
        assertEq(c.messenger.burnCount(), 1);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE - 1_000e6);
    }

    function test_bridgeUsdcOut_noRemoteHook_emitsFailure() public {
        assertEq(uint8(MoveFailure.NoRemoteHook), 2);
        bytes memory payload = abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), 1, 1_000e6, 2.1e6));

        // Without the remote hook there is no mint recipient: nothing moves and the call still succeeds.
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.BridgeFailed(1, uint8(MoveFailure.NoRemoteHook));
        assertTrue(_deliver(c, payload));

        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE);
        assertEq(c.usdc.balanceOf(address(c.hook)), 0);
        assertEq(c.messenger.burnCount(), 0);
        _assertMove(c.hook.usdcBridgesOut, 1, MoveFailure.NoRemoteHook, 0);

        // Binding the remote hook later does not reopen the id.
        c.hook.setRemoteHook(makeAddr("remoteHook"));
        vm.recordLogs();
        assertTrue(_deliver(c, payload));
        _assertOnlyFailure(c, IGemelHook.BridgeFailed.selector, 1, MoveFailure.NoRemoteHook);
        assertEq(c.messenger.burnCount(), 0);

        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.UsdcBridgedOut(2, 1_000e6);
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), 2, 1_000e6, 2.1e6))));
        assertEq(c.messenger.burnCount(), 1);
    }

    function test_bridgeUsdcOut_insufficientCustody_emitsFailure() public {
        c.hook.setRemoteHook(makeAddr("remoteHook"));
        uint256 supply = c.usdc.totalSupply();
        bytes memory payload = abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), 1, uint128(SEED_QUOTE) + 1, 2.1e6));

        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.BridgeFailed(1, uint8(MoveFailure.InsufficientCustody));
        assertTrue(_deliver(c, payload));

        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE);
        assertEq(c.usdc.balanceOf(address(c.hook)), 0);
        assertEq(c.usdc.allowance(address(c.hook), address(c.messenger)), 0);
        assertEq(c.usdc.totalSupply(), supply);
        assertEq(c.messenger.burnCount(), 0);
        _assertMove(c.hook.usdcBridgesOut, 1, MoveFailure.InsufficientCustody, 0);

        vm.recordLogs();
        assertTrue(_deliver(c, payload));
        _assertOnlyFailure(c, IGemelHook.BridgeFailed.selector, 1, MoveFailure.InsufficientCustody);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE);
    }

    function test_absorbUsdc_movesBalanceToClaims() public {
        // CCTP mints the net amount straight to the hook.
        c.messenger.mintTo(address(c.hook), 1_000e6, 0.13e6);
        uint128 net = 999.87e6;

        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.UsdcAbsorbed(5, net);
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.absorbUsdc, (address(0), 5))));

        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE + net);
        assertEq(c.usdc.balanceOf(address(c.hook)), 0);
        _assertBacked(c);

        // A resend repeats the stored amount and leaves a later arrival for its own id.
        c.messenger.mintTo(address(c.hook), 10e6, 0);
        vm.recordLogs();
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.absorbUsdc, (address(0), 5))));
        Vm.Log[] memory logs = _hookLogs(c);
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], IGemelHook.UsdcAbsorbed.selector);
        assertEq(logs[0].data, abi.encode(net));
        assertEq(c.usdc.balanceOf(address(c.hook)), 10e6);
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE + net);

        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.UsdcAbsorbed(6, 10e6);
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.absorbUsdc, (address(0), 6))));

        // Nothing to absorb is still acknowledged.
        vm.expectEmit(true, false, false, true, address(c.hook));
        emit IGemelHook.UsdcAbsorbed(7, 0);
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.absorbUsdc, (address(0), 7))));
        assertEq(c.hook.custody(Asset.Quote), SEED_QUOTE + net + 10e6);
    }

    // ---------------------------------------------------------------- safety valves

    function test_pause_blocksSwapsNotReclaims() public {
        uint64 a = _buy(alice, 100e6, 0, 0);
        uint64 b = _buy(bob, 100e6, 0, 0);

        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vm.prank(stranger);
        c.hook.pause();

        vm.expectEmit(false, false, false, true, address(c.hook));
        emit IPausable.Paused(address(this));
        c.hook.pause();
        assertTrue(c.hook.paused());

        bytes memory paused = abi.encodeWithSelector(Pausable.EnforcedPause.selector);
        _expectHookRevert(c, IHooks.beforeSwap.selector, paused);
        _swapExactIn(c, trader, true, 100e6, _hookData(alice, 0, 0));
        _expectHookRevert(c, IHooks.beforeSwap.selector, paused);
        _swapExactIn(c, trader, false, 0.1e18, _hookData(alice, 0, 0));

        c.gEth.ownerMint(lp, 1e18);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vm.prank(lp);
        c.hook.deposit(1e18, 0);

        // Every way out stays open.
        vm.prank(lp);
        c.hook.requestWithdraw(1_000, 0, 0);
        assertEq(c.hook.nextWithdrawId(), 2);

        assertTrue(_settle(1, _one(b, 0.05e18, false)));
        assertEq(c.hook.orders(b).status, c.hook.STATUS_FILLED());

        vm.warp(T0 + 420);
        vm.prank(stranger);
        c.hook.reclaim(a);
        assertEq(c.usdc.balanceOf(alice), 100e6);

        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vm.prank(stranger);
        c.hook.unpause();

        vm.expectEmit(false, false, false, true, address(c.hook));
        emit IPausable.Unpaused(address(this));
        c.hook.unpause();
        uint64 next = _buy(alice, 100e6, 0, 0);
        assertEq(c.hook.orders(next).status, c.hook.STATUS_PENDING());
        vm.prank(lp);
        c.hook.deposit(1e18, 0);
    }

    function test_coverDebt_paysProxy() public {
        vm.deal(address(this), 1 ether);
        (bool sent,) = address(c.hook).call{value: 1 ether}("");
        assertTrue(sent);
        c.proxy.setDebt(address(c.hook), 0.3 ether);

        vm.prank(stranger);
        c.hook.coverDebt();
        assertEq(c.proxy.debt(address(c.hook)), 0);
        assertEq(address(c.proxy).balance, 0.3 ether);
        assertEq(address(c.hook).balance, 0.7 ether);

        // Nothing owed, nothing paid.
        c.hook.coverDebt();
        assertEq(address(c.hook).balance, 0.7 ether);

        c.proxy.setDebt(address(c.hook), 1 ether);
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.InsufficientFunds.selector, 1 ether, 0.7 ether));
        c.hook.coverDebt();
    }

    // ---------------------------------------------------------------- helpers

    /// @dev Mints both tokens to the LP and deposits them through the hook.
    function _seed(GemelChain memory chain, uint128 baseAmount, uint128 quoteAmount) internal {
        if (baseAmount > 0) chain.gEth.ownerMint(lp, baseAmount);
        if (quoteAmount > 0) chain.usdc.mint(lp, quoteAmount);
        vm.startPrank(lp);
        chain.gEth.approve(address(chain.hook), type(uint256).max);
        chain.usdc.approve(address(chain.hook), type(uint256).max);
        chain.hook.deposit(baseAmount, quoteAmount);
        vm.stopPrank();
    }

    function _buy(address recipient, uint256 quoteIn, uint128 minOut, uint40 deadline) internal returns (uint64 id) {
        id = c.hook.nextOrderId();
        _swapExactIn(c, trader, true, quoteIn, _hookData(recipient, minOut, deadline));
    }

    function _sell(address recipient, uint256 baseIn, uint128 minOut, uint40 deadline) internal returns (uint64 id) {
        id = c.hook.nextOrderId();
        _swapExactIn(c, trader, false, baseIn, _hookData(recipient, minOut, deadline));
    }

    function _one(uint64 orderId, uint128 amountOut, bool refund) internal pure returns (Fill[] memory fills) {
        fills = new Fill[](1);
        fills[0] = Fill(orderId, amountOut, refund);
    }

    function _settlePayload(uint64 settleId, uint64 batchId, uint256 priceX96, Fill[] memory fills)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeCall(IGemelHook.settle, (address(0), settleId, batchId, priceX96, fills));
    }

    function _settle(uint64 settleId, Fill[] memory fills) internal returns (bool) {
        return _deliver(c, _settlePayload(settleId, BATCH, PRICE_X96, fills));
    }

    /// @dev Delivers a callback the way Reactive does: through the proxy, with the RC address injected.
    function _deliver(GemelChain memory chain, bytes memory payload) internal returns (bool) {
        return chain.proxy.deliver(address(chain.hook), payload, rc, SETTLE_GAS_LIMIT);
    }

    /// @dev Recorded logs emitted by `chain`'s hook.
    function _hookLogs(GemelChain memory chain) internal view returns (Vm.Log[] memory out) {
        Vm.Log[] memory all = vm.getRecordedLogs();
        uint256 n;
        for (uint256 i; i < all.length; i++) {
            if (all[i].emitter == address(chain.hook)) n++;
        }
        out = new Vm.Log[](n);
        n = 0;
        for (uint256 i; i < all.length; i++) {
            if (all[i].emitter == address(chain.hook)) out[n++] = all[i];
        }
    }

    /// @dev Only the hook holds claims here, so the PoolManager's tokens equal the hook's custody.
    function _assertBacked(GemelChain memory chain) internal view {
        assertEq(chain.gEth.balanceOf(address(chain.manager)), chain.hook.custody(Asset.Base));
        assertEq(chain.usdc.balanceOf(address(chain.manager)), chain.hook.custody(Asset.Quote));
    }

    /// @dev Pays every free unit of both assets out to the LP, leaving only order escrow in custody.
    function _drainFreeCustody() internal {
        assertTrue(_deliver(c, abi.encodeCall(IGemelHook.payLp, (address(0), 99, lp, SEED_BASE, SEED_QUOTE))));
        assertEq(c.hook.custody(Asset.Base), c.hook.owed(Asset.Base));
        assertEq(c.hook.custody(Asset.Quote), c.hook.owed(Asset.Quote));
    }

    /// @dev Every pending order's input is still in custody.
    function _assertCovered(GemelChain memory chain) internal view {
        assertGe(chain.hook.custody(Asset.Base), chain.hook.owed(Asset.Base), "gETH owed back is not covered");
        assertGe(chain.hook.custody(Asset.Quote), chain.hook.owed(Asset.Quote), "USDC owed back is not covered");
    }

    /// @dev Marks everything a settlement touches as cold, as in a fresh transaction.
    function _coolChain(GemelChain memory chain) internal {
        vm.cool(address(chain.hook));
        vm.cool(address(chain.manager));
        vm.cool(address(chain.gEth));
        vm.cool(address(chain.usdc));
        vm.cool(address(chain.proxy));
    }

    /// @dev The recorded logs hold exactly one hook log: the failure ack `selector(id, reason)`.
    function _assertOnlyFailure(GemelChain memory chain, bytes32 selector, uint64 id, MoveFailure reason)
        internal
        view
    {
        Vm.Log[] memory logs = _hookLogs(chain);
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], selector);
        assertEq(logs[0].topics[1], bytes32(uint256(id)));
        assertEq(logs[0].data, abi.encode(uint8(reason)));
    }

    function _assertMove(
        function(uint64) external view returns (bool, MoveFailure, uint128) receipts,
        uint64 id,
        MoveFailure failure,
        uint128 amount
    ) internal view {
        (bool done, MoveFailure f, uint128 a) = receipts(id);
        assertTrue(done);
        assertEq(uint8(f), uint8(failure));
        assertEq(a, amount);
    }

    function _assertSettlement(uint64 settleId, bool applied, uint8 filled, uint8 refunded, uint8 skipped)
        internal
        view
    {
        (bool a, uint8 f, uint8 r, uint8 s) = c.hook.settlements(settleId);
        assertEq(a, applied);
        assertEq(f, filled);
        assertEq(r, refunded);
        assertEq(s, skipped);
    }
}
