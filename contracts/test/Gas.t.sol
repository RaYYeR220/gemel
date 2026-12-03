// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {IGemelHook} from "../src/interfaces/IGemelHook.sol";
import {Asset} from "../src/GemelTypes.sol";
import {Book} from "../src/clearing/Book.sol";
import {Outbox} from "../src/clearing/Outbox.sol";
import {GemelClearingHarness} from "./utils/GemelClearingHarness.sol";
import {LoopHarness} from "./utils/LoopHarness.sol";

/// @notice The heaviest reactions the clearing contract can be asked to make, each measured as a transaction of its
///         own (intrinsic gas included, the clearing contract and its engine cold) against a system contract that
///         charges one event per callback request, as Lasna does. A tick does one heavy job at most, so each shape is
///         one job at its worst. Every one must stay under 750,000 gas.
/// @dev Shapes (a) to (c) set the clearing contract's books directly (pool, resting set, closed queue entries,
///      debts), with the orders themselves placed on the real hooks. Shapes (d) and (e) run the whole loop.
contract GasTest is LoopHarness {
    uint256 internal constant BUDGET = 750_000;

    uint256 internal constant LEDGER_SLOT = 10;
    /// @dev `Ledger.Data.deficit` is the eleventh slot of the ledger: one `uint128[2]` per chain.
    uint256 internal constant DEFICIT_SLOT = LEDGER_SLOT + 9;

    function setUp() public {
        _deployLoop(true);
    }

    // ---------------------------------------------------------------- (a) short on both assets

    /// @dev A full batch, 10 queued and 4 resting, where Base cannot pay the largest buy in gETH and Unichain cannot
    ///      pay the largest sell in USDC: both shortfalls are recorded, the batch is cleared a second time without
    ///      those two, and the other twelve are paid in the most settlements that shape can need, two.
    function test_worstCaseReaction_under750k_shortBothAssets() public {
        _h().seedPool(1000e18, 2_000_000e6, 2e18, 1_996_000e6, 998e18, 4000e6);
        _warmUp();
        _restOnBase(2, 2);
        uint40 deadline = _deadline();
        (uint64 bigBuy,) = _buy(0, 20_000e6, 0, 0);
        (uint64 bigSell,) = _sell(1, 10e18, 0, 0);
        (uint64 smallBuy,) = _buy(1, 100e6, 0.01e18, deadline);
        _smallOnBase(4, 3, deadline);
        _reactOrigins();
        assertEq(rc.openCount(), rc.MAX_OPEN_PER_CLEAR());
        assertEq(rc.restingCount(), Book.MAX_RESTING);

        (uint256 used, uint256 callbacks) = _meteredTick();

        assertGt(rc.shortfallOf(0, Asset.Base), 0);
        assertGt(rc.shortfallOf(1, Asset.Quote), 0);
        assertEq(rc.orderOf(0, bigBuy).state, Book.OPEN);
        assertEq(rc.orderOf(1, bigSell).state, Book.OPEN);
        assertEq(rc.orderOf(1, smallBuy).state, Book.SETTLING);
        assertEq(rc.restingCount(), 0);
        assertEq(callbacks, 2);
        emit log_named_uint("(a) clearing, short on both assets, cleared twice, 2 settlements", used);
        assertLt(used, BUDGET);
    }

    /// @dev The same full batch with nothing short: every order fills, thirteen on Base and one on Unichain. A batch
    ///      sends one settlement per chain, so this is the most items and settlements a clearing ever pays for.
    function test_worstCaseReaction_under750k_mostSettlements() public {
        _h().seedPool(1000e18, 2_000_000e6, 500e18, 1_000_000e6, 500e18, 1_000_000e6);
        _warmUp();
        _restOnBase(2, 2);
        uint40 deadline = _deadline();
        _buy(1, 100e6, 0.01e18, deadline);
        _smallOnBase(5, 4, deadline);
        _reactOrigins();

        (uint256 used, uint256 callbacks) = _meteredTick();

        assertEq(rc.openCount(), 0);
        assertEq(rc.restingCount(), 0);
        assertEq(callbacks, 2);
        emit log_named_uint("(a') clearing, every order filled, 13 + 1 items in 2 settlements", used);
        assertLt(used, BUDGET);
    }

    // ---------------------------------------------------------------- (b) with debts

    /// @dev Shape (a) with closed queue entries in the way (two before the first open order, one between each of the
    ///      next two, fifty behind), and with Base owing gETH and Unichain owing USDC where they hold none: every
    ///      clearing reads those debts, counts them in each chain's need, and repays them from the batch's inflows.
    function test_worstCaseReaction_under750k_deficitVariant() public {
        _h().seedPool(1000e18, 2_000_000e6, 2e18, 1_996_000e6, 998e18, 4000e6);
        _warmUp();
        _restOnBase(1, 3);
        // Now Base holds no gETH and owes 0.01; Unichain holds no USDC and owes 1,000. The reserves are what is held
        // less what is owed.
        _h().seedPool(998e18 - 0.01e18, 1_996_000e6 - 1000e6, 0, 1_996_000e6, 998e18, 0);
        _setDeficit(0, Asset.Base, 0.01e18);
        _setDeficit(1, Asset.Quote, 1000e6);

        uint256 budget = rc.MAX_STALE_PER_STEP();
        uint40 deadline = _deadline();
        _closedEntries(budget / 2);
        (uint64 bigBuy,) = _buy(0, 20_000e6, 0, 0);
        _closedEntries(1);
        (uint64 bigSell,) = _sell(1, 10e18, 0, 0);
        _closedEntries(1);
        (uint64 smallBuy,) = _buy(1, 100e6, 0.01e18, deadline);
        _closedEntries(budget / 2 - 2);
        _smallOnBase(3, 4, deadline);
        _closedEntries(50);
        _reactOrigins();
        assertEq(rc.openCount(), rc.MAX_OPEN_PER_CLEAR());
        uint256 owedBase = rc.deficitOf(0, Asset.Base);
        assertGt(owedBase, 0);
        assertEq(rc.custodyOf(0, Asset.Base), 0);

        (uint256 used, uint256 callbacks) = _meteredTick();

        assertEq(rc.orderOf(0, bigBuy).state, Book.OPEN);
        assertEq(rc.orderOf(1, bigSell).state, Book.OPEN);
        assertEq(rc.orderOf(1, smallBuy).state, Book.SETTLING);
        // Both debts counted in the need, then Base's repaid out of the batch's gETH inflow.
        assertGt(rc.shortfallOf(0, Asset.Base), 0);
        assertGt(rc.shortfallOf(1, Asset.Quote), 1000e6);
        assertEq(rc.deficitOf(0, Asset.Base), 0);
        assertLt(rc.deficitOf(1, Asset.Quote), 1000e6);
        assertEq(callbacks, 2);
        emit log_named_uint("(b) clearing with debts and closed entries", used);
        assertLt(used, BUDGET);
        // Pinned: this is the heaviest clearing, within a few thousand gas of its 746.5k estimate.
        assertGt(used, 735_000);
    }

    // ---------------------------------------------------------------- (c) order streak

    /// @dev A tick after four order ticks in a row first checks whether other work is waiting (six slot reads); with
    ///      none, it clears the heaviest batch with no debts: shape (a) with closed entries in the way.
    function test_worstCaseReaction_under750k_orderStreakHeaviestClearing() public {
        _h().seedPool(1000e18, 2_000_000e6, 2e18, 1_996_000e6, 998e18, 4000e6);
        _warmUp();
        _restOnBase(2, 2);

        uint256 budget = rc.MAX_STALE_PER_STEP();
        uint40 deadline = _deadline();
        _closedEntries(budget / 2);
        (uint64 bigBuy,) = _buy(0, 20_000e6, 0, 0);
        _closedEntries(1);
        _sell(1, 10e18, 0, 0);
        _closedEntries(1);
        (uint64 smallBuy,) = _buy(1, 100e6, 0.01e18, deadline);
        _closedEntries(budget / 2 - 2);
        _smallOnBase(4, 3, deadline);
        _closedEntries(50);
        _reactOrigins();
        _h().setOrderStreak(uint8(rc.MAX_ORDER_STREAK()));

        (uint256 used, uint256 callbacks) = _meteredTick();

        assertGt(rc.shortfallOf(0, Asset.Base), 0);
        assertGt(rc.shortfallOf(1, Asset.Quote), 0);
        assertEq(rc.orderOf(0, bigBuy).state, Book.OPEN);
        assertEq(rc.orderOf(1, smallBuy).state, Book.SETTLING);
        assertEq(callbacks, 2);
        emit log_named_uint("(c) order-streak check + heaviest clearing", used);
        assertLt(used, BUDGET);
    }

    // ---------------------------------------------------------------- (d) resends

    /// @dev Four refund settlements to Base, of 14 and 10 items (a tick refunds 24), are lost. They were sent a block
    ///      apart in pairs, but orders on Unichain keep every tick busy clearing until the clearing contract has had
    ///      four in a row; the next tick finds all four past their timeout and sends them again at once, rebuilt from
    ///      48 order records. Run through the whole loop: the refunds then land and everything settles.
    function test_worstCaseReaction_under750k_resendFourSettlements() public {
        _seedPool(50e18, 125_000e6, 50e18, 125_000e6);
        rc.setPaused(true);
        for (uint256 i; i < 48; ++i) {
            _buy(0, 100e6, 0, 0);
        }
        for (uint256 i; i < 4; ++i) {
            _failNextDelivery(0);
        }
        // Two refund ticks, two settlements of twelve each.
        _rounds(3);
        assertEq(dropped, 4);
        rc.setPaused(false);
        uint256 lastDue = rc.outboxOf(Outbox.SETTLE, 4).sentBlock + rc.ACK_TIMEOUT_BLOCKS();
        assertEq(rc.outboxOf(Outbox.SETTLE, 1).sentBlock + 1, rc.outboxOf(Outbox.SETTLE, 4).sentBlock);

        // Idle ticks until four blocks before the last one falls due, then one order per block on Unichain.
        while (vm.getBlockNumber() < lastDue - 5) {
            _round();
        }
        for (uint256 i; i < 4; ++i) {
            _buy(1, 100e6, 0, 0);
            _round();
        }
        _metering = true;
        _round();
        _metering = false;

        (uint256 used, uint256 callbacks) = _maxGas("resend step");
        assertEq(callbacks, 4);
        for (uint64 id = 1; id <= 4; ++id) {
            assertEq(rc.outboxOf(Outbox.SETTLE, id).attempts, 2);
        }
        emit log_named_uint("(d) resend step, 4 settlements, 48 items", used);
        assertLt(used, BUDGET);

        _pump();
        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    // ---------------------------------------------------------------- (e) LP and inventory jobs

    /// @dev Every LP and inventory job a tick can take, run through the whole loop and metered: the very first
    ///      deposit maturing (square root, locked minimum), a later one at another ratio with its excess queued, the
    ///      payout of that excess, a CCTP move and a teleport planned for trades the thin chain could not pay, the CCTP
    ///      mint absorbed, the teleport landed, and a withdrawal paid from both chains.
    function test_worstCaseReaction_under750k_heaviestOpsJob() public {
        _metering = true;
        _deposit(0, lp, 80e18, 200_000e6);
        _pump();
        address lp2 = makeAddr("lp2");
        _deposit(1, lp2, 10e18, 30_000e6);
        _pump();
        // Unichain holds a ninth of the pool. A sell there that its USDC cannot pay brings USDC over CCTP; a buy
        // there that its gETH cannot pay brings gETH by teleport.
        _sell(1, 15e18, 0, 0);
        _pump();
        _buy(1, 60_000e6, 0, 0);
        _pump();
        // casting to 'uint128' is safe because the shares are those of an 80 gETH deposit
        // forge-lint: disable-next-line(unsafe-typecast)
        _withdraw(1, lp, uint128(rc.sharesOf(lp) / 2), 0, 0);
        _pump();
        _metering = false;

        string[9] memory jobs = [
            "deposit matures",
            "LP payout sent",
            "teleportOut planned",
            "bridgeUsdcOut planned",
            "teleportIn sent",
            "absorbUsdc sent",
            "WithdrawRequested",
            "LiquidityDeposited",
            "MintAndWithdraw"
        ];
        uint256 heaviest;
        for (uint256 i; i < jobs.length; ++i) {
            (uint256 used,) = _maxGas(jobs[i]);
            assertGt(used, 0, jobs[i]);
            emit log_named_uint(string.concat("(e) ", jobs[i]), used);
            if (used > heaviest) heaviest = used;
        }
        emit log_named_uint("(e) heaviest LP or inventory job", heaviest);
        assertLt(heaviest, BUDGET);
        _assertQuietAndSound();
    }

    /// @dev Every reaction of a busy run through the whole loop (seeding, a burst on both chains, a buy that needs a
    ///      teleport, a sell that needs CCTP, a lost settlement) stays under the budget.
    function test_everyLoopReaction_under750k() public {
        _metering = true;
        _seedPool(25e18, 62_500e6, 75e18, 187_500e6);
        uint40 deadline = _deadline();
        for (uint256 i; i < 5; ++i) {
            _buy(0, 500e6, 0, 0);
            _sell(1, 0.3e18, 600e6, deadline);
        }
        _pump();
        _buy(0, 100_000e6, 0, 0);
        _pump();
        _sell(1, 60e18, 0, 0);
        _pump();
        _failNextDelivery(1);
        _buy(1, 1000e6, 0, 0);
        _pump();
        _metering = false;

        uint256 heaviest;
        string memory which;
        for (uint256 i; i < gasRows.length; ++i) {
            if (gasRows[i].gas > heaviest) {
                heaviest = gasRows[i].gas;
                which = gasRows[i].label;
            }
        }
        emit log_named_uint("reactions metered", gasRows.length);
        emit log_named_uint(string.concat("heaviest: ", which), heaviest);
        assertLt(heaviest, BUDGET);
        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    // ---------------------------------------------------------------- helpers

    function _h() internal view returns (GemelClearingHarness) {
        return GemelClearingHarness(payable(address(rc)));
    }

    function _deadline() internal view returns (uint40) {
        return uint40(vm.getBlockTimestamp() + 600);
    }

    /// @dev One tick against `LoopMeter`: the reaction's gas and the callbacks it asked for. Nothing in it may fail.
    function _meteredTick() internal returns (uint256 used, uint256 callbacks) {
        uint256 failures = clearFailures + opsFailures;
        _metering = true;
        _tickDiscarding();
        _metering = false;
        GasRow storage row = gasRows[gasRows.length - 1];
        assertEq(clearFailures + opsFailures, failures, "the step failed");
        return (row.gas, row.callbacks);
    }

    /// @dev One tick with nothing delivered: the shapes that set the books directly have hooks that hold only their
    ///      orders' inputs.
    function _tickDiscarding() internal {
        _reactOrigins();
        uint256 n = vm.getBlockNumber();
        vm.roll(n + 1);
        vm.warp(vm.getBlockTimestamp() + 1);
        _react(_cronLog(n));
        sys.drain();
    }

    /// @dev One small batch first, so the measured one is of a running pool rather than its very first batch.
    function _warmUp() internal {
        _buy(0, 100e6, 0, 0);
        _sell(1, 0.05e18, 0, 0);
        _tickDiscarding();
    }

    /// @dev Fills the resting set with crossing limit orders on Base, then ticks so the queue's head moves past
    ///      their entries, as the clearing that rested them would have.
    function _restOnBase(uint256 buys, uint256 sells) internal {
        uint40 deadline = _deadline();
        uint64[] memory ids = new uint64[](buys + sells);
        for (uint256 i; i < buys + sells; ++i) {
            (ids[i],) = i < buys ? _buy(0, 100e6, 0.01e18, deadline) : _sell(0, 0.05e18, 50e6, deadline);
        }
        _reactOrigins();
        for (uint256 i; i < ids.length; ++i) {
            _h().rest(0, ids[i]);
        }
        _tickDiscarding();
    }

    /// @dev Small crossing orders on Base, a third of them market orders.
    function _smallOnBase(uint256 buys, uint256 sells, uint40 deadline) internal {
        for (uint256 i; i < buys + sells; ++i) {
            bool market = i % 3 == 0;
            if (i < buys) _buy(0, 100e6, market ? 0 : 0.01e18, market ? 0 : deadline);
            else _sell(0, 0.05e18, market ? 0 : 50e6, market ? 0 : deadline);
        }
    }

    /// @dev `n` orders on Base that leave the queue before any clearing reaches them, as orders reclaimed on a chain
    ///      whose logs reached the clearing contract late: their entries stay behind, closed.
    function _closedEntries(uint256 n) internal {
        for (uint256 i; i < n; ++i) {
            (uint64 id,) = _buy(0, 100e6, 0, 0);
            _reactOrigins();
            IReactive.LogRecord memory l;
            l.chainId = BASE_CHAIN_ID;
            l.contractAddress = address(ch[0].hook);
            l.topic0 = uint256(IGemelHook.OrderReclaimed.selector);
            l.topic1 = id;
            l.blockNumber = vm.getBlockNumber();
            l.txHash = uint256(keccak256(abi.encode("closed", id)));
            _react(l);
        }
    }

    /// @dev What `chain` owes of `a`, written straight into the clearing contract's ledger, as an undone fill whose
    ///      inventory was already paid out leaves it.
    function _setDeficit(uint8 chain, Asset a, uint128 amount) internal {
        bytes32 slot = bytes32(DEFICIT_SLOT + chain);
        uint256 word = uint256(vm.load(address(rc), slot));
        uint256 shift = a == Asset.Base ? 0 : 128;
        word = (word & ~(uint256(type(uint128).max) << shift)) | (uint256(amount) << shift);
        vm.store(address(rc), slot, bytes32(word));
        assertEq(rc.deficitOf(chain, a), amount, "deficit slot moved");
    }
}
