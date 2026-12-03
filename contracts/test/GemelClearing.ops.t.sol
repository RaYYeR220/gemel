// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Vm} from "forge-std/Test.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";

import {Asset, Fill, MoveFailure, SkipReason} from "../src/GemelTypes.sol";
import {IGemelClearing} from "../src/interfaces/IGemelClearing.sol";
import {IGemelHook} from "../src/interfaces/IGemelHook.sol";
import {Book} from "../src/clearing/Book.sol";
import {GemelClearing} from "../src/clearing/GemelClearing.sol";
import {Outbox} from "../src/clearing/Outbox.sol";
import {Operations} from "../src/clearing/Operations.sol";
import {MockSystem, MockSystemLib, VmEtch} from "./utils/MockSystem.sol";
import {MockTokenMessenger} from "./utils/MockTokenMessenger.sol";
import {GemelClearingHarness} from "./utils/GemelClearingHarness.sol";
import {GemelFixture} from "./utils/GemelFixture.sol";

/// @notice Stand-in for the Reactive system contract when metering a reaction: one event per callback request,
///         about what a request costs on Lasna.
contract OpsMeter {
    event CallbackRequested(uint256 chainId, address recipient, uint64 gasLimit, bytes payload);

    function subscribe(uint256, address, uint256, uint256, uint256, uint256) external {}

    function unsubscribe(uint256, address, uint256, uint256, uint256, uint256) external {}

    function requestCallbackV_1_0(ISystemContract.CallbackConfiguration_V_1_0 memory c) external {
        emit CallbackRequested(c.chainId, c.recipient, c.gasLimit, c.payload);
    }
}

/// @notice The clearing contract's work besides clearing: resending callbacks, LP shares and payouts, and moving
///         inventory between the two chains.
contract GemelClearingOpsTest is GemelFixture {
    address internal constant SYSTEM = 0x8888888888888888888888888888888888888888;
    address internal constant CRON = 0x0000000000000000000000000000000000fffFfF;
    uint256 internal constant CRON1 = 0xf02d6ea5c22a71cffe930a4523fcb4f129be6c804db50e4202fb4e0b07ccb514;
    uint256 internal constant MINT_AND_WITHDRAW = 0x50c55e915134d457debfa58eb6f4342956f8b0616d51a89a3659360178e1ab63;

    uint256 internal constant BASE_ID = 84532;
    uint256 internal constant UNI_ID = 1301;
    uint40 internal constant T0 = 1_700_000_000;

    // Topic0 of every hook event, from the signatures rather than the interface under test.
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

    // 100 gETH and 200,000 USDC: a mid price of 2,000 USDC per gETH.
    uint128 internal constant RB = 100e18;
    uint128 internal constant RQ = 200_000e6;
    uint128 internal constant HALF_B = 50e18;
    uint128 internal constant HALF_Q = 100_000e6;
    /// @dev One LP's seed deposit on each chain.
    uint128 internal constant SEED_B = 5e18;
    uint128 internal constant SEED_Q = 10_000e6;

    uint64 internal constant CALLBACK_GAS = 500_000;
    /// @dev Ticks a waiting exit may take to be valued under continuous trading with settlements answered two ticks
    ///      late: the streak's ticks, the drain, and the step.
    uint256 internal constant MAX_EXIT_WAIT_TICKS = 12;
    uint64 internal constant BRIDGE_GAS = 700_000;

    /// @dev One decoded callback request.
    struct Call {
        uint8 chain;
        uint64 gasLimit;
        bytes4 selector;
        bytes payload;
    }

    MockSystem internal sys;
    GemelClearingHarness internal rc;
    uint256 internal maturity;
    address internal owner;
    address internal hook0;
    address internal hook1;
    address internal messenger0;
    address internal messenger1;
    address internal alice;
    address internal lp1;
    address internal lp2;
    address internal usdcToken;
    /// @dev Order ids for `_staleEntries`, clear of every id the tests use.
    uint64 internal nextFiller = 5000;
    /// @dev USDC `_serveNow` has minted into each chain's hook and not yet absorbed.
    uint256[2] internal unabsorbed;
    /// @dev While set, `_pump` holds `settle` callbacks back in `heldCalls` instead of delivering them.
    bool internal holdSettles;
    ISystemContract.CallbackConfiguration_V_1_0[] internal heldCalls;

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
        lp1 = makeAddr("lp1");
        lp2 = makeAddr("lp2");
        usdcToken = makeAddr("usdc");
        rc = new GemelClearingHarness(owner);
        vm.startPrank(owner);
        rc.configureChain(0, BASE_ID, hook0, messenger0);
        rc.configureChain(1, UNI_ID, hook1, messenger1);
        rc.setUsdc(0, usdcToken);
        rc.setUsdc(1, usdcToken);
        vm.stopPrank();
        maturity = rc.MATURITY_BLOCKS();
    }

    // ---------------------------------------------------------------- resend

    function test_resend_afterTimeout_thenStuckAfter3() public {
        rc.seedPool(RB, RQ, HALF_B, HALF_Q, HALF_B, HALF_Q);
        _place(0, 1, true, 1000e6, 0, 0);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        bytes memory sent = c[0].payload;
        uint256 sentAt = vm.getBlockNumber();
        uint256 timeout = rc.ACK_TIMEOUT_BLOCKS();
        uint8 tries = uint8(1 + rc.MAX_RESENDS());

        for (uint8 attempt = 2; attempt <= tries; ++attempt) {
            // Nothing goes out again before the timeout.
            _ticksUntil(sentAt + timeout - 1);
            assertEq(sys.queuedLength(), 0, "resent early");
            vm.expectEmit(address(rc));
            emit IGemelClearing.CallbackSent(Outbox.SETTLE, 1, 0, attempt);
            _tick();
            c = _calls();
            assertEq(c.length, 1);
            // The same settlement, rebuilt from storage.
            assertEq(c[0].payload, sent);
            assertEq(c[0].gasLimit, 300_000 + 110_000);
            assertEq(rc.outboxOf(Outbox.SETTLE, 1).attempts, attempt);
            assertEq(rc.outboxOf(Outbox.SETTLE, 1).sentBlock, vm.getBlockNumber());
            assertTrue(rc.cronActive());
            sentAt = vm.getBlockNumber();
        }

        // After its last try the callback is given up as Stuck: kept, no longer waited on, never sent again.
        _ticksUntil(sentAt + timeout - 1);
        vm.expectEmit(address(rc));
        emit IGemelClearing.CallbackStuck(Outbox.SETTLE, 1);
        _tick();
        assertEq(sys.queuedLength(), 0);
        Outbox.Entry memory e = rc.outboxOf(Outbox.SETTLE, 1);
        assertEq(e.kind, Outbox.SETTLE);
        assertEq(e.attempts, Outbox.STUCK | tries);
        assertEq(rc.outboxLive(), 0);
        assertFalse(rc.cronActive());
        _ticks(3 * timeout);
        assertEq(sys.queuedLength(), 0);

        // A late acknowledgement is still applied, and the count of waiting callbacks stays right.
        _ack(0, 1);
        assertEq(rc.orderOf(0, 1).state, Book.DONE);
        assertEq(rc.outboxOf(Outbox.SETTLE, 1).kind, 0);
        assertEq(rc.outboxLive(), 0);
    }

    function test_stuckEntries_dontKeepCronAlive() public {
        _seedLp(1);
        _withdraw(0, 1, lp1, uint128(rc.sharesOf(lp1) / 4), 0, 0);
        _tick();
        assertEq(_only(_calls(), IGemelHook.payLp.selector).length, 1);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_SENT);

        // Never acknowledged: three resends, then Stuck.
        uint256 timeout = rc.ACK_TIMEOUT_BLOCKS();
        for (uint256 i; i < rc.MAX_RESENDS(); ++i) {
            _ticks(timeout);
            assertEq(_only(_calls(), IGemelHook.payLp.selector).length, 1);
            assertTrue(rc.cronActive());
        }
        _ticks(timeout - 1);
        vm.expectEmit(address(rc));
        emit IGemelClearing.CallbackStuck(Outbox.PAY_LP, 1);
        _tick();
        assertEq(_calls().length, 0);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_STUCK);
        assertEq(rc.outboxLive(), 0);
        // Nothing else to do, and a Stuck callback is not work: Cron1 goes off.
        assertFalse(rc.cronActive());

        // A late payout acknowledgement closes it without upsetting the count.
        _lpPaid(0, 1);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_PAID);
        assertEq(rc.outboxOf(Outbox.PAY_LP, 1).kind, 0);
        assertEq(rc.outboxLive(), 0);
    }

    function test_retryStuck_sendsOnceMore() public {
        _seedLp(1);
        _withdraw(0, 1, lp1, uint128(rc.sharesOf(lp1) / 4), 0, 0);
        _tick();
        Call[] memory c = _only(_calls(), IGemelHook.payLp.selector);
        bytes memory sent = c[0].payload;
        _ticks(rc.ACK_TIMEOUT_BLOCKS() * (1 + rc.MAX_RESENDS()));
        _calls();
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_STUCK);

        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vm.prank(alice);
        rc.retryStuck(Outbox.PAY_LP, 1);
        // Only a Stuck entry can be retried.
        vm.expectRevert(Operations.NotStuck.selector);
        vm.prank(owner);
        rc.retryStuck(Outbox.SETTLE, 1);

        vm.expectEmit(address(rc));
        emit IGemelClearing.CallbackSent(Outbox.PAY_LP, 1, 0, 5);
        vm.prank(owner);
        rc.retryStuck(Outbox.PAY_LP, 1);
        c = _calls();
        assertEq(c.length, 1);
        assertEq(c[0].payload, sent);
        // It stays Stuck: not counted, not resent by the ticks.
        assertEq(rc.outboxLive(), 0);
        _ticks(rc.ACK_TIMEOUT_BLOCKS() + 1);
        assertEq(_calls().length, 0);
        _lpPaid(0, 1);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_PAID);
        _assertBooksBalance();
    }

    // ---------------------------------------------------------------- deposits

    function test_deposit_firstSetsReserves_minusMinLiquidity() public {
        uint128 b = 10e18;
        uint128 q = 20_000e6;
        _deposit(0, 1, lp1, b, q);
        assertTrue(rc.cronActive());
        assertEq(rc.depositOf(0, 1).state, Operations.DEPOSIT_PENDING);

        uint256 root = _isqrt(uint256(b) * q);
        uint256 minLiquidity = rc.MINIMUM_LIQUIDITY();
        _ticks(maturity - 1);
        vm.expectEmit(address(rc));
        emit IGemelClearing.SharesMinted(address(0), minLiquidity);
        vm.expectEmit(address(rc));
        emit IGemelClearing.SharesMinted(lp1, root - minLiquidity);
        _tick();

        // The first deposit sets the price; MINIMUM_LIQUIDITY of its shares are locked for good.
        assertEq(rc.totalShares(), root);
        assertEq(rc.sharesOf(lp1), root - minLiquidity);
        assertEq(rc.sharesOf(address(0)), minLiquidity);
        (uint256 rb, uint256 rq) = rc.reserves();
        assertEq(rb, b);
        assertEq(rq, q);
        assertEq(rc.custodyOf(0, Asset.Base), b);
        assertEq(rc.custodyOf(0, Asset.Quote), q);
        assertEq(rc.depositOf(0, 1).state, Operations.DEPOSIT_MATURED);
        // All of it was used: nothing to refund.
        assertEq(rc.lpPayoutOf(1).state, 0);
        _assertBooksBalance();

        // A replayed deposit changes nothing.
        _deposit(0, 1, lp1, b, q);
        _ticks(maturity + 1);
        assertEq(rc.totalShares(), root);
        assertEq(_only(_calls(), IGemelHook.payLp.selector).length, 0);
        _assertBooksBalance();
    }

    function test_deposit_waitsMaturity() public {
        _deposit(0, 1, lp1, 10e18, 20_000e6);
        uint256 arrived = vm.getBlockNumber();
        for (uint256 i = 1; i < maturity; ++i) {
            _tick();
            assertEq(rc.totalShares(), 0);
            assertEq(rc.depositOf(0, 1).state, Operations.DEPOSIT_PENDING);
        }
        assertEq(vm.getBlockNumber(), arrived + maturity - 1);
        _tick();
        assertGt(rc.totalShares(), 0);

        // Deposits mature in arrival order, one per tick.
        _deposit(1, 1, lp2, 1e18, 2000e6);
        _deposit(0, 2, lp2, 1e18, 2000e6);
        _ticks(maturity - 1);
        assertEq(rc.depositOf(1, 1).state, Operations.DEPOSIT_PENDING);
        assertEq(rc.depositOf(0, 2).state, Operations.DEPOSIT_PENDING);
        _tick();
        assertEq(rc.depositOf(1, 1).state, Operations.DEPOSIT_MATURED);
        assertEq(rc.depositOf(0, 2).state, Operations.DEPOSIT_PENDING);
        _tick();
        assertEq(rc.depositOf(0, 2).state, Operations.DEPOSIT_MATURED);
        _assertBooksBalance();
    }

    function test_deposit_ratioExcessRefunded() public {
        uint256 t = _seedLp(1);
        (uint256 rb, uint256 rq) = rc.reserves();
        uint128 b = 1e18;
        uint128 q = 3000e6;
        _deposit(1, 2, lp2, b, q);

        uint256 minted = _min(FullMath.mulDiv(b, t, rb), FullMath.mulDiv(q, t, rq));
        uint256 usedB = FullMath.mulDivRoundingUp(minted, rb, t);
        uint256 usedQ = FullMath.mulDivRoundingUp(minted, rq, t);
        uint128 backB = uint128(b - usedB);
        uint128 backQ = uint128(q - usedQ);
        assertGt(backQ, 900e6);

        _ticks(maturity - 1);
        vm.expectEmit(address(rc));
        emit IGemelClearing.SharesMinted(lp2, minted);
        vm.expectEmit(address(rc));
        emit IGemelClearing.LpPayoutQueued(1, lp2, 1, backB, backQ);
        _tick();
        assertEq(rc.sharesOf(lp2), minted);
        assertEq(rc.totalShares(), t + minted);
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertEq(rb2, rb + usedB);
        assertEq(rq2, rq + usedQ);
        // Only what the pool took counts as its inventory; the excess waits in the hook for its refund.
        assertEq(rc.custodyOf(1, Asset.Base), SEED_B + usedB);
        assertEq(rc.custodyOf(1, Asset.Quote), SEED_Q + usedQ);
        _assertBooksBalance();

        // The next tick pays the excess back on the deposit's chain.
        vm.expectEmit(address(rc));
        emit IGemelClearing.CallbackSent(Outbox.PAY_LP, 1, 1, 1);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertPayLp(c[0], 1, 1, lp2, backB, backQ);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_SENT);

        _lpPaid(1, 1);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_PAID);
        assertEq(rc.outboxOf(Outbox.PAY_LP, 1).kind, 0);
        assertFalse(rc.cronActive());
        _assertBooksBalance();
    }

    function test_deposit_oneSided_fullRefund() public {
        // Into an empty pool a one-sided deposit cannot set a price: it is refunded whole.
        _deposit(0, 1, lp1, 0, 500e6);
        _ticks(maturity);
        assertEq(rc.totalShares(), 0);
        (uint256 rb, uint256 rq) = rc.reserves();
        assertEq(rb + rq, 0);
        assertEq(rc.custodyOf(0, Asset.Quote), 0);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertPayLp(c[0], 0, 1, lp1, 0, 500e6);
        _lpPaid(0, 1);

        // So is a first deposit too small to mint more than the locked MINIMUM_LIQUIDITY.
        _deposit(1, 1, lp2, 1000, 1000);
        _ticks(maturity + 1);
        c = _calls();
        assertEq(c.length, 1);
        _assertPayLp(c[0], 1, 2, lp2, 1000, 1000);
        _lpPaid(1, 2);
        assertEq(rc.totalShares(), 0);

        // Into a live pool, a deposit of one asset mints no shares: refunded whole as well.
        uint256 t = _seedLp(2);
        (rb, rq) = rc.reserves();
        _deposit(1, 3, lp2, 1e18, 0);
        _ticks(maturity);
        assertEq(rc.sharesOf(lp2), 0);
        assertEq(rc.totalShares(), t);
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertEq(rb2, rb);
        assertEq(rq2, rq);
        assertEq(rc.custodyOf(1, Asset.Base), SEED_B);
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        _assertPayLp(c[0], 1, 3, lp2, 1e18, 0);
        _lpPaid(1, 3);
        _assertBooksBalance();
    }

    // ---------------------------------------------------------------- withdrawals

    function test_withdraw_burnsSharesAndPays() public {
        uint256 t = _seedLp(1);
        uint256 held = rc.sharesOf(lp1);
        uint128 shares = uint128(held / 2);
        (uint256 rb, uint256 rq) = rc.reserves();
        uint128 outB = uint128(FullMath.mulDiv(rb, shares, t));
        uint128 outQ = uint128(FullMath.mulDiv(rq, shares, t));

        vm.expectEmit(address(rc));
        emit IGemelClearing.SharesBurned(lp1, shares);
        vm.expectEmit(address(rc));
        emit IGemelClearing.LpPayoutQueued(1, lp1, 0, outB, outQ);
        // Exactly at the minimums: accepted.
        _withdraw(0, 1, lp1, shares, outB, outQ);

        assertEq(rc.sharesOf(lp1), held - shares);
        assertEq(rc.totalShares(), t - shares);
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertEq(rb2, rb - outB);
        assertEq(rq2, rq - outQ);
        assertEq(rc.custodyOf(0, Asset.Base), SEED_B - outB);
        assertEq(rc.custodyOf(0, Asset.Quote), SEED_Q - outQ);
        assertEq(rc.withdrawalOf(0, 1), 1);
        _assertBooksBalance();

        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertPayLp(c[0], 0, 1, lp1, outB, outQ);
        _lpPaid(0, 1);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_PAID);
        assertEq(rc.outboxLive(), 0);

        // A replayed request is ignored.
        _withdraw(0, 1, lp1, shares, 0, 0);
        assertEq(rc.sharesOf(lp1), held - shares);
        _assertBooksBalance();
    }

    function test_withdraw_insufficientShares_noPayout() public {
        uint256 t = _seedLp(1);
        uint256 held = rc.sharesOf(lp1);
        (uint256 rb, uint256 rq) = rc.reserves();

        vm.expectEmit(address(rc));
        emit IGemelClearing.WithdrawRejected(0, 1, 1);
        _withdraw(0, 1, lp1, uint128(held + 1), 0, 0);
        vm.expectEmit(address(rc));
        emit IGemelClearing.WithdrawRejected(0, 2, 1);
        _withdraw(0, 2, lp2, 1, 0, 0);

        assertEq(rc.sharesOf(lp1), held);
        assertEq(rc.totalShares(), t);
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertEq(rb2, rb);
        assertEq(rq2, rq);
        assertEq(rc.custodyOf(0, Asset.Base), SEED_B);
        assertEq(rc.withdrawalOf(0, 1), type(uint64).max);
        assertEq(rc.lpPayoutOf(1).state, 0);
        assertFalse(rc.cronActive());
        _ticks(3);
        assertEq(_calls().length, 0);

        // A replay of a rejected request is not looked at again.
        vm.recordLogs();
        _withdraw(0, 1, lp1, uint128(held + 1), 0, 0);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    function test_withdraw_belowMin_restoresShares() public {
        uint256 t = _seedLp(1);
        uint256 held = rc.sharesOf(lp1);
        uint128 shares = uint128(held / 2);
        (uint256 rb, uint256 rq) = rc.reserves();
        uint128 outB = uint128(FullMath.mulDiv(rb, shares, t));
        uint128 outQ = uint128(FullMath.mulDiv(rq, shares, t));

        vm.recordLogs();
        _withdraw(0, 1, lp1, shares, outB + 1, 0);
        _withdraw(1, 1, lp1, shares, 0, outQ + 1);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 2);
        for (uint256 i; i < 2; ++i) {
            assertEq(logs[i].topics[0], IGemelClearing.WithdrawRejected.selector);
            // Ids repeat across chains; the event says which chain refused.
            assertEq(uint256(logs[i].topics[1]), i);
            assertEq(uint256(logs[i].topics[2]), 1);
            assertEq(abi.decode(logs[i].data, (uint8)), 2);
        }

        assertEq(rc.sharesOf(lp1), held);
        assertEq(rc.totalShares(), t);
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertEq(rb2, rb);
        assertEq(rq2, rq);
        assertEq(rc.lpPayoutOf(1).state, 0);
        _ticks(3);
        assertEq(_calls().length, 0);
        _assertBooksBalance();
    }

    /// @dev An LP who deposited on Base asks to be paid on Unichain, which holds none of the pool: the payout is
    ///      made on Base, to the same address, and nothing is moved or charged for it.
    function test_withdraw_otherChain_paidWhereTheInventoryIs() public {
        _deposit(0, 1, lp1, 10e18, 20_000e6);
        _ticks(maturity);
        _calls();
        uint256 t = rc.totalShares();
        uint128 shares = uint128(rc.sharesOf(lp1) / 2);
        (uint256 rb, uint256 rq) = rc.reserves();
        uint128 outB = uint128(FullMath.mulDiv(rb, shares, t));
        uint128 outQ = uint128(FullMath.mulDiv(rq, shares, t));

        vm.recordLogs();
        _withdraw(1, 1, lp1, shares, 0, 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 2);
        assertEq(logs[1].topics[0], IGemelClearing.LpPayoutQueued.selector);
        assertEq(rc.lpPayoutOf(1).chain, 0);
        assertEq(rc.lpPayoutOf(1).lp, lp1);
        assertEq(rc.lpPayoutOf(1).baseAmount, outB);
        assertEq(rc.lpPayoutOf(1).quoteAmount, outQ);
        assertEq(rc.lpPayoutOf(2).lp, address(0));
        assertEq(rc.withdrawalOf(1, 1), 1);
        assertEq(rc.custodyOf(0, Asset.Base), 10e18 - outB);
        assertEq(rc.custodyOf(0, Asset.Quote), 20_000e6 - outQ);
        assertEq(rc.deficitOf(1, Asset.Base) + rc.deficitOf(1, Asset.Quote), 0);
        _assertBooksBalance();

        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertPayLp(c[0], 0, 1, lp1, outB, outQ);
        _lpPaid(0, 1);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_PAID);
        assertFalse(rc.cronActive());
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertEq(rb2, rb - outB);
        assertEq(rq2, rq - outQ);
        _assertBooksBalance();
    }

    /// @dev The only LP leaves through Unichain, which holds half the pool: Unichain pays all it holds, Base the
    ///      rest, to the same address. The LP gets exactly its part; nothing moves and no bridge fee is paid.
    function test_withdraw_lastLp_paidInFullFromBothChains() public {
        uint256 t = _seedLp(1);
        uint128 shares = uint128(rc.sharesOf(lp1));
        (uint256 rb, uint256 rq) = rc.reserves();
        uint256 outB = FullMath.mulDiv(rb, shares, t);
        uint256 outQ = FullMath.mulDiv(rq, shares, t);

        vm.expectEmit(address(rc));
        emit IGemelClearing.LpPayoutQueued(1, lp1, 1, SEED_B, SEED_Q);
        vm.expectEmit(address(rc));
        emit IGemelClearing.LpPayoutQueued(2, lp1, 0, uint128(outB - SEED_B), uint128(outQ - SEED_Q));
        _withdraw(1, 1, lp1, shares, 0, 0);
        assertEq(rc.withdrawalOf(1, 1), 1);
        for (uint8 chain; chain < 2; ++chain) {
            assertEq(rc.deficitOf(chain, Asset.Base) + rc.deficitOf(chain, Asset.Quote), 0);
        }
        _assertBooksBalance();

        vm.recordLogs();
        _serve(4, [false, false]);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != IGemelClearing.InventoryMove.selector, "an exit moved inventory");
        }
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_PAID);
        assertEq(rc.lpPayoutOf(2).state, Operations.LP_PAID);
        assertEq(uint256(rc.lpPayoutOf(1).baseAmount) + rc.lpPayoutOf(2).baseAmount, outB);
        assertEq(uint256(rc.lpPayoutOf(1).quoteAmount) + rc.lpPayoutOf(2).quoteAmount, outQ);
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertEq(rb2, rb - outB);
        assertEq(rq2, rq - outQ);
        assertFalse(rc.cronActive());
        _assertBooksBalance();
    }

    /// @dev A leg the asked chain holds none of is paid from the other chain, rather than moved or given up, even
    ///      one smaller than any CCTP move would cost.
    function test_withdraw_smallLegFromTheOtherChain() public {
        uint256 t = _seedLp(1);
        (uint256 rb, uint256 rq) = rc.reserves();
        // All the pool's USDC sits on Base.
        rc.seedPool(uint128(rb), uint128(rq), SEED_B, 2 * SEED_Q, SEED_B, 0);
        // Just over the smallest exit in gETH (R47); its USDC leg, 2 USDC, is all on Base.
        uint128 shares = uint128(FullMath.mulDivRoundingUp(1e15, t, rb));
        uint256 outQ = FullMath.mulDiv(rq, shares, t);
        uint256 outB = FullMath.mulDiv(rb, shares, t);
        assertGe(outB, 1e15);
        _withdraw(1, 1, lp1, shares, 0, 0);
        _assertBooksBalance();

        // One a tick; a class of USDC-only payouts on Base comes before one of gETH-only payouts on Unichain.
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertPayLp(c[0], 0, 2, lp1, 0, outQ);
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        _assertPayLp(c[0], 1, 1, lp1, outB, 0);
        _lpPaid(0, 2);
        _lpPaid(1, 1);

        // A whole balance may be smaller than the smallest exit: lp2 holds a sliver whose USDC leg (under 0.07
        // USDC, less than any CCTP move would cost) is all on Base. It leaves on Unichain and that leg is still paid,
        // from Base, rather than moved or given up.
        (rb, rq) = rc.reserves();
        t = rc.totalShares();
        uint256 sliver = FullMath.mulDiv(50_000, t, rq);
        rc.moveShares(lp1, lp2, sliver);
        outQ = FullMath.mulDiv(rq, sliver, t);
        outB = FullMath.mulDiv(rb, sliver, t);
        assertLt(outQ, 70_000);
        assertLt(outB, 1e15);
        _withdraw(1, 2, lp2, uint128(sliver), 0, 0);
        assertEq(rc.sharesOf(lp2), 0);
        _ticks(2);
        c = _only(_calls(), IGemelHook.payLp.selector);
        assertEq(c.length, 2);
        for (uint256 i; i < 2; ++i) {
            (,,, uint128 paidB, uint128 paidQ) =
                abi.decode(_args(c[i].payload), (address, uint64, address, uint128, uint128));
            if (c[i].chain == 0) {
                assertEq(paidB, 0);
                assertEq(paidQ, outQ);
            } else {
                assertEq(paidB, outB);
                assertEq(paidQ, 0);
            }
        }
        _assertBooksBalance();
    }

    // ---------------------------------------------------------------- inventory

    function test_inventory_belowWatermark_teleportsGeth() public {
        // Base holds 10% of the pool's gETH, under the 25% watermark.
        rc.seedPool(RB, RQ, 10e18, HALF_Q, 90e18, HALF_Q);
        uint128 amount = HALF_B - 10e18;

        vm.expectEmit(address(rc));
        emit IGemelClearing.CallbackSent(Outbox.TELEPORT_OUT, 1, 1, 1);
        vm.expectEmit(address(rc));
        emit IGemelClearing.InventoryMove(uint8(Asset.Base), 1, 0, amount, 1);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertTeleport(c[0], IGemelHook.teleportOut.selector, 1, 1, amount);
        assertEq(c[0].gasLimit, CALLBACK_GAS);
        // The gETH leaves Unichain's books as the move is planned, so nothing else can spend it meanwhile.
        assertEq(rc.custodyOf(1, Asset.Base), HALF_B);
        assertEq(rc.inFlightOf(Asset.Base), amount);
        assertTrue(rc.cronActive());
        _assertBooksBalance();

        // A burn reported by the wrong chain, or for another id, is ignored.
        _teleportedOut(0, 1, amount);
        _teleportedOut(1, 2, amount);
        assertEq(rc.moveOf(Asset.Base).phase, Operations.MOVE_SENT);

        _teleportedOut(1, 1, amount);
        assertEq(rc.custodyOf(1, Asset.Base), HALF_B);
        assertEq(rc.inFlightOf(Asset.Base), amount);
        assertEq(rc.outboxOf(Outbox.TELEPORT_OUT, 1).kind, 0);
        _assertBooksBalance();
        // A replay changes nothing.
        _teleportedOut(1, 1, amount);
        assertEq(rc.custodyOf(1, Asset.Base), HALF_B);

        // The burn matures before it is minted on Base.
        _ticks(maturity - 1);
        assertEq(_calls().length, 0);
        assertTrue(rc.cronActive());
        vm.expectEmit(address(rc));
        emit IGemelClearing.CallbackSent(Outbox.TELEPORT_IN, 1, 0, 1);
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        _assertTeleport(c[0], IGemelHook.teleportIn.selector, 0, 1, amount);
        assertEq(c[0].gasLimit, CALLBACK_GAS);
        assertEq(rc.inFlightOf(Asset.Base), amount);

        _teleportedIn(1, 1, amount); // wrong chain
        assertEq(rc.custodyOf(0, Asset.Base), 10e18);
        _teleportedIn(0, 1, amount);
        assertEq(rc.custodyOf(0, Asset.Base), HALF_B);
        assertEq(rc.inFlightOf(Asset.Base), 0);
        assertEq(rc.moveOf(Asset.Base).phase, 0);
        assertEq(rc.outboxLive(), 0);
        assertFalse(rc.cronActive());
        _assertBooksBalance();

        // Balanced now: nothing more moves.
        _ticks(3);
        assertEq(_calls().length, 0);
    }

    /// @dev R42: one-sided trades that leave a chain above the watermark move nothing, however much they swing its
    ///      demand average toward the clamp: the average only sizes a move, never starts one.
    function test_inventory_oneSidedTradesAboveWatermark_noMove() public {
        _seedLp(1);
        vm.recordLogs();
        for (uint64 id = 1; id <= 3; ++id) {
            _place(0, id, true, 1000e6, 0, 0);
            _tick();
            _calls();
            _ack(0, id);
            _ticks(2);
            _calls();
        }
        assertGt(rc.custodyOf(0, Asset.Base) * 4, rc.custodyOf(0, Asset.Base) + rc.custodyOf(1, Asset.Base));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != IGemelClearing.InventoryMove.selector, "a trade above the watermark moved");
        }
        assertEq(rc.moveOf(Asset.Base).phase, 0);
    }

    /// @dev R42: chains seeded one after the other, as deploy scripts do. Base's deposit matures alone and
    ///      Unichain holds nothing, yet nothing moves; nor while Unichain's deposit waits to mature; nor after, the
    ///      two seeds being equal.
    function test_inventory_sequentialSeeding_noMoveUntilBothMature() public {
        vm.recordLogs();
        _deposit(0, 1, lp1, SEED_B, SEED_Q);
        _ticks(maturity + 10);
        _calls();
        assertGt(rc.sharesOf(lp1), 0);
        assertEq(rc.custodyOf(1, Asset.Base), 0);
        _deposit(1, 1, lp2, SEED_B, SEED_Q);
        _ticks(maturity + 10);
        _calls();
        assertGt(rc.sharesOf(lp2), 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != IGemelClearing.InventoryMove.selector, "seeding moved inventory");
        }
        assertEq(rc.custodyOf(0, Asset.Base), SEED_B);
        assertEq(rc.custodyOf(1, Asset.Base), SEED_B);
        assertFalse(rc.cronActive());
        _assertBooksBalance();
    }

    function test_inventory_usdc_bridgeThenAbsorbCredits() public {
        // Unichain holds 10% of the pool's USDC.
        rc.seedPool(RB, RQ, HALF_B, 180_000e6, HALF_B, 20_000e6);
        uint128 amount = HALF_Q - 20_000e6;
        uint128 maxFee = amount * 2 / 10_000 + 70_000;

        vm.expectEmit(address(rc));
        emit IGemelClearing.InventoryMove(uint8(Asset.Quote), 0, 1, amount, 1);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertBridge(c[0], 0, 1, amount);
        Outbox.Entry memory e = rc.outboxOf(Outbox.BRIDGE_OUT, 1);
        assertEq(e.data, amount);
        assertEq(e.ref, maxFee);
        // The USDC leaves Base's books as the move is planned, and its whole fee leaves the reserve.
        assertEq(rc.custodyOf(0, Asset.Quote), HALF_Q);
        (, uint256 rq0) = rc.reserves();
        assertEq(rq0, RQ - maxFee);
        _assertBooksBalance();

        _bridgedOut(0, 1, amount);
        assertEq(rc.custodyOf(0, Asset.Quote), HALF_Q);
        assertEq(rc.inFlightOf(Asset.Quote), amount - maxFee);
        _assertBooksBalance();

        // CCTP mints on Unichain, net of its fee. The mint carries no id: it goes to the bridge in flight there.
        uint128 fee = 8e6;
        _minted(1, amount - fee, fee);
        assertTrue(rc.cronActive());
        vm.expectEmit(address(rc));
        emit IGemelClearing.CallbackSent(Outbox.ABSORB, 1, 1, 1);
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        _assertAbsorb(c[0], 1, 1);
        assertEq(c[0].gasLimit, CALLBACK_GAS);

        // What the hook absorbed is what counts; the fee comes out of the pool's USDC.
        _absorbed(1, 1, amount - fee);
        assertEq(rc.custodyOf(1, Asset.Quote), 20_000e6 + amount - fee);
        assertEq(rc.inFlightOf(Asset.Quote), 0);
        (, uint256 rq) = rc.reserves();
        assertEq(rq, RQ - fee);
        assertEq(rc.moveOf(Asset.Quote).phase, 0);
        assertFalse(rc.cronActive());
        _assertBooksBalance();
    }

    function test_inventory_absorbBeforeBurnSeen_balances() public {
        rc.seedPool(RB, RQ, HALF_B, 180_000e6, HALF_B, 20_000e6);
        uint128 amount = HALF_Q - 20_000e6;
        _tick();
        _calls();
        // The mint and its absorb land before the burn on Base is reported.
        uint128 fee = 8e6;
        _minted(1, amount - fee, fee);
        _tick();
        _assertAbsorb(_calls()[0], 1, 1);
        _absorbed(1, 1, amount - fee);
        assertEq(rc.custodyOf(1, Asset.Quote), 20_000e6 + amount - fee);
        _assertBooksBalance();
        // The burn completes the move.
        _bridgedOut(0, 1, amount);
        assertEq(rc.custodyOf(0, Asset.Quote), HALF_Q);
        (, uint256 rq) = rc.reserves();
        assertEq(rq, RQ - fee);
        assertEq(rc.moveOf(Asset.Quote).phase, 0);
        assertEq(rc.inFlightOf(Asset.Quote), 0);
        _assertBooksBalance();
    }

    function test_inventory_oneMoveInFlightPerAsset() public {
        // gETH is short on Base and USDC on Unichain.
        rc.seedPool(RB, RQ, 10e18, 180_000e6, 90e18, 20_000e6);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertTeleport(c[0], IGemelHook.teleportOut.selector, 1, 1, 40e18);
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        _assertBridge(c[0], 0, 2, 80_000e6);

        // Both still below the watermark, but each asset already has its move in flight.
        _ticks(3);
        assertEq(_calls().length, 0);
        assertEq(rc.moveOf(Asset.Base).id, 1);
        assertEq(rc.moveOf(Asset.Quote).id, 2);

        // A shortfall recorded meanwhile does not start a second move either.
        _place(0, 1, true, 100_000e6, 0, 0);
        _tick();
        _calls();
        assertGt(rc.shortfallOf(0, Asset.Base), 0);
        _ticks(2);
        assertEq(_only(_calls(), IGemelHook.teleportOut.selector).length, 0);
        _assertBooksBalance();
    }

    function test_inventory_targetFollowsDemand_clamped() public {
        // Base's traders take nine times what Unichain's do; a watermark move's target is clamped at 62.5%.
        rc.seedPool(RB, RQ, 20e18, HALF_Q, 80e18, HALF_Q);
        rc.setDemand(0, Asset.Base, 9e18);
        rc.setDemand(1, Asset.Base, 1e18);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertTeleport(c[0], IGemelHook.teleportOut.selector, 1, 1, 62.5e18 - 20e18);

        // Below the clamp the other way, the receiving chain still gets 37.5%.
        _teleportFailed(1, 1);
        rc.seedPool(RB, RQ, 10e18, HALF_Q, 90e18, HALF_Q);
        rc.setDemand(0, Asset.Base, 1);
        rc.setDemand(1, Asset.Base, 1e18);
        _ticks(rc.MOVE_RETRY_BLOCKS());
        c = _calls();
        assertEq(c.length, 1);
        _assertTeleport(c[0], IGemelHook.teleportOut.selector, 1, 2, 37.5e18 - 10e18);

        // A chain found short is served toward the wider [25%, 75%] clamp.
        _teleportFailed(1, 2);
        rc.seedPool(RB, RQ, 20e18, HALF_Q, 80e18, HALF_Q);
        rc.setDemand(0, Asset.Base, 9e18);
        rc.setDemand(1, Asset.Base, 1e18);
        rc.setShortfall(0, Asset.Base, 1e18);
        _ticks(rc.MOVE_RETRY_BLOCKS());
        c = _calls();
        assertEq(c.length, 1);
        _assertTeleport(c[0], IGemelHook.teleportOut.selector, 1, 3, 75e18 - 20e18);
        _assertBooksBalance();
    }

    function test_teleportFailed_replansNewId() public {
        rc.seedPool(RB, RQ, 10e18, HALF_Q, 90e18, HALF_Q);
        _tick();
        _calls();
        _teleportFailed(1, 1);
        assertEq(rc.moveOf(Asset.Base).phase, 0);
        assertEq(rc.outboxOf(Outbox.TELEPORT_OUT, 1).kind, 0);
        assertEq(rc.custodyOf(1, Asset.Base), 90e18);
        assertEq(rc.inFlightOf(Asset.Base), 0);
        _assertBooksBalance();

        // Re-planned after a pause, under a new id.
        uint256 retryAt = vm.getBlockNumber() + rc.MOVE_RETRY_BLOCKS();
        _ticksUntil(retryAt - 1);
        assertEq(_calls().length, 0);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertTeleport(c[0], IGemelHook.teleportOut.selector, 1, 2, 40e18);

        // The old id's echoes change nothing.
        _teleportFailed(1, 1);
        _teleportedOut(1, 1, 40e18);
        assertEq(rc.moveOf(Asset.Base).id, 2);
        assertEq(rc.moveOf(Asset.Base).phase, Operations.MOVE_SENT);
        assertEq(rc.custodyOf(1, Asset.Base), 50e18);
        _assertBooksBalance();
    }

    function test_bridgeFailed_replansNewId() public {
        rc.seedPool(RB, RQ, HALF_B, 180_000e6, HALF_B, 20_000e6);
        _tick();
        _calls();
        _bridgeFailed(0, 1);
        assertEq(rc.moveOf(Asset.Quote).phase, 0);
        assertEq(rc.outboxOf(Outbox.BRIDGE_OUT, 1).kind, 0);
        assertEq(rc.custodyOf(0, Asset.Quote), 180_000e6);
        _assertBooksBalance();

        uint256 retryAt = vm.getBlockNumber() + rc.MOVE_RETRY_BLOCKS();
        _ticksUntil(retryAt - 1);
        assertEq(_calls().length, 0);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertBridge(c[0], 0, 2, 80_000e6);
        _bridgeFailed(0, 1);
        assertEq(rc.moveOf(Asset.Quote).id, 2);
    }

    function test_mint_triggersAbsorb_creditsAbsorbedAmount() public {
        rc.seedPool(RB, RQ, HALF_B, HALF_Q, HALF_B, HALF_Q);
        // A dust mint with no move in flight is left for a later absorb.
        _minted(1, 0.5e6, 0);
        assertFalse(rc.cronActive());
        _tick();
        assertEq(_calls().length, 0);

        // A real one is brought into custody under a fresh id.
        _minted(1, 5e6, 1000);
        assertTrue(rc.cronActive());
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertAbsorb(c[0], 1, 1);
        // The hook absorbs its whole balance, dust included; its figure is what is credited, to the pool.
        _absorbed(1, 1, 5.5e6);
        assertEq(rc.custodyOf(1, Asset.Quote), HALF_Q + 5.5e6);
        (, uint256 rq) = rc.reserves();
        assertEq(rq, RQ + 5.5e6);
        assertFalse(rc.cronActive());
        _assertBooksBalance();
        // A replay is not credited twice.
        _absorbed(1, 1, 5.5e6);
        assertEq(rc.custodyOf(1, Asset.Quote), HALF_Q + 5.5e6);

        // Mints that arrive while an absorb is out are taken by the next one.
        _minted(0, 2e6, 0);
        _tick();
        _assertAbsorb(_calls()[0], 0, 2);
        _minted(0, 3e6, 0);
        _tick();
        assertEq(_calls().length, 0);
        _absorbed(0, 2, 2e6);
        _tick();
        _assertAbsorb(_calls()[0], 0, 3);
        _absorbed(0, 3, 3e6);
        assertEq(rc.custodyOf(0, Asset.Quote), HALF_Q + 5e6);
        _assertBooksBalance();
    }

    // ---------------------------------------------------------------- LP payout failures

    function test_failedPayLp_resendsSameId_neverReplans() public {
        _seedLp(1);
        _withdraw(0, 1, lp1, uint128(rc.sharesOf(lp1) / 4), 0, 0);
        _tick();
        Call[] memory c = _calls();
        bytes memory sent = c[0].payload;
        uint256 sentAt = vm.getBlockNumber();

        // The hook could not pay: the op stays open there, so it is never planned again under a new id.
        _lpPayFailed(0, 1);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_SENT);
        assertEq(rc.outboxOf(Outbox.PAY_LP, 1).kind, Outbox.PAY_LP);
        _ticksUntil(sentAt + rc.ACK_TIMEOUT_BLOCKS() - 1);
        assertEq(_calls().length, 0);

        // The same op goes out again after the timeout.
        vm.expectEmit(address(rc));
        emit IGemelClearing.CallbackSent(Outbox.PAY_LP, 1, 0, 2);
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        assertEq(c[0].payload, sent);
        _lpPayFailed(0, 1);
        _ticks(rc.ACK_TIMEOUT_BLOCKS() * rc.MAX_RESENDS());
        c = _only(_calls(), IGemelHook.payLp.selector);
        for (uint256 i; i < c.length; ++i) {
            assertEq(c[i].payload, sent);
        }
        assertEq(rc.lpPayoutOf(2).lp, address(0));
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_STUCK);
        _assertBooksBalance();
    }

    // ---------------------------------------------------------------- scheduler

    function test_scheduler_oneHeavyJobPerTick() public {
        _seedLp(1);
        uint256 timeout = rc.ACK_TIMEOUT_BLOCKS();

        // A settlement goes out and is answered; a one-sided deposit then queues a refund.
        _place(0, 1, true, 100e6, 0, 0);
        _tick();
        assertEq(_only(_calls(), IGemelHook.settle.selector).length, 1);
        _ack(0, 1);
        _deposit(0, 2, lp2, 0, 50e6);
        _ticks(maturity);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_QUEUED);

        // A batch is due and an LP payout is waiting: the tick clears, and only clears.
        _place(1, 1, true, 100e6, 0, 0);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        assertEq(c[0].selector, IGemelHook.settle.selector);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_QUEUED);
        uint256 settledAt = vm.getBlockNumber();

        // The next tick has no batch: the payout goes.
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        assertEq(c[0].selector, IGemelHook.payLp.selector);
        _lpPaid(0, 1);

        // A batch and a resend both due: the batch first, the resend on the next tick.
        _ticksUntil(settledAt + timeout - 1);
        _place(0, 2, true, 100e6, 0, 0);
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        assertEq(rc.outboxOf(Outbox.SETTLE, 2).attempts, 1);
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        assertEq(rc.outboxOf(Outbox.SETTLE, 2).attempts, 2);
        _ack(1, 2);
        _ack(0, 3);

        // Orders every block keep a batch due on every tick. After MAX_ORDER_STREAK clearings in a row, a tick
        // with other work waiting runs that instead, and the batch clears one block later.
        _deposit(1, 2, lp2, 0, 50e6);
        _ticks(maturity);
        _calls();
        uint256 streak = rc.MAX_ORDER_STREAK();
        for (uint64 i; i < streak; ++i) {
            _place(0, 10 + i, true, 100e6, 0, 0);
            _tick();
            c = _calls();
            assertEq(c.length, 1);
            assertEq(c[0].selector, IGemelHook.settle.selector);
        }
        _place(0, 20, true, 100e6, 0, 0);
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        assertEq(c[0].selector, IGemelHook.payLp.selector);
        assertEq(rc.orderOf(0, 20).state, Book.OPEN);
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        assertEq(c[0].selector, IGemelHook.settle.selector);
        assertEq(rc.orderOf(0, 20).state, Book.SETTLING);
        _assertBooksBalance();
    }

    function test_scheduler_waitingOrdersDontStarveTheMove() public {
        // Base is short of gETH: a market buy waits there, which keeps a batch due on every tick.
        rc.seedPool(RB, RQ, 0.1e18, HALF_Q, RB - 0.1e18, HALF_Q);
        _place(0, 1, true, 2000e6, 0, 0);
        uint256 streak = rc.MAX_ORDER_STREAK();
        for (uint256 i; i < streak; ++i) {
            _tick();
            assertEq(rc.orderOf(0, 1).state, Book.OPEN);
        }
        assertEq(_calls().length, 0);
        // The next tick moves gETH to Base instead of clearing again.
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        assertEq(c[0].selector, IGemelHook.teleportOut.selector);
        (, uint64 id, uint128 amount) = abi.decode(_args(c[0].payload), (address, uint64, uint128));
        assertGe(amount, rc.shortfallOf(0, Asset.Base));

        // The order keeps waiting while the gETH is burned, matures and is minted on Base, all within its 30 s.
        _teleportedOut(1, id, amount);
        bool minted;
        for (uint256 i; i < 3 * rc.MATURITY_BLOCKS() && !minted; ++i) {
            _tick();
            minted = _only(_calls(), IGemelHook.teleportIn.selector).length == 1;
        }
        assertTrue(minted);
        assertEq(rc.orderOf(0, 1).state, Book.OPEN);
        _teleportedIn(0, id, amount);
        // The shortfall it answered is cleared: the policy does not send more for the same need.
        assertEq(rc.shortfallOf(0, Asset.Base), 0);
        _tick();
        assertEq(rc.orderOf(0, 1).state, Book.SETTLING);
        assertLt(vm.getBlockTimestamp(), T0 + 30);
        _assertBooksBalance();
    }

    function test_resend_rebuildsEveryKindsPayload() public {
        _seedLp(1);
        // An LP payout, a teleport and a CCTP burn go out together.
        _withdraw(0, 1, lp1, uint128(rc.sharesOf(lp1) / 4), 0, 0);
        rc.seedPool(RB, RQ, 10e18, 180_000e6, 90e18, 20_000e6);
        _ticks(3);
        Call[] memory first = _calls();
        assertEq(first.length, 3);
        // Never acknowledged: each goes out again after the timeout, exactly as it was.
        _ticks(rc.ACK_TIMEOUT_BLOCKS());
        Call[] memory again = _calls();
        assertEq(again.length, 3);
        for (uint256 i; i < 3; ++i) {
            bool found;
            for (uint256 j; j < 3; ++j) {
                if (keccak256(again[j].payload) == keccak256(first[i].payload)) {
                    found = true;
                    assertEq(again[j].chain, first[i].chain);
                    assertEq(again[j].gasLimit, first[i].gasLimit);
                }
            }
            assertTrue(found);
        }
        _lpPaid(0, 1);

        // The landing callbacks too: the teleport's mint and the absorb.
        Operations.Move memory mb = rc.moveOf(Asset.Base);
        Operations.Move memory mq = rc.moveOf(Asset.Quote);
        _teleportedOut(mb.from, mb.id, mb.amount);
        _bridgedOut(mq.from, mq.id, mq.amount);
        _minted(mq.to, mq.amount, 0);
        _ticks(rc.MATURITY_BLOCKS());
        first = _calls();
        assertEq(first.length, 2);
        _ticks(rc.ACK_TIMEOUT_BLOCKS());
        again = _calls();
        assertEq(again.length, 2);
        assertTrue(
            keccak256(abi.encode(again[0].payload, again[1].payload))
                    == keccak256(abi.encode(first[0].payload, first[1].payload))
                || keccak256(abi.encode(again[1].payload, again[0].payload))
                    == keccak256(abi.encode(first[0].payload, first[1].payload))
        );
    }

    function test_drain_skipsClosedHeadQuickly() public {
        rc.seedPool(RB, RQ, HALF_B, HALF_Q, HALF_B, HALF_Q);
        _staleEntries(40);
        _place(0, 1, true, 100e6, 0, 0);
        _place(1, 1, true, 100e6, 0, 0);
        vm.prank(owner);
        rc.setPaused(true);
        (uint64 head0,) = rc.queueBounds();

        // The first tick only passes the closed entries...
        _tick();
        assertEq(sys.queuedLength(), 0);
        (uint64 head1,) = rc.queueBounds();
        assertEq(head1 - head0, 40);
        // ...and the next one refunds.
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 2);
        assertEq(rc.orderOf(0, 1).state, Book.SETTLING);
        assertEq(rc.orderOf(1, 1).state, Book.SETTLING);
    }

    // ---------------------------------------------------------------- books

    function test_booksBalance_throughLpAndMoves() public {
        _seedLp(1);
        _assertBooksBalance();

        // A second LP deposits on Unichain with more USDC than the price needs.
        _deposit(1, 2, lp2, 2e18, 5000e6);
        _ticks(maturity);
        _assertBooksBalance();
        _tick();
        _payAll();
        _assertBooksBalance();

        // Trading on both chains.
        _place(0, 1, true, 2000e6, 0, 0);
        _place(1, 1, false, 1e18, 0, 0);
        _tick();
        _calls();
        _ack(0, 1);
        _ack(1, 2);
        _assertBooksBalance();

        // The first LP takes most of its shares out on Base: Base pays all it holds, Unichain the rest.
        _withdraw(0, 1, lp1, uint128(rc.sharesOf(lp1) * 9 / 10), 0, 0);
        _assertBooksBalance();
        assertEq(rc.custodyOf(0, Asset.Base) + rc.custodyOf(0, Asset.Quote), 0);
        _tick();
        _payAll();
        _tick();
        _payAll();
        _assertBooksBalance();

        // Base, emptied, gets both assets back from Unichain. Each leaves Unichain's books as it is planned.
        uint256 uniB = rc.custodyOf(1, Asset.Base);
        _tick();
        Call[] memory c = _calls();
        assertEq(c[0].selector, IGemelHook.teleportOut.selector);
        (, uint64 tid, uint128 tAmount) = abi.decode(_args(c[0].payload), (address, uint64, uint128));
        assertEq(rc.custodyOf(1, Asset.Base), uniB - tAmount);
        _assertBooksBalance();
        uint256 uniQ = rc.custodyOf(1, Asset.Quote);
        (, uint256 rq0) = rc.reserves();
        _tick();
        c = _calls();
        assertEq(c[0].selector, IGemelHook.bridgeUsdcOut.selector);
        (, uint64 bid, uint128 bAmount, uint128 maxFee) =
            abi.decode(_args(c[0].payload), (address, uint64, uint128, uint128));
        assertEq(rc.custodyOf(1, Asset.Quote), uniQ - bAmount);
        _assertBooksBalance();

        _teleportedOut(1, tid, tAmount);
        _assertBooksBalance();
        // The USDC mint and its absorb land before the burn is reported: the move is booked as landed then.
        uint128 cctpFee = bAmount / 10_000;
        _minted(0, bAmount - cctpFee, cctpFee);
        _tick();
        _assertAbsorb(_calls()[0], 0, bid);
        _absorbed(0, bid, bAmount - cctpFee);
        assertEq(rc.moveOf(Asset.Quote).flags & Operations.ABSORBED, Operations.ABSORBED);
        assertEq(rc.inFlightOf(Asset.Quote), 0);
        (, uint256 rq1) = rc.reserves();
        assertEq(rq1, rq0 - maxFee + maxFee - cctpFee);
        _assertBooksBalance();
        _ticks(maturity);
        _calls();
        _teleportedIn(0, tid, tAmount);
        _assertBooksBalance();
        // The burn report closes the move; nothing more is booked.
        _bridgedOut(1, bid, bAmount);
        assertEq(rc.moveOf(Asset.Quote).phase, 0);
        (, uint256 rq2) = rc.reserves();
        assertEq(rq2, rq1);
        _assertBooksBalance();
        assertEq(rc.deficitOf(0, Asset.Base) + rc.deficitOf(0, Asset.Quote), 0);
    }

    // ---------------------------------------------------------------- gas

    function test_gas_resendStep_under750k() public {
        rc.seedPool(RB, RQ, HALF_B, HALF_Q, HALF_B, HALF_Q);
        // 48 orders on Base, refunded while paused in four settlements of 12.
        for (uint64 id = 1; id <= 48; ++id) {
            _place(0, id, true, 100e6, 0, 0);
        }
        vm.prank(owner);
        rc.setPaused(true);
        _tick();
        _tick();
        assertEq(_calls().length, 4);
        vm.prank(owner);
        rc.setPaused(false);
        // All four come due on the same tick.
        vm.roll(vm.getBlockNumber() + rc.ACK_TIMEOUT_BLOCKS() - 1);
        (uint256 used, uint256 callbacks) = _meteredTick();
        assertEq(callbacks, 4);
        assertEq(rc.outboxOf(Outbox.SETTLE, 4).attempts, 2);
        emit log_named_uint("resend step, 4 settlements of 12 items", used);
        assertLt(used, 750_000);
    }

    function test_gas_opsJobs_under750k() public {
        // A first deposit on Base and a later one on Unichain with excess USDC.
        _deposit(0, 1, lp1, 10e18, 20_000e6);
        vm.roll(vm.getBlockNumber() + maturity - 1);
        (uint256 used,) = _meteredTick();
        assertGt(rc.totalShares(), 0);
        emit log_named_uint("first deposit matures", used);
        assertLt(used, 750_000);

        _deposit(1, 2, lp2, 1e18, 5000e6);
        vm.roll(vm.getBlockNumber() + maturity - 1);
        (used,) = _meteredTick();
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_QUEUED);
        emit log_named_uint("deposit matures, excess queued", used);
        assertLt(used, 750_000);

        uint256 callbacks;
        (used, callbacks) = _meteredTick();
        assertEq(callbacks, 1);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_SENT);
        emit log_named_uint("LP payout sent", used);
        assertLt(used, 750_000);

        // Unichain holds little: gETH then USDC move there.
        (used, callbacks) = _meteredTick();
        assertEq(callbacks, 1);
        assertEq(rc.moveOf(Asset.Base).phase, Operations.MOVE_SENT);
        emit log_named_uint("teleportOut planned", used);
        assertLt(used, 750_000);

        (used, callbacks) = _meteredTick();
        assertEq(callbacks, 1);
        assertEq(rc.moveOf(Asset.Quote).phase, Operations.MOVE_SENT);
        emit log_named_uint("bridgeUsdcOut planned", used);
        assertLt(used, 750_000);

        Operations.Move memory m = rc.moveOf(Asset.Base);
        _teleportedOut(m.from, m.id, m.amount);
        vm.roll(vm.getBlockNumber() + maturity - 1);
        (used, callbacks) = _meteredTick();
        assertEq(callbacks, 1);
        assertEq(rc.moveOf(Asset.Base).phase, Operations.MOVE_LANDING);
        emit log_named_uint("teleportIn sent", used);
        assertLt(used, 750_000);

        m = rc.moveOf(Asset.Quote);
        _minted(m.to, m.amount, 0);
        (used, callbacks) = _meteredTick();
        assertEq(callbacks, 1);
        assertEq(rc.outboxOf(Outbox.ABSORB, m.id).kind, Outbox.ABSORB);
        emit log_named_uint("absorbUsdc sent", used);
        assertLt(used, 750_000);
    }

    function test_gas_ingestNewEvents_under750k() public {
        _seedLp(1);
        uint256 used;
        used = _meteredReact(_depositLog(0, 2, lp2, 1e18, 2000e6));
        emit log_named_uint("LiquidityDeposited", used);
        assertLt(used, 750_000);
        used = _meteredReact(_withdrawLog(1, 1, lp1, uint128(rc.sharesOf(lp1) / 2), 0, 0));
        emit log_named_uint("WithdrawRequested, accepted", used);
        assertLt(used, 750_000);
        used = _meteredReact(_withdrawLog(1, 2, lp2, 1, 0, 0));
        emit log_named_uint("WithdrawRequested, rejected", used);
        assertLt(used, 750_000);

        // A payout and both moves under way, to acknowledge.
        _ticks(maturity);
        _ticks(3);
        Call[] memory c = _calls();
        assertGt(c.length, 0);
        used = _meteredReact(_hookLog(1, LP_PAY_FAILED, 1, 0, ""));
        emit log_named_uint("LpPayFailed", used);
        assertLt(used, 750_000);
        used = _meteredReact(_hookLog(1, LP_PAID, 1, uint160(lp1), abi.encode(uint128(0), uint128(0))));
        emit log_named_uint("LpPaid", used);
        assertLt(used, 750_000);

        Operations.Move memory mb = rc.moveOf(Asset.Base);
        Operations.Move memory mq = rc.moveOf(Asset.Quote);
        assertEq(mb.phase, Operations.MOVE_SENT);
        assertEq(mq.phase, Operations.MOVE_SENT);
        used = _meteredReact(_hookLog(mb.from, TELEPORTED_OUT, mb.id, 0, abi.encode(mb.amount)));
        emit log_named_uint("TeleportedOut", used);
        assertLt(used, 750_000);
        used = _meteredReact(_hookLog(mq.from, USDC_BRIDGED_OUT, mq.id, 0, abi.encode(mq.amount)));
        emit log_named_uint("UsdcBridgedOut", used);
        assertLt(used, 750_000);
        used = _meteredReact(_mintLog(mq.to, mq.amount - mq.amount / 10_000, mq.amount / 10_000));
        emit log_named_uint("MintAndWithdraw", used);
        assertLt(used, 750_000);
        _ticks(maturity);
        _calls();
        used = _meteredReact(_hookLog(mb.to, TELEPORTED_IN, mb.id, 0, abi.encode(mb.amount)));
        emit log_named_uint("TeleportedIn", used);
        assertLt(used, 750_000);
        used = _meteredReact(_hookLog(mq.to, USDC_ABSORBED, mq.id, 0, abi.encode(mq.amount - mq.amount / 10_000)));
        emit log_named_uint("UsdcAbsorbed", used);
        assertLt(used, 750_000);

        // The failure acknowledgements, on fresh moves.
        rc.seedPool(RB, RQ, 10e18, 180_000e6, 90e18, 20_000e6);
        _ticks(2);
        _calls();
        mb = rc.moveOf(Asset.Base);
        mq = rc.moveOf(Asset.Quote);
        used = _meteredReact(_hookLog(mb.from, TELEPORT_FAILED, mb.id, 0, abi.encode(uint8(1))));
        emit log_named_uint("TeleportFailed", used);
        assertLt(used, 750_000);
        used = _meteredReact(_hookLog(mq.from, BRIDGE_FAILED, mq.id, 0, abi.encode(uint8(3))));
        emit log_named_uint("BridgeFailed", used);
        assertLt(used, 750_000);
    }

    /// @dev The exit paths a settlement holds back: a withdraw request queued behind it, the reclaim that undoes
    ///      its last item and closes it after looking at every item, and the tick that values the request and
    ///      splits it across both chains.
    function test_gas_queuedExit_under750k() public {
        _seedLp(1);
        uint64 n = uint64(rc.MAX_OPEN_PER_CLEAR());
        for (uint64 id = 1; id <= n; ++id) {
            _place(0, id, false, 0.05e18, 0, 0);
        }
        _tick();
        _calls();
        assertEq(rc.settlesOpen(), 1);
        assertEq(rc.outboxOf(Outbox.SETTLE, 1).count, n);

        uint256 used = _meteredReact(_withdrawLog(1, 1, lp1, uint128(rc.sharesOf(lp1)), 0, 0));
        assertEq(rc.withdrawalOf(1, 1), type(uint64).max - 1);
        emit log_named_uint("WithdrawRequested, queued", used);
        assertLt(used, 750_000);

        for (uint64 id = 1; id < n; ++id) {
            _react(_hookLog(0, ORDER_RECLAIMED, id, 0, ""));
        }
        assertEq(rc.settlesOpen(), 1);
        used = _meteredReact(_hookLog(0, ORDER_RECLAIMED, n, 0, ""));
        assertEq(rc.settlesOpen(), 0);
        emit log_named_uint("OrderReclaimed, closes the settlement it was last in", used);
        assertLt(used, 750_000);

        (used,) = _meteredTick();
        assertEq(rc.withdrawalOf(1, 1), 1);
        assertEq(rc.lpPayoutOf(2).chain, 0);
        emit log_named_uint("queued withdrawal valued, paid from both chains", used);
        assertLt(used, 750_000);
        _assertBooksBalance();
    }

    /// @dev While the pool is in debt, the tick that matures a deposit refunds it at once if its chain owes none of
    ///      what it refunds (gETH here, where Base owes USDC). One with USDC on Base waits behind what Base owes, and
    ///      Cron1 rests meanwhile; the owner's repayment lets it go.
    function test_gas_depositIntoDebt_refundedAtOnce_under750k() public {
        rc.seedPool(1e18, 0, 0.5e18, 0, 0.5e18, 0);
        rc.setDeficit(0, Asset.Quote, 1000e6);
        rc.setReserveDebt(Asset.Quote, 1000e6);
        _deposit(0, 1, lp2, 1e18, 0);
        vm.roll(vm.getBlockNumber() + maturity - 1);
        (uint256 used, uint256 callbacks) = _meteredTick();
        assertEq(callbacks, 1);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_SENT);
        assertEq(rc.deficitOf(0, Asset.Quote), 1000e6);
        emit log_named_uint("deposit into a pool in debt, refunded at once", used);
        assertLt(used, 750_000);
        _assertBooksBalance();
        _lpPaid(0, 1);

        _deposit(0, 2, lp2, 0, 500e6);
        _ticks(maturity + 2);
        assertEq(_only(_calls(), IGemelHook.payLp.selector).length, 0);
        assertEq(rc.lpPayoutOf(2).state, Operations.LP_QUEUED);
        assertFalse(rc.cronActive());

        _deposit(0, 3, owner, 0, 1000e6);
        _ticks(maturity + 3);
        Call[] memory c = _only(_calls(), IGemelHook.payLp.selector);
        assertEq(c.length, 1);
        _assertPayLp(c[0], 0, 2, lp2, 0, 500e6);
        (, uint256 dq) = rc.reserveDebt();
        assertEq(dq, 0);
        _assertBooksBalance();
    }

    /// @dev A tick that has had its turns at clearing and finds no other work likely clears as usual; the check
    ///      must fit on top of the heaviest clearing (closed queue entries, custody short on both assets).
    function test_gas_orderStreakCheck_plusWorstClearing_under750k() public {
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
        rc.setOrderStreak(uint8(rc.MAX_ORDER_STREAK()));

        (uint256 used,) = _meteredTick();
        assertGt(rc.shortfallOf(0, Asset.Base), 0);
        assertEq(rc.orderOf(1, 101).state, Book.SETTLING);
        emit log_named_uint("clearing after the order-streak check", used);
        assertLt(used, 750_000);
    }

    /// @dev Every inventory and LP callback, delivered to a real hook with what its gas limit leaves the receiver on
    ///      Lasna's callback path, (limit - 176k) * 63/64. Everything is cold, and the CCTP burn is the first one
    ///      through the test messenger, its most expensive.
    function test_inventoryCallbacks_fitReceiverGas() public {
        assertEq(rc.CALLBACK_GAS_LIMIT(), CALLBACK_GAS);
        assertEq(rc.BRIDGE_GAS_LIMIT(), BRIDGE_GAS);
        address rcAddr = makeAddr("rc");
        GemelChain memory a = _deployChain(0, rcAddr, 10);
        GemelChain memory b = _deployChain(1, rcAddr, 6);
        a.hook.setRemoteHook(address(b.hook));
        b.hook.setRemoteHook(address(a.hook));
        a.gEth.ownerMint(lp1, 10e18);
        a.usdc.mint(lp1, 20_000e6);
        vm.startPrank(lp1);
        a.gEth.approve(address(a.hook), type(uint256).max);
        a.usdc.approve(address(a.hook), type(uint256).max);
        a.hook.deposit(10e18, 20_000e6);
        vm.stopPrank();
        b.messenger.mintTo(address(b.hook), 1000e6, 0);

        bytes[5] memory payloads = [
            abi.encodeCall(IGemelHook.payLp, (address(0), 1, makeAddr("fresh"), 1e18, 1000e6)),
            abi.encodeCall(IGemelHook.teleportOut, (address(0), 1, 1e18)),
            abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), 1, 1000e6, 1000e6 * 2 / 10_000 + 70_000)),
            abi.encodeCall(IGemelHook.teleportIn, (address(0), 1, 1e18)),
            abi.encodeCall(IGemelHook.absorbUsdc, (address(0), 1))
        ];
        string[5] memory names = ["payLp", "teleportOut", "bridgeUsdcOut", "teleportIn", "absorbUsdc"];
        uint64[5] memory limits = [CALLBACK_GAS, CALLBACK_GAS, BRIDGE_GAS, CALLBACK_GAS, CALLBACK_GAS];
        GemelChain[5] memory on = [a, a, a, b, b];
        for (uint256 i; i < 5; ++i) {
            GemelChain memory ch = on[i];
            vm.cool(address(ch.hook));
            vm.cool(address(ch.manager));
            vm.cool(address(ch.gEth));
            vm.cool(address(ch.usdc));
            vm.cool(address(ch.messenger));
            uint64 receiverGas = (limits[i] - 176_000) * 63 / 64;
            vm.recordLogs();
            uint256 before = gasleft();
            assertTrue(ch.proxy.deliver(address(ch.hook), payloads[i], rcAddr, receiverGas), names[i]);
            uint256 used = before - gasleft();
            emit log_named_uint(string.concat(names[i], ", gas through the proxy"), used);
            assertLt(used, receiverGas);
            // Each did its work rather than reporting a failure.
            Vm.Log[] memory logs = vm.getRecordedLogs();
            bytes32 last;
            for (uint256 j; j < logs.length; ++j) {
                if (logs[j].emitter == address(ch.hook)) last = logs[j].topics[0];
            }
            assertTrue(
                last != IGemelHook.LpPayFailed.selector && last != IGemelHook.TeleportFailed.selector
                    && last != IGemelHook.BridgeFailed.selector,
                names[i]
            );
        }
        assertEq(a.messenger.burnCount(), 1);
    }

    // ---------------------------------------------------------------- owner

    function test_setBridgeFee() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vm.prank(alice);
        rc.setBridgeFee(3, 80_000);
        vm.expectRevert(GemelClearing.BadBridgeFee.selector);
        vm.prank(owner);
        rc.setBridgeFee(101, 80_000);

        vm.prank(owner);
        rc.setBridgeFee(3, 80_000);
        (uint16 bps, uint32 flat) = rc.bridgeFee();
        assertEq(bps, 3);
        assertEq(flat, 80_000);

        rc.seedPool(RB, RQ, HALF_B, 180_000e6, HALF_B, 20_000e6);
        _tick();
        Call[] memory c = _calls();
        (,, uint128 amount, uint128 maxFee) = abi.decode(_args(c[0].payload), (address, uint64, uint128, uint128));
        assertEq(maxFee, amount * 3 / 10_000 + 80_000);
    }

    function test_inventory_noUsdcMoveWhenFeeNotBelowAmount() public {
        // A small pool: Unichain holds 1 of 10 USDC, so the move would be 4 USDC.
        rc.seedPool(RB, 10e6, HALF_B, 9e6, HALF_B, 1e6);
        vm.prank(owner);
        rc.setBridgeFee(0, 4e6);
        // CCTP would refuse a burn whose fee is not below its amount: nothing is sent.
        _ticks(3);
        assertEq(_calls().length, 0);
        assertEq(rc.moveOf(Asset.Quote).phase, 0);

        vm.prank(owner);
        rc.setBridgeFee(0, 4e6 - 1);
        _tick();
        _assertBridge(_calls()[0], 0, 1, 4e6);
    }

    // ---------------------------------------------------------------- review regressions

    /// @dev A Stuck absorb for the move, sent once more by the owner, lands the move exactly once; the hook's
    ///      later replay of the same receipt and a fresh absorb after it each count only what they add.
    function test_stuckAbsorb_lateLandingCountedOnce() public {
        uint128 amount = _stuckUsdcAbsorb();
        uint128 fee = 8e6;

        vm.prank(owner);
        rc.retryStuck(Outbox.ABSORB, 1);
        _assertAbsorb(_calls()[0], 1, 1);
        _absorbed(1, 1, amount - fee);
        (, uint256 rq) = rc.reserves();
        assertEq(rq, RQ - fee);
        assertEq(rc.inFlightOf(Asset.Quote), 0);
        assertEq(rc.moveOf(Asset.Quote).phase, 0);
        assertEq(rc.custodyOf(1, Asset.Quote), 20_000e6 + amount - fee);
        _assertBooksBalance();

        // A later mint is absorbed under a fresh id; a replay of the old receipt changes nothing.
        _minted(1, 1e6, 0);
        _tick();
        _assertAbsorb(_calls()[0], 1, 2);
        _absorbed(1, 1, amount - fee);
        _absorbed(1, 2, 1e6);
        (, rq) = rc.reserves();
        assertEq(rq, RQ - fee + 1e6);
        assertEq(rc.custodyOf(1, Asset.Quote), 20_000e6 + amount - fee + 1e6);
        _assertBooksBalance();
    }

    /// @dev The Stuck absorb never ran. A later absorb takes the hook's whole balance, the move's USDC with it,
    ///      and lands the move; the old absorb, when it finally runs, finds nothing and adds nothing.
    function test_stuckAbsorb_sweptByLaterAbsorb_landsOnce() public {
        uint128 amount = _stuckUsdcAbsorb();
        uint128 fee = 8e6;

        _minted(1, 2e6, 0);
        _tick();
        _assertAbsorb(_calls()[0], 1, 2);
        _absorbed(1, 2, amount - fee + 2e6);
        (, uint256 rq) = rc.reserves();
        assertEq(rq, RQ - fee + 2e6);
        assertEq(rc.inFlightOf(Asset.Quote), 0);
        assertEq(rc.moveOf(Asset.Quote).phase, 0);
        _assertBooksBalance();

        vm.prank(owner);
        rc.retryStuck(Outbox.ABSORB, 1);
        _calls();
        _absorbed(1, 1, 0);
        (, uint256 rq2) = rc.reserves();
        assertEq(rq2, rq);
        assertEq(rc.custodyOf(1, Asset.Quote), 20_000e6 + amount - fee + 2e6);
        _assertBooksBalance();
    }

    /// @dev Anyone can relay a CCTP transfer into a hook. Only the move's own mint (that lane's USDC, the burned
    ///      amount in gross, a fee within its `maxFee`) is taken for the move; others are gifts or dust.
    function test_mintNotTheMovesOwn_cannotLandIt() public {
        rc.seedPool(RB, RQ, HALF_B, 180_000e6, HALF_B, 20_000e6);
        uint128 amount = HALF_Q - 20_000e6;
        uint128 fee = 8e6;
        _tick();
        _calls();

        // Dust, before and after the burn is reported, and the right gross in another token: nothing to absorb.
        _minted(1, 1, 0);
        _bridgedOut(0, 1, amount);
        _minted(1, 1, 0);
        _react(
            _log(
                UNI_ID,
                messenger1,
                MINT_AND_WITHDRAW,
                uint160(hook1),
                uint160(makeAddr("eurc")),
                abi.encode(amount - fee, fee)
            )
        );
        // The right token and net amount, but a fee beyond the move's `maxFee`: not the move's own either.
        _minted(1, amount - 20e6, 20e6);
        _tick();
        _assertAbsorb(_calls()[0], 1, 2);
        assertEq(rc.moveOf(Asset.Quote).flags & Operations.MINTED, 0);

        // That absorb ran before the move's mint and took the third party's USDC: a gift to the pool. The move
        // is still in flight, and no second move goes out.
        _absorbed(1, 2, amount - 20e6 + 2);
        (, uint256 rq) = rc.reserves();
        uint128 maxFee = amount * 2 / 10_000 + 70_000;
        assertEq(rq, RQ + amount - 20e6 + 2 - maxFee);
        assertEq(rc.inFlightOf(Asset.Quote), amount - maxFee);
        assertEq(rc.moveOf(Asset.Quote).phase, Operations.MOVE_BURNED);
        _assertBooksBalance();
        _ticks(3);
        assertEq(_calls().length, 0);

        // The move's own mint binds it; its absorb lands it.
        _minted(1, amount - fee, fee);
        _tick();
        _assertAbsorb(_calls()[0], 1, 1);
        _absorbed(1, 1, amount - fee);
        (, rq) = rc.reserves();
        assertEq(rq, RQ + amount - 20e6 + 2 - fee);
        assertEq(rc.inFlightOf(Asset.Quote), 0);
        assertEq(rc.moveOf(Asset.Quote).phase, 0);
        _assertBooksBalance();
    }

    /// @dev A chain found short of an asset still sends what it holds beyond that need, so an old shortfall
    ///      cannot hold back what the other chain owes.
    function test_shortSource_stillSendsItsSpare() public {
        // Base owes 2 gETH; Unichain holds 5 but was found short 2.
        rc.seedPool(3e18, RQ, 0, HALF_Q, 5e18, HALF_Q);
        rc.setDeficit(0, Asset.Base, 2e18);
        rc.setShortfall(1, Asset.Base, 2e18);
        _assertBooksBalance();

        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        // Base would take its target and its debt, 3.5; Unichain spares 3, which covers the debt.
        _assertTeleport(c[0], IGemelHook.teleportOut.selector, 1, 1, 3e18);
        // Unichain keeps its own shortfall, and the gETH it holds against it.
        assertEq(rc.shortfallOf(1, Asset.Base), 2e18);
        assertEq(rc.custodyOf(1, Asset.Base), 2e18);

        _serve(8 * maturity, [false, false]);
        assertEq(rc.deficitOf(0, Asset.Base), 0);
        // Unichain's own need was served afterwards.
        assertEq(rc.shortfallOf(1, Asset.Base), 0);
        assertFalse(rc.cronActive());
        _assertBooksBalance();
    }

    function test_bothShort_moveStillPlanned() public {
        rc.seedPool(RB, RQ, 10e18, HALF_Q, 90e18, HALF_Q);
        rc.setShortfall(0, Asset.Base, 1e18);
        rc.setShortfall(1, Asset.Base, 1e18);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        // Base gets up to its target; Unichain keeps what it is short, and its shortfall with it.
        _assertTeleport(c[0], IGemelHook.teleportOut.selector, 1, 1, 40e18);
        assertEq(rc.shortfallOf(0, Asset.Base), 0);
        assertEq(rc.shortfallOf(1, Asset.Base), 1e18);
        _assertBooksBalance();
    }

    /// @dev A payout waiting on a move whose callbacks went Stuck has nothing for a tick to do: Cron1 goes off.
    ///      The owner's retry brings the move, and with it the payout, back.
    function test_stuckMove_letsCronDrop_untilRetried() public {
        uint64 owedOnBase = _exitWhileGethMovesToBase();
        // Unichain's hook answers nothing: the move out of it and the payout there go Stuck.
        _serve(rc.ACK_TIMEOUT_BLOCKS() * (2 + rc.MAX_RESENDS()), [false, true]);
        assertEq(rc.outboxOf(Outbox.TELEPORT_OUT, 1).attempts & Outbox.STUCK, Outbox.STUCK);
        assertEq(rc.lpPayoutOf(owedOnBase + 1).state, Operations.LP_STUCK);
        assertEq(rc.outboxLive(), 0);
        assertEq(rc.lpPayoutOf(owedOnBase).state, Operations.LP_QUEUED);
        assertFalse(rc.cronActive());
        _ticks(5);
        assertFalse(rc.cronActive());

        vm.startPrank(owner);
        rc.retryStuck(Outbox.TELEPORT_OUT, 1);
        rc.retryStuck(Outbox.PAY_LP, owedOnBase + 1);
        vm.stopPrank();
        _serveNow([false, false]);
        _serve(4 * maturity, [false, false]);
        assertEq(rc.lpPayoutOf(owedOnBase).state, Operations.LP_PAID);
        assertFalse(rc.cronActive());
        _assertBooksBalance();
    }

    /// @dev What a withdrawal cannot be paid from either chain is in flight: it is owed on the chain the move lands
    ///      on, paid when it lands, and the write-off of that move is refused while the pool could not bear it.
    function test_withdraw_remainderInFlight_paidOnLanding() public {
        uint64 owedOnBase = _exitWhileGethMovesToBase();
        Operations.LpOp memory op = rc.lpPayoutOf(owedOnBase);
        uint256 owed = rc.deficitOf(0, Asset.Base);
        assertGt(owed, 0);
        assertLe(owed, rc.inFlightOf(Asset.Base));
        assertEq(op.chain, 0);
        assertEq(rc.lpPayoutOf(owedOnBase + 1).chain, 1);

        // The part Unichain pays goes at once; Base's waits for the gETH.
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        assertEq(c[0].chain, 1);
        _lpPaid(1, owedOnBase + 1);
        _ticks(2);
        assertEq(_only(_calls(), IGemelHook.payLp.selector).length, 0, "paid before the gETH landed");

        _teleportedOut(1, 1, 4e18);
        _ticks(maturity);
        assertEq(_only(_calls(), IGemelHook.teleportIn.selector).length, 1);
        vm.expectRevert(Operations.ReserveTooSmall.selector);
        vm.prank(owner);
        rc.abortMove(Asset.Base);

        _teleportedIn(0, 1, 4e18);
        assertEq(rc.deficitOf(0, Asset.Base), 0);
        assertTrue(rc.cronActive());
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        _assertPayLp(c[0], 0, owedOnBase, lp1, op.baseAmount, op.quoteAmount);
        _lpPaid(0, owedOnBase);
        _assertBooksBalance();
    }

    /// @dev A move burned on one chain whose landing never comes is written off by the owner; if it lands after
    ///      all, it is found inventory again.
    function test_abortMove_writesOffInFlight_lateLandingRecovered() public {
        rc.seedPool(RB, RQ, 10e18, 180_000e6, 90e18, 20_000e6);
        _tick();
        _tick();
        _calls();
        vm.expectRevert(Operations.NotInFlight.selector);
        vm.prank(owner);
        rc.abortMove(Asset.Base);

        // gETH: burned on Unichain, its teleportIn to Base never answered.
        _teleportedOut(1, 1, 40e18);
        _ticks(maturity);
        assertEq(_only(_calls(), IGemelHook.teleportIn.selector).length, 1);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vm.prank(alice);
        rc.abortMove(Asset.Base);
        vm.expectEmit(address(rc));
        emit IGemelClearing.MoveAborted(uint8(Asset.Base), 1, 40e18);
        vm.prank(owner);
        rc.abortMove(Asset.Base);
        (uint256 rb, uint256 rq) = rc.reserves();
        assertEq(rb, RB - 40e18);
        assertEq(rc.inFlightOf(Asset.Base), 0);
        assertEq(rc.moveOf(Asset.Base).phase, 0);
        assertEq(rc.outboxOf(Outbox.TELEPORT_IN, 1).attempts & Outbox.STUCK, Outbox.STUCK);
        _assertBooksBalance();

        // USDC: burned on Base, CCTP's mint never seen.
        _bridgedOut(0, 2, 80_000e6);
        vm.prank(owner);
        rc.abortMove(Asset.Quote);
        (, rq) = rc.reserves();
        assertEq(rq, RQ - 80_000e6);
        assertEq(rc.inFlightOf(Asset.Quote), 0);
        assertEq(rc.outboxLive(), 0);
        _assertBooksBalance();
        // The written-off teleportIn is not sent again.
        _ticks(rc.ACK_TIMEOUT_BLOCKS() + 1);
        assertEq(_only(_calls(), IGemelHook.teleportIn.selector).length, 0);

        // Both land after all: credited back as found inventory.
        _teleportedIn(0, 1, 40e18);
        uint256 fee = 8e6;
        _minted(1, 80_000e6 - fee, fee);
        _ticks(1);
        Call[] memory c = _only(_calls(), IGemelHook.absorbUsdc.selector);
        assertEq(c.length, 1);
        (, uint64 aid) = abi.decode(_args(c[0].payload), (address, uint64));
        _absorbed(1, aid, 80_000e6 - fee);
        (rb, rq) = rc.reserves();
        assertEq(rb, RB);
        // A new USDC move planned after the pause has set its own fee aside.
        Operations.Move memory again = rc.moveOf(Asset.Quote);
        uint256 setAside = again.phase == 0 ? 0 : uint256(again.amount) * 2 / 10_000 + 70_000;
        assertEq(rq, RQ - fee - setAside);
        _assertBooksBalance();
    }

    /// @dev Payouts go out one a tick, in order within their class, however many earlier ones still wait for their
    ///      answers; Cron1 stops once all are paid.
    function test_paidPayouts_letTheNextOneThrough() public {
        _seedLp(1);
        uint128 slice = uint128(rc.sharesOf(lp1) / 20);
        for (uint64 id = 1; id <= 5; ++id) {
            _withdraw(0, id, lp1, slice, 0, 0);
        }
        _ticks(5);
        Call[] memory c = _only(_calls(), IGemelHook.payLp.selector);
        assertEq(c.length, 5);
        for (uint64 id = 1; id <= 5; ++id) {
            _assertPayLp(c[id - 1], 0, id, lp1, rc.lpPayoutOf(id).baseAmount, rc.lpPayoutOf(id).quoteAmount);
            assertTrue(rc.cronActive());
            _lpPaid(0, id);
        }
        assertEq(rc.outboxLive(), 0);
        assertFalse(rc.cronActive());
        _assertBooksBalance();
    }

    /// @dev A gETH burn still maturing will be minted by the next ticks: it cannot be written off. Once its
    ///      `teleportIn` is out, it can. A USDC move cannot be written off before its burn is reported.
    function test_abortMove_refusedUntilNothingElseLandsIt() public {
        rc.seedPool(RB, RQ, 10e18, 180_000e6, 90e18, 20_000e6);
        _tick();
        _tick();
        _calls();
        _teleportedOut(1, 1, 40e18);
        vm.startPrank(owner);
        vm.expectRevert(Operations.NotInFlight.selector);
        rc.abortMove(Asset.Base);
        vm.expectRevert(Operations.NotInFlight.selector);
        rc.abortMove(Asset.Quote);
        vm.stopPrank();

        _ticks(maturity);
        Call[] memory c = _only(_calls(), IGemelHook.teleportIn.selector);
        assertEq(c.length, 1);
        _assertTeleport(c[0], IGemelHook.teleportIn.selector, 0, 1, 40e18);
        vm.prank(owner);
        rc.abortMove(Asset.Base);
        (uint256 rb,) = rc.reserves();
        assertEq(rb, RB - 40e18);
        _assertBooksBalance();
    }

    /// @dev A USDC move keeps the fee it was planned with. The owner cannot change it mid-move, and even
    ///      parameters changed under it do not make its own mint look like someone else's.
    function test_bridgeFee_fixedPerMove() public {
        rc.seedPool(RB, RQ, HALF_B, 180_000e6, HALF_B, 20_000e6);
        uint128 amount = HALF_Q - 20_000e6;
        _tick();
        _assertBridge(_calls()[0], 0, 1, amount);
        vm.expectRevert(GemelClearing.MoveInProgress.selector);
        vm.prank(owner);
        rc.setBridgeFee(0, 1e6);
        _bridgedOut(0, 1, amount);
        vm.expectRevert(GemelClearing.MoveInProgress.selector);
        vm.prank(owner);
        rc.setBridgeFee(0, 1e6);

        // CCTP charged 8 USDC, within the 16.07 offered at the burn; the live parameters now allow only 1.
        rc.forceBridgeFee(0, 1e6);
        uint128 fee = 8e6;
        _minted(1, amount - fee, fee);
        assertEq(rc.moveOf(Asset.Quote).flags & Operations.MINTED, Operations.MINTED);
        _tick();
        _assertAbsorb(_calls()[0], 1, 1);
        _absorbed(1, 1, amount - fee);
        (, uint256 rq) = rc.reserves();
        assertEq(rq, RQ - fee);
        assertEq(rc.inFlightOf(Asset.Quote), 0);
        assertEq(rc.moveOf(Asset.Quote).phase, 0);
        _assertBooksBalance();

        // With no USDC move under way the fee can change again.
        vm.prank(owner);
        rc.setBridgeFee(3, 80_000);
    }

    /// @dev The same with the move's USDC swept by an absorb asked for another mint: it is still measured against
    ///      the fee the move was planned with.
    function test_bridgeFee_fixedPerMove_sweptByAnotherAbsorb() public {
        rc.seedPool(RB, RQ, HALF_B, 180_000e6, HALF_B, 20_000e6);
        uint128 amount = HALF_Q - 20_000e6;
        uint128 fee = 8e6;
        _tick();
        _calls();
        _bridgedOut(0, 1, amount);
        rc.forceBridgeFee(0, 1e6);
        // A third party's mint asks for an absorb; the move's own mint arrives while it is out, and it runs after.
        _minted(1, 2e6, 0);
        _tick();
        _assertAbsorb(_calls()[0], 1, 2);
        _minted(1, amount - fee, fee);
        _absorbed(1, 2, amount - fee + 2e6);
        (, uint256 rq) = rc.reserves();
        assertEq(rq, RQ - fee + 2e6);
        assertEq(rc.inFlightOf(Asset.Quote), 0);
        assertEq(rc.moveOf(Asset.Quote).phase, 0);
        _assertBooksBalance();
    }

    /// @dev A short chain sends only what it holds beyond what it was found short.
    function test_shortSource_sendsOnlyBeyondItsNeed() public {
        // Base is short 1 gETH; Unichain holds 30 but was found short 25.
        rc.seedPool(40e18, RQ, 10e18, HALF_Q, 30e18, HALF_Q);
        rc.setShortfall(0, Asset.Base, 1e18);
        rc.setShortfall(1, Asset.Base, 25e18);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        // Base's target is half of 40; Unichain can spare only 5.
        _assertTeleport(c[0], IGemelHook.teleportOut.selector, 1, 1, 5e18);
        assertEq(rc.shortfallOf(1, Asset.Base), 25e18);
    }

    /// @dev A chain found short is served before one merely below the watermark, and a short chain keeps what it
    ///      holds against its own need when it sends.
    function test_forcedMovesFirst_shortChainKeepsItsNeed() public {
        // Base is below the watermark; Unichain was found short 1 gETH.
        rc.seedPool(RB, RQ, 10e18, HALF_Q, 90e18, HALF_Q);
        rc.setShortfall(1, Asset.Base, 1e18);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertTeleport(c[0], IGemelHook.teleportOut.selector, 0, 1, 1e18);
        assertEq(rc.shortfallOf(1, Asset.Base), 0);

        _teleportedOut(0, 1, 1e18);
        _ticks(maturity);
        _calls();
        _teleportedIn(1, 1, 1e18);
        // Then Base, below the watermark, gets its share from Unichain.
        _tick();
        c = _calls();
        assertEq(c.length, 1);
        _assertTeleport(c[0], IGemelHook.teleportOut.selector, 1, 2, 41e18);
        _assertBooksBalance();
    }

    /// @dev R38: a payout that cannot be paid yet holds back none behind it. Base owes gETH and nothing can bring
    ///      it (Unichain holds its gETH against its own shortfall), so a gETH refund on Base waits; six USDC refunds
    ///      on Unichain queued after it are all sent, one a tick. One `payLp` is lost: it is sent again after its
    ///      timeout. Once those are paid, only the waiting payout is left, and Cron1 rests.
    function test_payoutsBehindAWaitingOne_allPaid_lostOneResent() public {
        _seedLp(1);
        (, uint256 rq) = rc.reserves();
        rc.seedPool(9e18, uint128(rq), 0, SEED_Q, 2 * SEED_B, SEED_Q);
        rc.setDeficit(0, Asset.Base, 1e18);
        rc.setShortfall(1, Asset.Base, 100e18);
        _assertBooksBalance();

        // A lopsided deposit on Base: its spare gETH is refunded there, where gETH is owed.
        _deposit(0, 2, lp2, 5e18, 1000e6);
        for (uint64 i; i < 6; ++i) {
            _deposit(1, 10 + i, lp2, 0.01e18, 1000e6);
        }
        // The deposits mature one a tick, then the payouts go out one a tick: all six; the waiting one stays queued.
        _ticks(maturity + 7 + 6);
        Call[] memory c = _only(_calls(), IGemelHook.payLp.selector);
        assertEq(rc.lpPayoutOf(1).chain, 0);
        assertGt(rc.lpPayoutOf(1).baseAmount, 0);
        assertGt(rc.deficitOf(0, Asset.Base), 0);
        assertEq(c.length, 6);
        for (uint64 id = 2; id <= 7; ++id) {
            assertEq(rc.lpPayoutOf(id).chain, 1);
            assertEq(rc.lpPayoutOf(id).state, Operations.LP_SENT);
            if (id != 7) _lpPaid(1, id);
        }
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_QUEUED);

        // The last one's payLp was lost: it goes out again, unchanged, after its timeout.
        bytes memory sent = c[5].payload;
        _ticks(rc.ACK_TIMEOUT_BLOCKS());
        c = _only(_calls(), IGemelHook.payLp.selector);
        assertEq(c.length, 1);
        assertEq(c[0].payload, sent);
        _lpPaid(1, 7);
        assertEq(rc.lpPayoutOf(7).state, Operations.LP_PAID);

        // Nothing left that a tick could pay or move: Cron1 rests with the waiting payout still queued.
        assertEq(rc.outboxLive(), 0);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_QUEUED);
        assertFalse(rc.cronActive());
        _assertBooksBalance();
    }

    /// @dev R31 review probe P5: a payout given up as Stuck at the front of the line does not hide a payable one
    ///      behind it; Cron1 stays on for it.
    function test_payoutsCanMove_seesPastAStuckPayout() public {
        _seedLp(1);
        uint128 slice = uint128(rc.sharesOf(lp1) / 100);
        _withdraw(0, 1, lp1, slice, 0, 0);
        _tick();
        _calls();
        // Op 1 is never answered and goes Stuck.
        _ticks(rc.ACK_TIMEOUT_BLOCKS() * (2 + rc.MAX_RESENDS()));
        _calls();
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_STUCK);
        assertFalse(rc.cronActive());
        // A new withdrawal, covered on Base.
        _withdraw(0, 2, lp1, slice, 0, 0);
        assertEq(rc.lpPayoutOf(2).state, Operations.LP_QUEUED);
        assertTrue(rc.cronActive(), "Cron1 off with a payable payout queued");
        _tick();
        _assertPayLp(_calls()[0], 0, 2, lp1, rc.lpPayoutOf(2).baseAmount, rc.lpPayoutOf(2).quoteAmount);
    }

    /// @dev R32: a move leaves its sending chain's books when it is planned, so a clearing before the burn cannot
    ///      spend the same inventory; a refused burn puts it back.
    function test_plannedMove_debitsItsSourceAtOnce() public {
        rc.seedPool(RB, RQ, 10e18, 180_000e6, 90e18, 20_000e6);
        _tick();
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 2);
        uint256 maxFee = uint256(80_000e6) * 2 / 10_000 + 70_000;
        assertEq(rc.custodyOf(1, Asset.Base), 50e18);
        assertEq(rc.inFlightOf(Asset.Base), 40e18);
        assertEq(rc.custodyOf(0, Asset.Quote), 100_000e6);
        assertEq(rc.inFlightOf(Asset.Quote), 80_000e6 - maxFee);
        (uint256 rb, uint256 rq) = rc.reserves();
        assertEq(rb, RB);
        assertEq(rq, RQ - maxFee);
        _assertBooksBalance();

        // Both hooks refuse: each amount is back where it was, and the fee set aside is back in the reserve.
        _teleportFailed(1, 1);
        _bridgeFailed(0, 2);
        assertEq(rc.custodyOf(1, Asset.Base), 90e18);
        assertEq(rc.custodyOf(0, Asset.Quote), 180_000e6);
        assertEq(rc.inFlightOf(Asset.Base) + rc.inFlightOf(Asset.Quote), 0);
        (rb, rq) = rc.reserves();
        assertEq(rb, RB);
        assertEq(rq, RQ);
        _assertBooksBalance();
    }

    /// @dev A USDC move the pool pays for starts only if the pool's USDC covers its `maxFee`.
    function test_poolPaidUsdcMove_needsReserveForItsFee() public {
        // Unichain owes 9.95 USDC (an undone fill, no payout waiting); the pool holds 0.05 USDC net.
        rc.seedPool(RB, 0.05e6, HALF_B, 10e6, HALF_B, 0);
        rc.setDeficit(1, Asset.Quote, 9.95e6);
        _assertBooksBalance();
        _ticks(3);
        assertEq(_calls().length, 0);

        // With 0.1 USDC net, the 0.072 USDC fee is covered: the move goes.
        rc.seedPool(RB, 0.1e6, HALF_B, 10e6, HALF_B, 0);
        rc.setDeficit(1, Asset.Quote, 9.9e6);
        _tick();
        // Base sends what Unichain owes and half the pool's own USDC; CCTP's fee comes out of that.
        _assertBridge(_calls()[0], 0, 1, 9.95e6);
        _assertBooksBalance();
    }

    /// @dev A USDC move sets its whole `maxFee` aside when it is planned, so nothing that drains the reserve while
    ///      it is under way (here the only LP leaving) can leave its fee unpaid; at the landing, what CCTP did not
    ///      take comes back.
    function test_poolPaidMove_setsItsFeeAside() public {
        _seedLp(1);
        (uint256 rb, uint256 rq) = rc.reserves();
        rc.seedPool(uint128(rb), uint128(rq), SEED_B, 18_000e6, SEED_B, 2000e6);
        _tick();
        Call[] memory c = _calls();
        (, uint64 bid, uint128 amount, uint128 maxFee) =
            abi.decode(_args(c[0].payload), (address, uint64, uint128, uint128));
        (, uint256 rq1) = rc.reserves();
        assertEq(rq1, rq - maxFee);
        _bridgedOut(0, bid, amount);
        _assertBooksBalance();

        // The only LP leaves while the move is in flight: the reserve keeps only the locked minimum's share. The
        // part of its USDC neither chain holds is owed where the move lands.
        uint256 t = rc.totalShares();
        uint128 shares = uint128(rc.sharesOf(lp1));
        _withdraw(0, 1, lp1, shares, 0, 0);
        assertEq(uint256(rc.lpPayoutOf(1).quoteAmount) + rc.lpPayoutOf(2).quoteAmount, FullMath.mulDiv(rq1, shares, t));
        assertEq(rc.lpPayoutOf(2).chain, 1);
        assertGt(rc.deficitOf(1, Asset.Quote), 0);
        (, uint256 left) = rc.reserves();
        assertLt(left, amount / 10_000);
        _assertBooksBalance();

        uint256 fee = amount / 10_000;
        _minted(1, amount - fee, fee);
        _tick();
        _assertAbsorb(_only(_calls(), IGemelHook.absorbUsdc.selector)[0], 1, bid);
        _absorbed(1, bid, amount - fee);
        (, uint256 rq2) = rc.reserves();
        assertEq(rq2, left + maxFee - fee);
        assertEq(rc.deficitOf(1, Asset.Quote), 0);
        _assertBooksBalance();
    }

    /// @dev R31 review probe P3, now consistent: a written-off USDC move is borne by the pool, and its late
    ///      landing is the pool's again.
    function test_abortUsdcMove_borneByThePool_lateLandingBack() public {
        rc.seedPool(RB, RQ, HALF_B, 180_000e6, HALF_B, 20_000e6);
        uint128 amount = HALF_Q - 20_000e6;
        uint256 maxFee = uint256(amount) * 2 / 10_000 + 70_000;
        _tick();
        _calls();
        _bridgedOut(0, 1, amount);
        vm.prank(owner);
        rc.abortMove(Asset.Quote);
        (, uint256 rq) = rc.reserves();
        assertEq(rq, RQ - amount);
        _assertBooksBalance();

        uint256 fee = 8e6;
        _minted(1, amount - fee, fee);
        _tick();
        Call[] memory c = _only(_calls(), IGemelHook.absorbUsdc.selector);
        (, uint64 aid) = abi.decode(_args(c[0].payload), (address, uint64));
        _absorbed(1, aid, amount - fee);
        (, rq) = rc.reserves();
        assertEq(rq, RQ - fee);
        assertLt(fee, maxFee);
        _assertBooksBalance();
    }

    /// @dev A withdraw request that arrives while a settlement is unconfirmed waits: the shares are not burned and
    ///      nothing is valued. The trader then reclaims the order (its settlement given up as Stuck): the fill is
    ///      undone at the reserves as they were before any exit, the settlement closes, and the withdrawal is valued
    ///      at the reserves after the reversal.
    function test_withdrawWaitsForOpenSettlement_reclaimReversesFirst() public {
        _seedLp(1);
        (uint256 rb0, uint256 rq0) = rc.reserves();
        _place(0, 1, false, 1e18, 0, 0);
        _tick();
        _calls();
        assertEq(rc.orderOf(0, 1).state, Book.SETTLING);
        assertEq(rc.settlesOpen(), 1);

        uint128 shares = uint128(rc.sharesOf(lp1));
        uint256 t = rc.totalShares();
        vm.recordLogs();
        _withdraw(1, 1, lp1, shares, 0, 0);
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(rc.withdrawalOf(1, 1), type(uint64).max - 1);
        assertEq(rc.sharesOf(lp1), shares);
        assertEq(rc.lpPayoutOf(1).lp, address(0));
        // A replay is not queued twice.
        _withdraw(1, 1, lp1, shares, 0, 0);

        // The settlement goes unanswered and is given up; nothing is valued meanwhile.
        _ticks(rc.ACK_TIMEOUT_BLOCKS() * (2 + rc.MAX_RESENDS()));
        _calls();
        assertEq(rc.outboxOf(Outbox.SETTLE, 1).attempts & Outbox.STUCK, Outbox.STUCK);
        assertEq(rc.lpPayoutOf(1).lp, address(0));
        assertEq(rc.sharesOf(lp1), shares);
        // Behind a Stuck settlement the request is not tick work.
        assertFalse(rc.cronActive());

        // The trader reclaims: the fill is undone at the pre-exit reserves, the settlement closes.
        _react(_hookLog(0, ORDER_RECLAIMED, 1, 0, ""));
        assertEq(rc.orderOf(0, 1).state, Book.REVERSED);
        (uint256 rb1, uint256 rq1) = rc.reserves();
        assertEq(rb1, rb0);
        assertEq(rq1, rq0);
        assertEq(rc.settlesOpen(), 0);
        assertEq(rc.outboxOf(Outbox.SETTLE, 1).kind, 0);
        assertTrue(rc.cronActive());

        // The next tick values the withdrawal at the reserves after the reversal.
        _tick();
        assertEq(rc.sharesOf(lp1), 0);
        uint256 outB = FullMath.mulDiv(rb1, shares, t);
        uint256 outQ = FullMath.mulDiv(rq1, shares, t);
        assertEq(rc.withdrawalOf(1, 1), 1);
        assertEq(uint256(rc.lpPayoutOf(1).baseAmount) + rc.lpPayoutOf(2).baseAmount, outB);
        assertEq(uint256(rc.lpPayoutOf(1).quoteAmount) + rc.lpPayoutOf(2).quoteAmount, outQ);
        _serve(4, [false, false]);
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_PAID);
        assertEq(rc.lpPayoutOf(2).state, Operations.LP_PAID);
        assertFalse(rc.cronActive());
        _assertBooksBalance();
    }

    /// @dev The same with the fill skipped by its hook while the request waits (the order was reclaimed there
    ///      before the settlement arrived): the skip undoes the fill, the acknowledgement closes the settlement, and
    ///      the withdrawal is valued after both.
    function test_withdrawWaitsForOpenSettlement_skipReversesFirst() public {
        _seedLp(1);
        (uint256 rb0, uint256 rq0) = rc.reserves();
        _place(0, 1, false, 1e18, 0, 0);
        _tick();
        _calls();
        uint128 shares = uint128(rc.sharesOf(lp1));
        uint256 t = rc.totalShares();
        _withdraw(0, 1, lp1, shares, 0, 0);
        assertEq(rc.withdrawalOf(0, 1), type(uint64).max - 1);
        // While the settlement is live the request keeps Cron1 on, but no tick values it.
        _ticks(3);
        assertEq(rc.sharesOf(lp1), shares);

        _react(_hookLog(0, FILL_SKIPPED, 1, 1, abi.encode(uint8(0))));
        (uint256 rb1, uint256 rq1) = rc.reserves();
        assertEq(rb1, rb0);
        assertEq(rq1, rq0);
        _tick();
        assertEq(rc.sharesOf(lp1), shares);
        _ack(0, 1);
        assertEq(rc.settlesOpen(), 0);
        _tick();
        assertEq(rc.sharesOf(lp1), 0);
        assertEq(uint256(rc.lpPayoutOf(1).baseAmount) + rc.lpPayoutOf(2).baseAmount, FullMath.mulDiv(rb1, shares, t));
        assertEq(uint256(rc.lpPayoutOf(1).quoteAmount) + rc.lpPayoutOf(2).quoteAmount, FullMath.mulDiv(rq1, shares, t));
        _assertBooksBalance();
    }

    /// @dev Someone's CCTP transfer of exactly the move's gross lands first and is booked as the move; then the
    ///      move's own burn is refused. The USDC stays as a gift and the sending chain gets back what was booked off.
    function test_earlyLandingThenBridgeFailed_keepsTheGift() public {
        rc.seedPool(RB, RQ, HALF_B, 180_000e6, HALF_B, 20_000e6);
        uint128 amount = HALF_Q - 20_000e6;
        uint128 f1 = 5e6;
        _tick();
        _calls();
        _minted(1, amount - f1, f1);
        _tick();
        _assertAbsorb(_calls()[0], 1, 1);
        _absorbed(1, 1, amount - f1);
        assertEq(rc.moveOf(Asset.Quote).flags & Operations.ABSORBED, Operations.ABSORBED);
        _assertBooksBalance();
        _bridgeFailed(0, 1);
        (, uint256 rq) = rc.reserves();
        assertEq(rq, RQ + amount - f1);
        assertEq(rc.custodyOf(0, Asset.Quote), 180_000e6);
        assertEq(rc.custodyOf(1, Asset.Quote), 20_000e6 + amount - f1);
        assertEq(rc.moveOf(Asset.Quote).phase, 0);
        _assertBooksBalance();
    }

    function test_ownerSettings_usdcAndShortfall() public {
        GemelClearingHarness fresh = new GemelClearingHarness(owner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vm.prank(alice);
        fresh.setUsdc(0, usdcToken);
        vm.startPrank(owner);
        vm.expectRevert(GemelClearing.BadChainIndex.selector);
        fresh.setUsdc(2, usdcToken);
        vm.expectRevert(GemelClearing.ZeroAddress.selector);
        fresh.setUsdc(0, address(0));
        vm.expectEmit(address(fresh));
        emit GemelClearing.UsdcSet(0, usdcToken);
        fresh.setUsdc(0, usdcToken);
        assertEq(fresh.usdcOf(0), usdcToken);
        vm.expectRevert(Operations.UsdcAlreadySet.selector);
        fresh.setUsdc(0, usdcToken);
        vm.stopPrank();

        rc.setShortfall(0, Asset.Quote, 5e6);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vm.prank(alice);
        rc.clearShortfall(0, Asset.Quote);
        vm.startPrank(owner);
        vm.expectRevert(GemelClearing.BadChainIndex.selector);
        rc.clearShortfall(2, Asset.Quote);
        vm.expectEmit(address(rc));
        emit GemelClearing.ShortfallCleared(0, Asset.Quote);
        rc.clearShortfall(0, Asset.Quote);
        vm.stopPrank();
        assertEq(rc.shortfallOf(0, Asset.Quote), 0);
    }

    /// @dev No USDC moves until both lanes' USDC is known: a CCTP mint could never be recognised.
    function test_noUsdcMoveBeforeUsdcSet() public {
        GemelClearingHarness fresh = new GemelClearingHarness(owner);
        vm.startPrank(owner);
        fresh.configureChain(0, BASE_ID, hook0, messenger0);
        fresh.configureChain(1, UNI_ID, hook1, messenger1);
        vm.stopPrank();
        rc = fresh;
        rc.seedPool(RB, RQ, HALF_B, 180_000e6, HALF_B, 20_000e6);
        _ticks(3);
        assertEq(_calls().length, 0);
        vm.startPrank(owner);
        rc.setUsdc(0, usdcToken);
        rc.setUsdc(1, usdcToken);
        vm.stopPrank();
        _tick();
        _assertBridge(_calls()[0], 0, 1, 80_000e6);
    }

    /// @dev The clearing contract against two real hooks: a deposit on Base, the inventory spread to Unichain, a
    ///      withdrawal on Unichain larger than Unichain holds, paid from both. At every rest point each hook's free
    ///      custody (custody less what pending orders are owed) is exactly what the clearing contract counts for
    ///      that chain.
    function test_mirrorMatchesHooks_throughLpAndMoves() public {
        GemelClearingHarness live = new GemelClearingHarness(owner);
        GemelChain memory a = _deployChain(0, address(live), 10);
        GemelChain memory b = _deployChain(1, address(live), 6);
        a.hook.setRemoteHook(address(b.hook));
        b.hook.setRemoteHook(address(a.hook));
        vm.startPrank(owner);
        live.configureChain(0, BASE_ID, address(a.hook), address(a.messenger));
        live.configureChain(1, UNI_ID, address(b.hook), address(b.messenger));
        live.setUsdc(0, address(a.usdc));
        live.setUsdc(1, address(b.usdc));
        vm.stopPrank();
        rc = live;
        GemelChain[2] memory ch = [a, b];
        vm.recordLogs();

        // lp1 seeds Base and lp2 Unichain, at the same price; Unichain holds a tenth of the pool.
        _depositOn(a, lp1, 9e18, 18_000e6);
        _depositOn(b, lp2, 1e18, 2000e6);
        _pump(ch, 6 * maturity);
        assertGt(rc.sharesOf(lp1), 0);
        assertGt(rc.sharesOf(lp2), 0);
        // Both seeded, the policy spread the inventory to Unichain: half the gETH (less lp2's rounding refund),
        // half the USDC less CCTP's fee.
        assertApproxEqAbs(rc.custodyOf(1, Asset.Base), 5e18, 1e5);
        assertGt(rc.custodyOf(1, Asset.Quote), 9_990e6);
        _assertMirror(ch);

        uint256 t = rc.totalShares();
        uint128 shares = uint128(rc.sharesOf(lp1) * 9 / 10);
        (uint256 rb, uint256 rq) = rc.reserves();
        uint256 outB = FullMath.mulDiv(rb, shares, t);
        uint256 outQ = FullMath.mulDiv(rq, shares, t);
        uint256 owedQ = outQ - rc.custodyOf(1, Asset.Quote);
        vm.prank(lp1);
        b.hook.requestWithdraw(shares, 0, 0);
        _pump(ch, 6 * maturity);
        // Unichain paid all it held, Base the rest, to the same LP; no fee came out of it.
        assertGt(owedQ, 0);
        assertEq(a.gEth.balanceOf(lp1) + b.gEth.balanceOf(lp1), outB);
        assertEq(a.usdc.balanceOf(lp1) + b.usdc.balanceOf(lp1), outQ);
        uint64 first = rc.withdrawalOf(1, 1);
        assertEq(rc.lpPayoutOf(first).state, Operations.LP_PAID);
        assertEq(rc.lpPayoutOf(first + 1).state, Operations.LP_PAID);
        assertEq(rc.outboxLive(), 0);
        _assertMirror(ch);
    }

    /// @dev R39: a clearing's part for one chain always fits one `settle` callback.
    function test_settleCarriesAWholeBatch() public view {
        assertEq(rc.MAX_ITEMS_PER_CALLBACK(), rc.MAX_OPEN_PER_CLEAR() + Book.MAX_RESTING);
        assertLe(rc.SETTLE_GAS_BASE() + rc.SETTLE_GAS_PER_ITEM() * rc.MAX_ITEMS_PER_CALLBACK(), rc.SETTLE_GAS_CAP());
    }

    // ---------------------------------------------------------------- R43: never fill for nothing

    /// @dev The pool's USDC reserve is all but empty (0.001 USDC). A small market sell would get nothing for its
    ///      gETH: it is not filled but cleared out of the batch, which clears again without it, so a buy in the same
    ///      batch still fills. The sell waits, and is refunded once it has waited `MARKET_MAX_WAIT`.
    function test_neverFillForNothing_sellIntoEmptyReserveWaitsThenRefunds() public {
        rc.seedPool(RB, 1000, HALF_B, 1000, HALF_B, 0);
        _place(0, 1, false, 1e12, 0, 0);
        _place(0, 2, true, 1, 0, 0);
        _tick();
        Call[] memory c = _only(_calls(), IGemelHook.settle.selector);
        assertEq(c.length, 1);
        (,,,, Fill[] memory fills) = abi.decode(_args(c[0].payload), (address, uint64, uint64, uint256, Fill[]));
        assertEq(fills.length, 1);
        assertEq(fills[0].orderId, 2);
        assertFalse(fills[0].refund);
        assertGt(fills[0].amountOut, 0);
        assertEq(rc.orderOf(0, 1).state, Book.OPEN);
        _ack(0, 1);
        _assertBooksBalance();

        // Alone, the sell still gets nothing: nothing trades, and it waits.
        _tick();
        assertEq(_only(_calls(), IGemelHook.settle.selector).length, 0);
        assertEq(rc.orderOf(0, 1).state, Book.OPEN);

        // Past its wait it is refunded.
        vm.warp(vm.getBlockTimestamp() + rc.MARKET_MAX_WAIT() + 1);
        _tick();
        c = _only(_calls(), IGemelHook.settle.selector);
        assertEq(c.length, 1);
        (,,,, fills) = abi.decode(_args(c[0].payload), (address, uint64, uint64, uint256, Fill[]));
        assertEq(fills.length, 1);
        assertEq(fills[0].orderId, 1);
        assertTrue(fills[0].refund);
        _assertBooksBalance();
    }

    /// @dev A normal batch is unaffected: the same sell into a full reserve fills at the pool's price.
    function test_neverFillForNothing_normalBatchUnaffected() public {
        rc.seedPool(RB, RQ, HALF_B, HALF_Q, HALF_B, HALF_Q);
        _place(0, 1, false, 0.1e18, 0, 0);
        _tick();
        Call[] memory c = _only(_calls(), IGemelHook.settle.selector);
        assertEq(c.length, 1);
        (,,,, Fill[] memory fills) = abi.decode(_args(c[0].payload), (address, uint64, uint64, uint256, Fill[]));
        assertEq(fills.length, 1);
        assertFalse(fills[0].refund);
        assertApproxEqRel(fills[0].amountOut, 200e6, 0.01e18);
        _assertBooksBalance();
    }

    // ---------------------------------------------------------------- R40 review regressions

    /// @dev Review probe A (I-1): one small order every tick, each settlement acknowledged two ticks after it was
    ///      sent, so there is never a tick without an open settlement. A withdraw request still gets valued: once it
    ///      waits, the order flow yields until the open settlements drain.
    function test_exit_notStarvedByContinuousTrading() public {
        _seedLp(1);
        uint256 held = rc.sharesOf(lp1);
        uint256[] memory sentAt = new uint256[](512);
        uint64 nextId = 100;
        _place(0, nextId++, true, 0.1e6, 0, 0);
        _tick();
        _noteSettles(sentAt);
        _withdraw(0, 1, lp1, uint128(held / 2), 0, 0);
        assertEq(rc.withdrawalOf(0, 1), type(uint64).max - 1);
        uint256 valuedAt;
        for (uint256 r; r < 60 && valuedAt == 0; ++r) {
            for (uint64 id = 1; id < 512; ++id) {
                if (sentAt[id] != 0 && vm.getBlockNumber() >= sentAt[id] + 2) {
                    _ack(0, id);
                    sentAt[id] = 0;
                }
            }
            _place(0, nextId++, r % 2 == 0, r % 2 == 0 ? 0.1e6 : 1e14, 0, 0);
            _tick();
            _noteSettles(sentAt);
            if (rc.withdrawalOf(0, 1) != type(uint64).max - 1) valuedAt = r + 1;
        }
        assertGt(valuedAt, 0, "exit never valued");
        assertLe(valuedAt, MAX_EXIT_WAIT_TICKS);
        assertEq(rc.sharesOf(lp1), held - held / 2);
        _assertBooksBalance();
    }

    /// @dev A hold cannot halt trading: a settlement that is never answered goes Stuck, and once the hold has run
    ///      `LP_HOLD_BLOCKS` the order flow clears again; the request keeps waiting for that settlement.
    function test_exit_holdEndsAtItsBound() public {
        _seedLp(1);
        _place(0, 1, true, 100e6, 0, 0);
        _tick();
        _calls();
        _withdraw(0, 1, lp1, uint128(rc.sharesOf(lp1) / 2), 0, 0);
        uint256 holdEnds = vm.getBlockNumber() + rc.LP_HOLD_BLOCKS() + rc.MAX_ORDER_STREAK() + 2;
        uint64 id = 10;
        bool clearedAfter;
        while (vm.getBlockNumber() <= holdEnds + 2 * rc.MAX_ORDER_STREAK()) {
            _place(0, id++, true, 100e6, 0, 0);
            _tick();
            uint256 sent = _only(_calls(), IGemelHook.settle.selector).length;
            if (sent != 0 && vm.getBlockNumber() > holdEnds) clearedAfter = true;
        }
        assertTrue(clearedAfter, "trading never resumed");
        assertEq(rc.outboxOf(Outbox.SETTLE, 1).attempts & Outbox.STUCK, Outbox.STUCK);
        assertEq(rc.withdrawalOf(0, 1), type(uint64).max - 1);
    }

    /// @dev R41 probe G: the first settlement goes unanswered (it goes Stuck) while a withdraw request waits behind
    ///      it, and trading goes on with every other settlement answered two ticks late. The first hold runs out;
    ///      the settlement is answered late, at tick 80. A new hold comes after as long again without one, the
    ///      settlements drain, and the request is valued.
    function test_exit_holdReArms_afterALateAnswer() public {
        _seedLp(1);
        uint256 held = rc.sharesOf(lp1);
        uint256[] memory sentAt = new uint256[](1024);
        uint64 nextId = 100;
        _place(0, nextId++, true, 0.1e6, 0, 0);
        _tick();
        _noteSettles(sentAt);
        sentAt[1] = 0;
        _withdraw(0, 1, lp1, uint128(held / 2), 0, 0);
        uint256 lateAt = 80;
        uint256 valuedAt;
        for (uint256 r; r < 400 && valuedAt == 0; ++r) {
            for (uint64 id = 2; id < 1024; ++id) {
                if (sentAt[id] != 0 && vm.getBlockNumber() >= sentAt[id] + 2) {
                    _ack(0, id);
                    sentAt[id] = 0;
                }
            }
            if (r == lateAt) {
                assertEq(rc.outboxOf(Outbox.SETTLE, 1).attempts & Outbox.STUCK, Outbox.STUCK);
                _ack(0, 1);
            }
            _place(0, nextId++, r % 2 == 0, r % 2 == 0 ? 0.1e6 : 1e14, 0, 0);
            _tick();
            _noteSettles(sentAt);
            sentAt[1] = 0;
            if (rc.withdrawalOf(0, 1) != type(uint64).max - 1) valuedAt = r + 1;
        }
        assertGt(valuedAt, lateAt, "valued before the answer");
        assertLe(valuedAt, lateAt + 2 * rc.LP_HOLD_BLOCKS() + MAX_EXIT_WAIT_TICKS, "hold never came back");
        assertEq(rc.sharesOf(lp1), held - held / 2);
        _assertBooksBalance();
    }

    /// @dev R47: an exit both of whose legs are under the smallest exit (0.001 gETH, 1 USDC) is refused (reason 3)
    ///      unless it redeems the LP's whole balance, which is always allowed.
    function test_exit_dustRefusedUnlessWholeBalance() public {
        _seedLp(1);
        _deposit(1, 2, lp2, 1e15, 2e6);
        _ticks(maturity + 2);
        _calls();
        uint256 held = rc.sharesOf(lp2);
        assertGt(held, 0);
        vm.expectEmit(address(rc));
        emit IGemelClearing.WithdrawRejected(1, 1, 3);
        _withdraw(1, 1, lp2, uint128(held / 4), 0, 0);
        assertEq(rc.sharesOf(lp2), held);
        _withdraw(1, 2, lp2, uint128(held), 0, 0);
        assertEq(rc.sharesOf(lp2), 0);
        assertLt(uint256(rc.lpPayoutOf(rc.withdrawalOf(1, 2)).baseAmount), 1e15);
        _assertBooksBalance();
    }

    /// @dev R47: one waiting request per LP. While one waits, a second is refused at once (reason 4); once the first
    ///      is handled, the LP may ask again.
    function test_exit_oneWaitingPerLp() public {
        _seedLp(1);
        _place(0, 1, true, 100e6, 0, 0);
        _tick();
        _calls();
        uint128 slice = uint128(rc.sharesOf(lp1) / 10);
        _withdraw(0, 1, lp1, slice, 0, 0);
        assertEq(rc.withdrawalOf(0, 1), type(uint64).max - 1);
        vm.expectEmit(address(rc));
        emit IGemelClearing.WithdrawRejected(0, 2, 4);
        _withdraw(0, 2, lp1, slice, 0, 0);
        assertEq(rc.withdrawalOf(0, 2), type(uint64).max);
        // Another LP is not held to lp1's request.
        _deposit(1, 1, lp2, SEED_B, SEED_Q);
        _ack(0, 1);
        _ticks(maturity + 3);
        _calls();
        assertTrue(rc.withdrawalOf(0, 1) < type(uint64).max - 1, "first request not handled");
        _place(0, 2, true, 100e6, 0, 0);
        _tick();
        _calls();
        _withdraw(0, 3, lp1, slice, 0, 0);
        assertEq(rc.withdrawalOf(0, 3), type(uint64).max - 1);
        _assertBooksBalance();
    }

    /// @dev R44 probes M and N: LP events valid on arrival but useless (dust deposits every other tick that only get
    ///      refunded, or one-share requests with minimums no pool could meet) each cause a hold, but a hold ends with
    ///      a cooldown as long, so trading keeps at least half its windows: of 200 ticks, at least 148 still clear
    ///      against 168 without them (settlements answered three ticks late).
    function test_lpEvents_cannotHoldTradingMoreThanHalf() public {
        _seedLp(1);
        uint256 snap = vm.snapshotState();
        uint256 baseline = _cadence(0, 200);
        vm.revertToState(snap);
        uint256 dust = _cadence(1, 200);
        vm.revertToState(snap);
        uint256 unfillable = _cadence(2, 200);
        emit log_named_uint("settlements in 200 ticks, no LP noise", baseline);
        emit log_named_uint("  with a dust deposit every other tick", dust);
        emit log_named_uint("  with unfillable one-share requests", unfillable);
        assertGe(baseline, 160);
        assertGe(dust, 148, "dust deposits held trading back");
        assertGe(unfillable, 148, "unfillable requests held trading back");
    }

    /// @dev R44 probe O: a stream of dust deposits, one every other tick, does not starve a real withdraw request:
    ///      deposits and requests take turns, and the request is valued.
    function test_exit_notStarvedByADepositStream() public {
        _seedLp(1);
        uint256 held = rc.sharesOf(lp1);
        address griefer = makeAddr("griefer");
        uint256[] memory sentAt = new uint256[](512);
        uint64 nextId = 100;
        uint64 did = 10;
        uint256 valuedAt;
        for (uint256 r; r < 200 && valuedAt == 0; ++r) {
            _answer(sentAt, 3);
            if (r % 2 == 0) _deposit(0, did++, griefer, 1, 0);
            if (r == 20) _withdraw(0, 1, lp1, uint128(held / 2), 0, 0);
            _place(0, nextId++, r % 2 == 0, r % 2 == 0 ? 0.1e6 : 1e14, 0, 0);
            _tick();
            _serveTick(sentAt);
            if (r > 20 && rc.withdrawalOf(0, 1) != type(uint64).max - 1) valuedAt = r;
        }
        assertGt(valuedAt, 0, "exit starved by deposits");
        assertEq(rc.sharesOf(lp1), held - held / 2);
        _assertBooksBalance();
    }

    /// @dev 200 ticks of one small order each, settlements answered three ticks late, with `mode` LP noise: 0 none,
    ///      1 a dust deposit every other tick, 2 an unfillable one-share withdraw request whenever none waits. The
    ///      settlements sent.
    function _cadence(uint256 mode, uint256 rounds) internal returns (uint256 settles) {
        address griefer = makeAddr("griefer");
        uint256[] memory sentAt = new uint256[](512);
        uint64 nextId = 100;
        uint64 did = 10;
        uint64 wid = 1;
        if (mode == 2) _withdraw(0, wid, lp1, 1, type(uint128).max, 0);
        for (uint256 r; r < rounds; ++r) {
            _answer(sentAt, 3);
            if (mode == 1 && r % 2 == 0) _deposit(0, did++, griefer, 1, 0);
            _place(0, nextId++, r % 2 == 0, r % 2 == 0 ? 0.1e6 : 1e14, 0, 0);
            _tick();
            settles += _serveTick(sentAt);
            if (mode == 2 && rc.withdrawalOf(0, wid) == type(uint64).max) {
                _withdraw(0, ++wid, lp1, 1, type(uint128).max, 0);
            }
        }
    }

    /// @dev Acknowledges every settlement sent `lag` or more blocks ago.
    function _answer(uint256[] memory sentAt, uint256 lag) internal {
        for (uint64 id = 1; id < sentAt.length; ++id) {
            if (sentAt[id] != 0 && vm.getBlockNumber() >= sentAt[id] + lag) {
                _ack(0, id);
                sentAt[id] = 0;
            }
        }
    }

    /// @dev Notes this tick's new settlements and pays its LP payouts; returns how many settlements were new.
    function _serveTick(uint256[] memory sentAt) internal returns (uint256 fresh) {
        Call[] memory all = _calls();
        for (uint256 i; i < all.length; ++i) {
            bytes4 sel = all[i].selector;
            if (sel == IGemelHook.settle.selector) {
                (, uint64 settleId,,,) = abi.decode(_args(all[i].payload), (address, uint64, uint64, uint256, Fill[]));
                if (sentAt[settleId] == 0) {
                    sentAt[settleId] = vm.getBlockNumber();
                    ++fresh;
                }
            } else if (sel == IGemelHook.payLp.selector) {
                (, uint64 opId,,,) = abi.decode(_args(all[i].payload), (address, uint64, address, uint128, uint128));
                _lpPaid(all[i].chain, opId);
            }
        }
    }

    /// @dev R41 probe H: a withdraw request from an address without the shares is refused on arrival, even while
    ///      settlements are open, so it never holds trading back: the clearings that follow are exactly those of the
    ///      same run without it. An LP that asks twice for all its shares has the second request refused at once
    ///      after the first is paid.
    function test_withdraw_withoutShares_refusedOnArrival() public {
        _seedLp(1);
        address griefer = makeAddr("griefer");
        uint256[] memory sentAt = new uint256[](256);
        _place(0, 1, true, 0.1e6, 0, 0);
        _tick();
        _noteSettles(sentAt);
        assertEq(rc.settlesOpen(), 1);

        // The same 40 ticks of trading, without the request and then with it (memory is not rolled back with the
        // state, so each run gets its own copy of the send log).
        uint256 snap = vm.snapshotState();
        uint256 baseline = _tradeAndCountSettles(_copy(sentAt), 40);
        vm.revertToState(snap);
        vm.expectEmit(address(rc));
        emit IGemelClearing.WithdrawRejected(0, 1, 1);
        _withdraw(0, 1, griefer, 1, 0, 0);
        assertEq(rc.withdrawalOf(0, 1), type(uint64).max);
        assertEq(_tradeAndCountSettles(sentAt, 40), baseline, "a refused request held trading back");

        // lp1 asks twice for all its shares: the first waits for the settlements to drain, the second is refused at
        // once, as one of its requests already waits (R47, reason 4).
        uint128 all = uint128(rc.sharesOf(lp1));
        _withdraw(0, 2, lp1, all, 0, 0);
        vm.expectEmit(address(rc));
        emit IGemelClearing.WithdrawRejected(0, 3, 4);
        _withdraw(0, 3, lp1, all, 0, 0);
        assertEq(rc.withdrawalOf(0, 2), type(uint64).max - 1);
        assertEq(rc.withdrawalOf(0, 3), type(uint64).max);
        for (uint256 r; r < 30 && rc.withdrawalOf(0, 2) == type(uint64).max - 1; ++r) {
            for (uint64 id = 1; id < 256; ++id) {
                if (sentAt[id] != 0) {
                    _ack(0, id);
                    sentAt[id] = 0;
                }
            }
            _tick();
            _calls();
        }
        assertEq(rc.sharesOf(lp1), 0);
        assertEq(rc.withdrawalOf(0, 3), type(uint64).max);
        _assertBooksBalance();
    }

    function _copy(uint256[] memory a) internal pure returns (uint256[] memory b) {
        b = new uint256[](a.length);
        for (uint256 i; i < a.length; ++i) {
            b[i] = a[i];
        }
    }

    /// @dev One small order a tick for `rounds` ticks, settlements answered three ticks late; the settlements sent.
    function _tradeAndCountSettles(uint256[] memory sentAt, uint256 rounds) internal returns (uint256 settles) {
        uint64 nextId = 100;
        for (uint256 r; r < rounds; ++r) {
            for (uint64 id = 1; id < 256; ++id) {
                if (sentAt[id] != 0 && vm.getBlockNumber() >= sentAt[id] + 3) {
                    _ack(0, id);
                    sentAt[id] = 0;
                }
            }
            _place(0, nextId++, r % 2 == 0, r % 2 == 0 ? 0.1e6 : 1e14, 0, 0);
            _tick();
            Call[] memory c = _only(_calls(), IGemelHook.settle.selector);
            for (uint256 i; i < c.length; ++i) {
                (, uint64 settleId,,,) = abi.decode(_args(c[i].payload), (address, uint64, uint64, uint256, Fill[]));
                if (sentAt[settleId] == 0) {
                    sentAt[settleId] = vm.getBlockNumber();
                    ++settles;
                }
            }
        }
    }

    /// @dev Review probe C (I-2): the acknowledgement of a settlement is handled before the skip of its only item.
    ///      The settlement stays counted open, so a withdraw request waits; the skip then undoes the fill, the
    ///      request is valued after it, and no reserve debt or pause follows.
    function test_ackBeforeSkip_exitWaitsForTheSkip() public {
        _seedLp(1);
        (uint256 rb0, uint256 rq0) = rc.reserves();
        _place(0, 1, false, 2e18, 0, 0);
        _tick();
        _calls();
        _react(_hookLog(0, SETTLEMENT_APPLIED, 1, 0, abi.encode(uint8(0), uint8(0), uint8(1))));
        assertEq(rc.orderOf(0, 1).state, Book.DONE);
        assertEq(rc.outboxOf(Outbox.SETTLE, 1).kind, 0);
        assertEq(rc.outboxLive(), 0);
        assertEq(rc.settlesOpen(), 1);

        uint128 shares = uint128(rc.sharesOf(lp1));
        _withdraw(0, 1, lp1, shares, 0, 0);
        assertEq(rc.withdrawalOf(0, 1), type(uint64).max - 1);
        _ticks(3);
        assertEq(rc.sharesOf(lp1), shares);

        _react(_hookLog(0, FILL_SKIPPED, 1, 1, abi.encode(uint8(SkipReason.PayoutFailed))));
        (uint256 rb, uint256 rq) = rc.reserves();
        assertEq(rb, rb0);
        assertEq(rq, rq0);
        assertEq(rc.settlesOpen(), 0);
        _tick();
        assertEq(rc.sharesOf(lp1), 0);
        (uint256 db, uint256 dq) = rc.reserveDebt();
        assertEq(db + dq, 0);
        assertFalse(rc.paused());
        _assertBooksBalance();
    }

    /// @dev The same with the trader reclaiming the unpaid order instead of the skip arriving: the reclaim undoes
    ///      it and closes the settlement's count; the skip, arriving after, changes nothing.
    function test_ackBeforeSkip_reclaimClosesTheCount() public {
        _seedLp(1);
        _place(0, 1, false, 2e18, 0, 0);
        _tick();
        _calls();
        _react(_hookLog(0, SETTLEMENT_APPLIED, 1, 0, abi.encode(uint8(0), uint8(0), uint8(1))));
        assertEq(rc.settlesOpen(), 1);
        (uint256 rb, uint256 rq) = rc.reserves();
        _react(_hookLog(0, ORDER_RECLAIMED, 1, 0, ""));
        assertEq(rc.orderOf(0, 1).state, Book.REVERSED);
        assertEq(rc.settlesOpen(), 0);
        _react(_hookLog(0, FILL_SKIPPED, 1, 1, abi.encode(uint8(SkipReason.NotPending))));
        assertEq(rc.settlesOpen(), 0);
        (uint256 rb2, uint256 rq2) = rc.reserves();
        assertLt(rb2, rb);
        assertGt(rq2, rq);
        _assertBooksBalance();
    }

    /// @dev Review probe E (I-3): the owner repays exactly the debt, which leaves the USDC reserve empty. The pool
    ///      cannot be unpaused so: nothing could clear. Another LP's deposit is refunded, not turned into shares;
    ///      the owner's next deposit is a gift that restores the reserve, and the pool clears again.
    function test_reserveDebt_exactRepay_thenGiftRestores() public {
        _seedLp(1);
        uint256 t = rc.totalShares();
        _place(0, 1, true, 40_000e6, 0, 0);
        _place(0, 2, false, 20e18, 0, 0);
        _tick();
        _calls();
        _react(_hookLog(0, ORDER_RECLAIMED, 1, 0, ""));
        _ack(0, 1);
        (, uint256 dq) = rc.reserveDebt();
        assertGt(dq, 0);
        _deposit(0, 2, owner, 0, uint128(dq));
        _ticks(maturity + 2);
        _calls();
        (uint256 rb, uint256 rq) = rc.reserves();
        (, dq) = rc.reserveDebt();
        assertEq(dq, 0);
        assertEq(rq, 0);
        assertGt(rb, 0);
        vm.expectRevert(GemelClearing.ReserveEmpty.selector);
        vm.prank(owner);
        rc.setPaused(false);

        // Another LP's deposit mints nothing against the empty reserve: it is refunded whole.
        _deposit(1, 3, lp2, 1e18, 2000e6);
        _ticks(maturity + 2);
        Call[] memory c = _only(_calls(), IGemelHook.payLp.selector);
        assertEq(c.length, 1);
        _assertPayLp(c[0], 1, 1, lp2, 1e18, 2000e6);
        assertEq(rc.sharesOf(lp2), 0);

        // The owner gifts the USDC that puts the reserves back at 2,000 per gETH; then the pool may resume.
        uint128 gift = uint128(rb * 2000e6 / 1e18);
        _deposit(1, 4, owner, 0, gift);
        _ticks(maturity + 2);
        _calls();
        (rb, rq) = rc.reserves();
        // All of it went to the reserve, less the fee a USDC move planned since then set aside.
        Operations.Move memory m = rc.moveOf(Asset.Quote);
        assertEq(rq + (m.phase == 0 ? 0 : uint256(m.amount) * 2 / 10_000 + 70_000), gift);
        assertEq(rc.totalShares(), t);
        assertEq(rc.sharesOf(owner), 0);
        vm.prank(owner);
        rc.setPaused(false);
        _place(1, 9, true, 100e6, 0, 0);
        _tick();
        c = _only(_calls(), IGemelHook.settle.selector);
        assertEq(c.length, 1);
        (,,,, Fill[] memory fills) = abi.decode(_args(c[0].payload), (address, uint64, uint64, uint256, Fill[]));
        assertFalse(fills[0].refund);
        _assertBooksBalance();
    }

    function _noteSettles(uint256[] memory sentAt) internal {
        Call[] memory c = _only(_calls(), IGemelHook.settle.selector);
        for (uint256 i; i < c.length; ++i) {
            (, uint64 settleId,,,) = abi.decode(_args(c[i].payload), (address, uint64, uint64, uint256, Fill[]));
            if (sentAt[settleId] == 0) sentAt[settleId] = vm.getBlockNumber();
        }
    }

    // ---------------------------------------------------------------- reserve debt (R35)

    /// @dev Regression for the reserve floor: a buy and a sell cross in one batch on Base, so the pool's USDC moves
    ///      only by the net. The buyer reclaims before the settlement lands: undoing the buy needs its whole 4,000
    ///      USDC back from a 2,000 USDC reserve. The reserve goes to 0 and the pool owes the other 2,000, no floor;
    ///      it pauses, refunds every waiting and resting order, and cannot be unpaused. The sell's skip, undone in
    ///      turn, repays the debt exactly.
    function test_reserveDebt_crossedBatchReclaim_recordsDebtAndPauses() public {
        rc.seedPool(1e18, 2000e6, 0.5e18, 1000e6, 0.5e18, 1000e6);
        _place(0, 1, true, 4000e6, 0, 0);
        _place(0, 2, false, 2e18, 0, 0);
        _tick();
        _calls();
        assertEq(rc.orderOf(0, 1).state, Book.SETTLING);
        assertEq(rc.orderOf(0, 2).state, Book.SETTLING);
        (uint256 rb, uint256 rq) = rc.reserves();
        assertEq(rb, 1e18);
        assertEq(rq, 2000e6);
        // A limit order rests meanwhile.
        _place(0, 3, true, 100e6, 1e18, uint40(vm.getBlockTimestamp() + 600));
        rc.rest(0, 3);

        vm.expectEmit(address(rc));
        emit IGemelClearing.ReserveDebtRecorded(uint8(Asset.Quote), 2000e6);
        vm.expectEmit(address(rc));
        emit IGemelClearing.PausedSet(true);
        _react(_hookLog(0, ORDER_RECLAIMED, 1, 0, ""));
        (rb, rq) = rc.reserves();
        (uint256 db, uint256 dq) = rc.reserveDebt();
        assertEq(rb, 3e18);
        assertEq(rq, 0);
        assertEq(db, 0);
        assertEq(dq, 2000e6);
        assertTrue(rc.paused());
        _assertBooksBalance();
        vm.expectRevert(GemelClearing.ReserveInDebt.selector);
        vm.prank(owner);
        rc.setPaused(false);

        // Nothing clears against the debt: a new order and the resting one are refunded.
        _place(0, 4, false, 0.1e18, 0, 0);
        _tick();
        Call[] memory c = _only(_calls(), IGemelHook.settle.selector);
        assertEq(c.length, 1);
        (,,,, Fill[] memory fills) = abi.decode(_args(c[0].payload), (address, uint64, uint64, uint256, Fill[]));
        assertEq(fills.length, 2);
        for (uint256 i; i < fills.length; ++i) {
            assertTrue(fills[i].refund, "filled against a pool in debt");
        }
        _assertBooksBalance();

        // The sell's chain skips it: undoing it gives the pool back the 4,000 USDC it paid, which repays the debt,
        // and the pool, whole again at its own prices, resumes by itself.
        vm.expectEmit(address(rc));
        emit IGemelClearing.ReserveDebtRepaid(uint8(Asset.Quote), 2000e6);
        vm.expectEmit(address(rc));
        emit IGemelClearing.PausedSet(false);
        _react(_hookLog(0, FILL_SKIPPED, 2, 1, abi.encode(uint8(0))));
        (rb, rq) = rc.reserves();
        (db, dq) = rc.reserveDebt();
        assertEq(rb, 1e18);
        assertEq(rq, 2000e6);
        assertEq(dq, 0);
        _assertBooksBalance();
        assertFalse(rc.paused());
    }

    /// @dev The debt stays when the other side was paid. A pool in debt with nothing to refund rests; the owner's
    ///      deposit repays it without minting shares, the excess staying in the reserve; then the pool unpauses and
    ///      clears again.
    function test_reserveDebt_ownerRepays_thenClearingResumes() public {
        rc.seedPool(1e18, 2000e6, 0.5e18, 1000e6, 0.5e18, 1000e6);
        _place(0, 1, true, 4000e6, 0, 0);
        _place(0, 2, false, 2e18, 0, 0);
        _tick();
        _calls();
        _react(_hookLog(0, ORDER_RECLAIMED, 1, 0, ""));
        // The sell was paid: its settlement is acknowledged and the debt remains.
        _ack(0, 1);
        (, uint256 dq) = rc.reserveDebt();
        assertEq(dq, 2000e6);
        assertFalse(rc.cronActive(), "Cron1 on for a pool in debt with nothing to do");

        // Someone else's deposit is refunded whole; the owner's repays the debt.
        _deposit(1, 1, lp2, 1e18, 2000e6);
        _deposit(0, 2, owner, 0, 2500e6);
        vm.recordLogs();
        _ticks(maturity + 3);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != IGemelClearing.SharesMinted.selector, "shares minted against a debt");
        }
        Call[] memory c = _only(_calls(), IGemelHook.payLp.selector);
        assertEq(c.length, 1);
        _assertPayLp(c[0], 1, 1, lp2, 1e18, 2000e6);
        assertEq(rc.totalShares(), 0);
        (uint256 rb, uint256 rq) = rc.reserves();
        (uint256 db, uint256 dq2) = rc.reserveDebt();
        assertEq(db + dq2, 0);
        assertEq(rb, 3e18);
        // The excess stays in the reserve, less the fee a USDC move planned since then set aside.
        Operations.Move memory m = rc.moveOf(Asset.Quote);
        uint256 setAside = m.phase == 0 ? 0 : uint256(m.amount) * 2 / 10_000 + 70_000;
        assertEq(rq + setAside, 500e6);
        _assertBooksBalance();

        vm.prank(owner);
        rc.setPaused(false);
        _place(1, 5, false, 0.1e18, 0, 0);
        _tick();
        c = _only(_calls(), IGemelHook.settle.selector);
        assertEq(c.length, 1);
        (,,,, Fill[] memory fills) = abi.decode(_args(c[0].payload), (address, uint64, uint64, uint256, Fill[]));
        assertEq(fills.length, 1);
        assertFalse(fills[0].refund);
        assertGt(fills[0].amountOut, 0);
        _assertBooksBalance();
    }

    /// @dev Whatever recorded a debt, nothing clears against it: the clearing step finds an empty reserve, pauses the
    ///      pool and leaves the batch waiting, and the next tick refunds it.
    function test_reserveDebt_clearingStepPausesWhateverRecordedIt() public {
        // The pool owes 1,000 USDC that Base paid out; it holds none.
        rc.seedPool(1e18, 0, 0.5e18, 0, 0.5e18, 0);
        rc.setDeficit(0, Asset.Quote, 1000e6);
        rc.setReserveDebt(Asset.Quote, 1000e6);
        _assertBooksBalance();
        assertFalse(rc.paused());
        _place(0, 1, false, 0.1e18, 0, 0);
        vm.expectEmit(address(rc));
        emit IGemelClearing.PausedSet(true);
        _tick();
        assertEq(_calls().length, 0);
        assertTrue(rc.paused());
        _tick();
        Call[] memory c = _only(_calls(), IGemelHook.settle.selector);
        assertEq(c.length, 1);
        (,,,, Fill[] memory fills) = abi.decode(_args(c[0].payload), (address, uint64, uint64, uint256, Fill[]));
        assertEq(fills.length, 1);
        assertTrue(fills[0].refund);
    }

    /// @dev Against two real hooks. A buy and a sell cross on Base and their settlement is held back; the buyer
    ///      reclaims, so the pool falls into reserve debt and pauses. An LP deposit on Base meanwhile does not mature
    ///      while that settlement is open. The settlement then lands: the hook pays the sell only from its free
    ///      custody and this call's own inputs, so it skips it; undoing it repays the debt exactly and the pool
    ///      resumes by itself. The deposit then joins at the pool's own prices, and each hook again holds exactly
    ///      what the clearing contract counts.
    function test_reserveDebt_settlementLands_depositJoinsAfter_realHooks() public {
        GemelClearingHarness live = new GemelClearingHarness(owner);
        GemelChain memory a = _deployChain(0, address(live), 10);
        GemelChain memory b = _deployChain(1, address(live), 6);
        a.hook.setRemoteHook(address(b.hook));
        b.hook.setRemoteHook(address(a.hook));
        vm.startPrank(owner);
        live.configureChain(0, BASE_ID, address(a.hook), address(a.messenger));
        live.configureChain(1, UNI_ID, address(b.hook), address(b.messenger));
        live.setUsdc(0, address(a.usdc));
        live.setUsdc(1, address(b.usdc));
        vm.stopPrank();
        rc = live;
        GemelChain[2] memory ch = [a, b];
        vm.recordLogs();
        _depositOn(a, lp1, 1e18, 2000e6);
        _pump(ch, 6 * maturity);
        assertGt(rc.sharesOf(lp1), 0);

        address buyer = makeAddr("buyer");
        address seller = makeAddr("seller");
        _fund(a, buyer, 0, 4000e6);
        _fund(a, seller, 2e18, 0);
        _swapExactIn(a, buyer, true, 4000e6, _hookData(buyer, 0, 0));
        _swapExactIn(a, seller, false, 2e18, _hookData(seller, 0, 0));
        holdSettles = true;
        _pump(ch, 3);
        assertEq(rc.orderOf(0, 1).state, Book.SETTLING);
        assertEq(rc.orderOf(0, 2).state, Book.SETTLING);

        vm.warp(a.hook.reclaimAt(1));
        a.hook.reclaim(1);
        _pump(ch, 2);
        (, uint256 dq) = rc.reserveDebt();
        assertGt(dq, 0);
        assertTrue(rc.paused());
        _assertBooksBalance();

        // A deposit on Base waits while the settlement is open: nothing is valued or refunded.
        _depositOn(a, lp2, 0.5e18, 1000e6);
        _pump(ch, 3 * maturity);
        assertEq(rc.depositOf(0, 2).state, Operations.DEPOSIT_PENDING);
        assertEq(rc.sharesOf(lp2), 0);
        assertEq(a.gEth.balanceOf(lp2) + a.usdc.balanceOf(lp2), 0);

        // The held settlement lands: the sell is skipped, the debt repaid, the pool resumes, the deposit joins.
        holdSettles = false;
        for (uint256 i; i < heldCalls.length; ++i) {
            ISystemContract.CallbackConfiguration_V_1_0 memory c = heldCalls[i];
            GemelChain memory to = ch[c.chainId == BASE_ID ? 0 : 1];
            to.proxy.deliver(address(to.hook), c.payload, address(rc), c.gasLimit);
        }
        delete heldCalls;
        _pump(ch, 8 * maturity);
        (, dq) = rc.reserveDebt();
        assertEq(dq, 0);
        assertFalse(rc.paused());
        assertGt(rc.sharesOf(lp2), 0);
        _assertMirror(ch);
    }

    function _depositOn(GemelChain memory c, address who, uint128 base, uint128 quote) internal {
        if (base != 0) c.gEth.ownerMint(who, base);
        if (quote != 0) c.usdc.mint(who, quote);
        vm.startPrank(who);
        c.gEth.approve(address(c.hook), type(uint256).max);
        c.usdc.approve(address(c.hook), type(uint256).max);
        c.hook.deposit(base, quote);
        vm.stopPrank();
    }

    /// @dev While the pool owes reserve debt, a withdraw request waits (shares kept, nothing valued) and is not tick
    ///      work; once the owner repays, the next tick values it, though the pool is still paused.
    function test_reserveDebt_withdrawalWaits() public {
        uint256 t = _seedLp(1);
        _place(0, 1, true, 40_000e6, 0, 0);
        _place(0, 2, false, 20e18, 0, 0);
        _tick();
        _calls();
        _react(_hookLog(0, ORDER_RECLAIMED, 1, 0, ""));
        _ack(0, 1);
        (, uint256 dq) = rc.reserveDebt();
        assertGt(dq, 0);
        assertEq(rc.settlesOpen(), 0);

        uint256 held = rc.sharesOf(lp1);
        uint128 shares = uint128(held / 2);
        _withdraw(1, 1, lp1, shares, 0, 0);
        assertEq(rc.withdrawalOf(1, 1), type(uint64).max - 1);
        assertFalse(rc.cronActive());
        _ticks(3);
        assertEq(rc.sharesOf(lp1), held);
        assertEq(rc.totalShares(), t);

        _deposit(0, 2, owner, 0, uint128(dq));
        _ticks(maturity + 1);
        _calls();
        (, dq) = rc.reserveDebt();
        assertEq(dq, 0);
        assertTrue(rc.paused());
        assertEq(rc.totalShares(), t - shares);
        assertEq(rc.withdrawalOf(1, 1), 1);
        _assertBooksBalance();
    }

    // ---------------------------------------------------------------- review helpers

    /// @dev `lp1` holds the whole pool, 1 gETH on Base and 9 on Unichain; a 4 gETH teleport to Base is planned
    ///      (id 1). Then it takes 9/10 of its shares out on Base: Base pays what it holds and the 4 gETH in flight,
    ///      Unichain the rest. Returns the payout owed on Base; Unichain's is the next.
    function _exitWhileGethMovesToBase() internal returns (uint64 owedOnBase) {
        _seedLp(1);
        (uint256 rb, uint256 rq) = rc.reserves();
        rc.seedPool(uint128(rb), uint128(rq), 1e18, SEED_Q, 9e18, SEED_Q);
        _tick();
        Call[] memory c = _calls();
        assertEq(c.length, 1);
        _assertTeleport(c[0], IGemelHook.teleportOut.selector, 1, 1, 4e18);
        _withdraw(0, 1, lp1, uint128(rc.sharesOf(lp1) * 9 / 10), 0, 0);
        owedOnBase = rc.withdrawalOf(0, 1);
        assertEq(rc.lpPayoutOf(owedOnBase).chain, 0);
        assertEq(rc.lpPayoutOf(owedOnBase + 1).chain, 1);
        _assertBooksBalance();
    }

    /// @dev A USDC move to Unichain, burned and minted, whose absorb goes Stuck unanswered.
    function _stuckUsdcAbsorb() internal returns (uint128 amount) {
        rc.seedPool(RB, RQ, HALF_B, 180_000e6, HALF_B, 20_000e6);
        amount = HALF_Q - 20_000e6;
        uint128 fee = 8e6;
        _tick();
        _calls();
        _bridgedOut(0, 1, amount);
        _minted(1, amount - fee, fee);
        _tick();
        _assertAbsorb(_calls()[0], 1, 1);
        _ticks(rc.ACK_TIMEOUT_BLOCKS() * (1 + rc.MAX_RESENDS()));
        assertEq(_only(_calls(), IGemelHook.absorbUsdc.selector).length, rc.MAX_RESENDS());
        assertEq(rc.outboxOf(Outbox.ABSORB, 1).attempts & Outbox.STUCK, Outbox.STUCK);
        assertEq(rc.outboxLive(), 0);
        assertEq(rc.inFlightOf(Asset.Quote), amount - (amount * 2 / 10_000 + 70_000));
    }

    /// @dev Ticks `n` times, answering every callback as a healthy pair of hooks would; see `_serveNow`.
    function _serve(uint256 n, bool[2] memory down) internal {
        for (uint256 i; i < n; ++i) {
            _tick();
            _serveNow(down);
        }
    }

    /// @dev Answers every queued callback as a healthy hook would: burns, mints, CCTP's mint on the other chain at
    ///      1 bps, absorbs of all that was minted there, payouts, settlements. A chain marked down answers nothing.
    function _serveNow(bool[2] memory down) internal {
        Call[] memory c = _calls();
        for (uint256 j; j < c.length; ++j) {
            uint8 chain = c[j].chain;
            if (down[chain]) continue;
            bytes4 sel = c[j].selector;
            bytes memory args = _args(c[j].payload);
            if (sel == IGemelHook.teleportOut.selector) {
                (, uint64 id, uint128 amount) = abi.decode(args, (address, uint64, uint128));
                _teleportedOut(chain, id, amount);
            } else if (sel == IGemelHook.teleportIn.selector) {
                (, uint64 id, uint128 amount) = abi.decode(args, (address, uint64, uint128));
                _teleportedIn(chain, id, amount);
            } else if (sel == IGemelHook.bridgeUsdcOut.selector) {
                (, uint64 id, uint128 amount,) = abi.decode(args, (address, uint64, uint128, uint128));
                _bridgedOut(chain, id, amount);
                uint256 fee = amount / 10_000;
                unabsorbed[1 - chain] += amount - fee;
                _minted(1 - chain, amount - fee, fee);
            } else if (sel == IGemelHook.absorbUsdc.selector) {
                (, uint64 id) = abi.decode(args, (address, uint64));
                uint256 all = unabsorbed[chain];
                unabsorbed[chain] = 0;
                _absorbed(chain, id, all);
            } else if (sel == IGemelHook.payLp.selector) {
                (, uint64 opId,,,) = abi.decode(args, (address, uint64, address, uint128, uint128));
                _lpPaid(chain, opId);
            } else if (sel == IGemelHook.settle.selector) {
                (, uint64 settleId,,,) = abi.decode(args, (address, uint64, uint64, uint256, Fill[]));
                _ack(chain, settleId);
            }
        }
    }

    /// @dev Runs the two real hooks and the clearing contract together for `rounds` Reactive blocks: hook and
    ///      messenger logs become reactions, callbacks are delivered through each chain's proxy, and a CCTP burn
    ///      is minted on the other chain at 1 bps.
    function _pump(GemelChain[2] memory ch, uint256 rounds) internal {
        for (uint256 r; r < rounds; ++r) {
            Vm.Log[] memory logs = vm.getRecordedLogs();
            for (uint256 i; i < logs.length; ++i) {
                Vm.Log memory g = logs[i];
                for (uint8 c; c < 2; ++c) {
                    bool fromHook = g.emitter == address(ch[c].hook);
                    bool fromMessenger = g.emitter == address(ch[c].messenger);
                    if (!fromHook && !fromMessenger) continue;
                    if (fromMessenger && g.topics[0] == MockTokenMessenger.DepositForBurn.selector) {
                        (uint256 burned) = abi.decode(g.data, (uint256));
                        ch[1 - c].messenger.mintTo(address(ch[1 - c].hook), burned, burned / 10_000);
                        continue;
                    }
                    if (fromMessenger && g.topics[0] != bytes32(MINT_AND_WITHDRAW)) continue;
                    _react(
                        _log(
                            _chainId(c),
                            g.emitter,
                            uint256(g.topics[0]),
                            g.topics.length > 1 ? uint256(g.topics[1]) : 0,
                            g.topics.length > 2 ? uint256(g.topics[2]) : 0,
                            g.data
                        )
                    );
                }
            }
            ISystemContract.CallbackConfiguration_V_1_0[] memory q = sys.drain();
            for (uint256 i; i < q.length; ++i) {
                if (holdSettles && bytes4(q[i].payload) == IGemelHook.settle.selector) {
                    heldCalls.push(q[i]);
                    continue;
                }
                GemelChain memory to = ch[q[i].chainId == BASE_ID ? 0 : 1];
                assertTrue(to.proxy.deliver(address(to.hook), q[i].payload, address(rc), q[i].gasLimit));
            }
            _tick();
        }
    }

    /// @dev Each hook's free custody of each asset equals the clearing contract's count for that chain.
    function _assertMirror(GemelChain[2] memory ch) internal view {
        for (uint8 c; c < 2; ++c) {
            for (uint8 a; a < 2; ++a) {
                uint256 free = ch[c].hook.custody(Asset(a)) - ch[c].hook.owed(Asset(a));
                assertEq(free + rc.deficitOf(c, Asset(a)), rc.custodyOf(c, Asset(a)), "hook free custody != mirror");
            }
        }
        _assertBooksBalance();
    }

    // ---------------------------------------------------------------- helpers

    /// @dev `lp1` seeds the pool with the same deposit on both chains, matured; deposit id `id` on each.
    function _seedLp(uint64 id) internal returns (uint256 total) {
        _deposit(0, id, lp1, SEED_B, SEED_Q);
        _deposit(1, id, lp1, SEED_B, SEED_Q);
        _ticks(maturity + 1);
        _calls();
        total = rc.totalShares();
        assertEq(rc.custodyOf(0, Asset.Base), SEED_B);
        assertEq(rc.custodyOf(1, Asset.Quote), SEED_Q);
    }

    /// @dev Pays and acknowledges every LP payout waiting in the system contract's queue.
    function _payAll() internal {
        Call[] memory c = _only(_calls(), IGemelHook.payLp.selector);
        for (uint256 i; i < c.length; ++i) {
            (, uint64 opId,,,) = abi.decode(_args(c[i].payload), (address, uint64, address, uint128, uint128));
            _lpPaid(c[i].chain, opId);
        }
    }

    function _min(uint256 x, uint256 y) internal pure returns (uint256) {
        return x < y ? x : y;
    }

    /// @dev Integer square root by bisection: independent of the contract's method.
    function _isqrt(uint256 x) internal pure returns (uint256 lo) {
        uint256 hi = 1 << 128;
        while (lo < hi) {
            uint256 mid = (lo + hi + 1) / 2;
            if (mid * mid <= x) lo = mid;
            else hi = mid - 1;
        }
    }

    /// @dev Per asset: inventory less deficits, plus what is in flight, equals the reserve less the reserve debt.
    function _assertBooksBalance() internal view {
        (uint256 rb, uint256 rq) = rc.reserves();
        (uint256 db, uint256 dq) = rc.reserveDebt();
        assertTrue(rb == 0 || db == 0, "gETH reserve and debt both nonzero");
        assertTrue(rq == 0 || dq == 0, "USDC reserve and debt both nonzero");
        assertEq(
            rc.custodyOf(0, Asset.Base) + rc.custodyOf(1, Asset.Base) + rc.inFlightOf(Asset.Base) + db,
            rb + rc.deficitOf(0, Asset.Base) + rc.deficitOf(1, Asset.Base),
            "gETH custody - deficit + in flight != reserve - debt"
        );
        assertEq(
            rc.custodyOf(0, Asset.Quote) + rc.custodyOf(1, Asset.Quote) + rc.inFlightOf(Asset.Quote) + dq,
            rq + rc.deficitOf(0, Asset.Quote) + rc.deficitOf(1, Asset.Quote),
            "USDC custody - deficit + in flight != reserve - debt"
        );
    }

    function _assertPayLp(Call memory c, uint8 chain, uint64 opId, address lp, uint256 b, uint256 q) internal pure {
        assertEq(c.selector, IGemelHook.payLp.selector, "selector");
        assertEq(c.chain, chain, "chain");
        assertEq(c.gasLimit, CALLBACK_GAS, "gas");
        (address rcArg, uint64 id, address to, uint128 baseAmount, uint128 quoteAmount) =
            abi.decode(_args(c.payload), (address, uint64, address, uint128, uint128));
        assertEq(rcArg, address(0));
        assertEq(id, opId, "opId");
        assertEq(to, lp, "lp");
        assertEq(baseAmount, b, "base");
        assertEq(quoteAmount, q, "quote");
    }

    function _assertTeleport(Call memory c, bytes4 selector, uint8 chain, uint64 id, uint256 amount) internal pure {
        assertEq(c.selector, selector, "selector");
        assertEq(c.chain, chain, "chain");
        assertEq(c.gasLimit, CALLBACK_GAS, "gas");
        (address rcArg, uint64 tid, uint128 sent) = abi.decode(_args(c.payload), (address, uint64, uint128));
        assertEq(rcArg, address(0));
        assertEq(tid, id, "id");
        assertEq(sent, amount, "amount");
    }

    function _assertBridge(Call memory c, uint8 chain, uint64 id, uint256 amount) internal view {
        assertEq(c.selector, IGemelHook.bridgeUsdcOut.selector, "selector");
        assertEq(c.chain, chain, "chain");
        assertEq(c.gasLimit, BRIDGE_GAS, "gas");
        (address rcArg, uint64 bid, uint128 sent, uint128 maxFee) =
            abi.decode(_args(c.payload), (address, uint64, uint128, uint128));
        assertEq(rcArg, address(0));
        assertEq(bid, id, "id");
        assertEq(sent, amount, "amount");
        (uint16 bps, uint32 flat) = rc.bridgeFee();
        assertEq(maxFee, amount * bps / 10_000 + flat, "maxFee");
    }

    function _assertAbsorb(Call memory c, uint8 chain, uint64 id) internal pure {
        assertEq(c.selector, IGemelHook.absorbUsdc.selector, "selector");
        assertEq(c.chain, chain, "chain");
        assertEq(c.gasLimit, CALLBACK_GAS, "gas");
        (address rcArg, uint64 aid) = abi.decode(_args(c.payload), (address, uint64));
        assertEq(rcArg, address(0));
        assertEq(aid, id, "id");
    }

    /// @dev Drains and decodes every queued callback; each must go to a configured hook.
    function _calls() internal returns (Call[] memory out) {
        ISystemContract.CallbackConfiguration_V_1_0[] memory q = sys.drain();
        out = new Call[](q.length);
        for (uint256 i; i < q.length; ++i) {
            uint8 chain = q[i].chainId == BASE_ID ? 0 : 1;
            assertEq(q[i].chainId, _chainId(chain));
            assertEq(q[i].recipient, _hook(chain));
            bytes memory p = q[i].payload;
            bytes4 selector;
            assembly ("memory-safe") {
                selector := mload(add(p, 32))
            }
            out[i] = Call(chain, q[i].gasLimit, selector, p);
        }
    }

    function _only(Call[] memory all, bytes4 selector) internal pure returns (Call[] memory out) {
        out = new Call[](all.length);
        uint256 n;
        for (uint256 i; i < all.length; ++i) {
            if (all[i].selector == selector) out[n++] = all[i];
        }
        assembly ("memory-safe") {
            mstore(out, n)
        }
    }

    function _args(bytes memory p) internal pure returns (bytes memory a) {
        a = new bytes(p.length - 4);
        for (uint256 i; i < a.length; ++i) {
            a[i] = p[i + 4];
        }
    }

    /// @dev One tick against the metering system contract, then the recording one again: the reaction's
    ///      whole-transaction gas and the callbacks it requested. Nothing in it may have failed.
    function _meteredTick() internal returns (uint256 used, uint256 callbacks) {
        vm.roll(vm.getBlockNumber() + 1);
        vm.warp(vm.getBlockTimestamp() + 1);
        (used, callbacks) = _metered(_log(block.chainid, CRON, CRON1, vm.getBlockNumber() - 1, 0, ""));
    }

    function _meteredReact(IReactive.LogRecord memory l) internal returns (uint256 used) {
        (used,) = _metered(l);
    }

    function _metered(IReactive.LogRecord memory l) internal returns (uint256 used, uint256 callbacks) {
        vm.etch(SYSTEM, address(new OpsMeter()).code);
        vm.recordLogs();
        _react(l);
        used = vm.lastFrameGas().gasTotalUsed;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            bytes32 t = logs[i].topics[0];
            if (t == OpsMeter.CallbackRequested.selector) ++callbacks;
            assertTrue(t != IGemelClearing.ClearFailed.selector, "clearing failed");
            assertTrue(t != IGemelClearing.OpsFailed.selector, "work failed");
        }
        vm.etch(SYSTEM, address(new MockSystem()).code);
    }

    /// @dev One small batch first, so measurements are of a running pool rather than its very first batch.
    function _warmUp() internal {
        _place(0, 1000, true, 100e6, 0, 0);
        _place(1, 1000, false, 0.05e18, 0, 0);
        _tick();
        _calls();
    }

    /// @dev Fills the resting set with crossing limit orders on Base, then ticks so the queue's head moves on.
    function _restCrossingOrders(uint64 n) internal {
        uint40 deadline = uint40(vm.getBlockTimestamp() + 600);
        for (uint64 id = 1; id <= n; ++id) {
            if (id % 2 == 1) _place(0, id, true, 100e6, 0.01e18, deadline);
            else _place(0, id, false, 0.05e18, 50e6, deadline);
            rc.rest(0, id);
        }
        _tick();
        _calls();
    }

    function _placeSmallOnBase(uint64 first, uint64 n, uint40 deadline) internal {
        for (uint64 id = first; id < first + n; ++id) {
            bool market = id % 3 == 0;
            if (id % 2 == 0) _place(0, id, true, 100e6, market ? 0 : 0.01e18, market ? 0 : deadline);
            else _place(0, id, false, 0.05e18, market ? 0 : 50e6, market ? 0 : deadline);
        }
    }

    /// @dev `n` orders on Base reclaimed while still queued, leaving closed entries in the queue.
    function _staleEntries(uint256 n) internal {
        for (uint256 i; i < n; ++i) {
            uint64 id = nextFiller++;
            _place(0, id, true, 100e6, 0, 0);
            _react(_hookLog(0, ORDER_RECLAIMED, id, 0, ""));
        }
    }

    function _place(uint8 chain, uint64 id, bool isBuy, uint128 amountIn, uint128 minOut, uint40 deadline) internal {
        _react(
            _hookLog(
                chain,
                ORDER_PLACED,
                id,
                uint160(alice),
                abi.encode(isBuy, amountIn, minOut, deadline, uint40(vm.getBlockTimestamp()))
            )
        );
    }

    /// @dev One Reactive block later, the Cron1 tick of the block before.
    function _tick() internal {
        vm.roll(vm.getBlockNumber() + 1);
        vm.warp(vm.getBlockTimestamp() + 1);
        _react(_log(block.chainid, CRON, CRON1, vm.getBlockNumber() - 1, 0, ""));
    }

    function _ticks(uint256 n) internal {
        for (uint256 i; i < n; ++i) {
            _tick();
        }
    }

    /// @dev Ticks until the current block is `blockNumber`.
    function _ticksUntil(uint256 blockNumber) internal {
        while (vm.getBlockNumber() < blockNumber) {
            _tick();
        }
    }

    /// @dev The chain applied settlement `settleId` and paid every item still in it.
    function _ack(uint8 chain, uint64 settleId) internal {
        uint8 n = rc.outboxOf(Outbox.SETTLE, settleId).count;
        _react(_hookLog(chain, SETTLEMENT_APPLIED, settleId, 0, abi.encode(n, uint8(0), uint8(0))));
    }

    function _deposit(uint8 chain, uint64 id, address lp, uint128 b, uint128 q) internal {
        _react(_depositLog(chain, id, lp, b, q));
    }

    function _depositLog(uint8 chain, uint64 id, address lp, uint128 b, uint128 q)
        internal
        view
        returns (IReactive.LogRecord memory)
    {
        return _hookLog(chain, LIQUIDITY_DEPOSITED, id, uint160(lp), abi.encode(b, q));
    }

    function _withdraw(uint8 chain, uint64 id, address lp, uint128 shares, uint128 minB, uint128 minQ) internal {
        _react(_withdrawLog(chain, id, lp, shares, minB, minQ));
    }

    function _withdrawLog(uint8 chain, uint64 id, address lp, uint128 shares, uint128 minB, uint128 minQ)
        internal
        view
        returns (IReactive.LogRecord memory)
    {
        return _hookLog(chain, WITHDRAW_REQUESTED, id, uint160(lp), abi.encode(shares, minB, minQ));
    }

    function _lpPaid(uint8 chain, uint64 opId) internal {
        Operations.LpOp memory op = rc.lpPayoutOf(opId);
        _react(_hookLog(chain, LP_PAID, opId, uint160(op.lp), abi.encode(op.baseAmount, op.quoteAmount)));
    }

    function _lpPayFailed(uint8 chain, uint64 opId) internal {
        _react(_hookLog(chain, LP_PAY_FAILED, opId, 0, ""));
    }

    function _teleportedOut(uint8 chain, uint64 id, uint256 amount) internal {
        _react(_hookLog(chain, TELEPORTED_OUT, id, 0, abi.encode(uint128(amount))));
    }

    function _teleportedIn(uint8 chain, uint64 id, uint256 amount) internal {
        _react(_hookLog(chain, TELEPORTED_IN, id, 0, abi.encode(uint128(amount))));
    }

    function _teleportFailed(uint8 chain, uint64 id) internal {
        _react(_hookLog(chain, TELEPORT_FAILED, id, 0, abi.encode(uint8(MoveFailure.InsufficientCustody))));
    }

    function _bridgedOut(uint8 chain, uint64 id, uint256 amount) internal {
        _react(_hookLog(chain, USDC_BRIDGED_OUT, id, 0, abi.encode(uint128(amount))));
    }

    function _absorbed(uint8 chain, uint64 id, uint256 amount) internal {
        _react(_hookLog(chain, USDC_ABSORBED, id, 0, abi.encode(uint128(amount))));
    }

    function _bridgeFailed(uint8 chain, uint64 id) internal {
        _react(_hookLog(chain, BRIDGE_FAILED, id, 0, abi.encode(uint8(MoveFailure.MessengerReverted))));
    }

    /// @dev CCTP minted `amount` USDC (net of `fee`) into `chain`'s hook.
    function _minted(uint8 chain, uint256 amount, uint256 fee) internal {
        _react(_mintLog(chain, amount, fee));
    }

    function _mintLog(uint8 chain, uint256 amount, uint256 fee) internal view returns (IReactive.LogRecord memory) {
        return _log(
            _chainId(chain),
            chain == 0 ? messenger0 : messenger1,
            MINT_AND_WITHDRAW,
            uint160(_hook(chain)),
            uint160(usdcToken),
            abi.encode(amount, fee)
        );
    }

    function _react(IReactive.LogRecord memory l) internal {
        vm.prank(SYSTEM);
        rc.react(l);
    }

    function _chainId(uint8 chain) internal pure returns (uint256) {
        return chain == 0 ? BASE_ID : UNI_ID;
    }

    function _hook(uint8 chain) internal view returns (address) {
        return chain == 0 ? hook0 : hook1;
    }

    function _hookLog(uint8 chain, uint256 topic0, uint256 topic1, uint256 topic2, bytes memory data)
        internal
        view
        returns (IReactive.LogRecord memory)
    {
        return _log(_chainId(chain), _hook(chain), topic0, topic1, topic2, data);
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
