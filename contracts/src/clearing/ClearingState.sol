// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {IGemelClearing} from "../interfaces/IGemelClearing.sol";
import {Book} from "./Book.sol";
import {Ledger} from "./Ledger.sol";
import {Operations} from "./Operations.sol";
import {Outbox} from "./Outbox.sol";

/// @title Gemel clearing state
/// @notice Everything the clearing contract stores, and the limits it clears within. `GemelClearing` and the
///         `ClearingEngine` it delegates its clearing step to both inherit this one layout, so the engine works on
///         the clearing contract's storage exactly as the contract itself would.
/// @dev Every state variable of the clearing contract is declared here and nowhere else.
abstract contract ClearingState is Ownable, IGemelClearing {
    /// @notice One chain's hook and the CCTP messenger that mints USDC into it.
    struct Lane {
        uint64 chainId;
        address hook;
        address messenger;
    }

    /// @dev What `react` needs to place a log, in one slot: the chain's index and its hook.
    struct Route {
        address hook;
        uint8 chain;
    }

    /// @notice Most queued orders one clearing takes. Resting orders, at most `Book.MAX_RESTING`, come on top.
    /// @dev Each order a batch fills costs its reaction about 30k gas (reading it, clearing it twice when custody
    ///      is short, and writing its settlement), so 10 + 4 keeps the heaviest clearing near 715k, under the
    ///      750k budget and the 900k cap of a reactive transaction.
    uint256 public constant MAX_OPEN_PER_CLEAR = 10;
    /// @notice Most closed queue entries a tick skips while looking for the oldest open order, so a long run of
    ///         them is passed over in several ticks.
    uint256 public constant MAX_QUEUE_SCAN = 64;
    /// @notice Most closed queue entries one clearing or refund step passes over, counting those its tick already
    ///         skipped to find the oldest open order. A tick that skipped more only skips; a step that reaches the
    ///         limit takes fewer orders and the next tick goes on. At about 3.8k gas each, this keeps closed
    ///         entries from adding more than about 15k to any clearing.
    uint256 public constant MAX_STALE_PER_STEP = 4;
    uint256 public constant MAX_ITEMS_PER_CALLBACK = Outbox.MAX_ITEMS;
    /// @notice Most orders refunded per tick while paused or after repeated clearing failures.
    uint256 public constant MAX_REFUNDS_PER_TICK = 24;
    /// @notice Clearing failures in a row after which the queue is refunded.
    uint8 public constant MAX_CLEAR_FAILURES = 3;
    /// @notice Times one order's chain may refuse its fill (a failed payout, too little custody, a limit the fill
    ///         missed) before the order is given up as stuck.
    uint256 public constant MAX_PAYOUT_FAILURES = 2;
    /// @notice The curve's fee, on the part of a batch that trades against it: 0.30%.
    uint24 public constant FEE_PIPS = 3000;
    /// @notice Longest a market order waits for a fill before it is refunded.
    uint256 public constant MARKET_MAX_WAIT = 30;
    /// @notice The hook opens `reclaim` at `max(placedAt + RECLAIM_DELAY, deadline) + RECLAIM_GRACE`. An order
    ///         is never filled within `RECLAIM_MARGIN` of that, which covers Lasna's clock trailing the origin
    ///         chains' and the time a settlement takes to land.
    uint256 public constant RECLAIM_DELAY = 300;
    uint256 public constant RECLAIM_GRACE = 120;
    uint256 public constant RECLAIM_MARGIN = 60;
    /// @notice A `settle` callback's gas limit: `SETTLE_GAS_BASE + SETTLE_GAS_PER_ITEM` per item, capped.
    uint256 public constant SETTLE_GAS_BASE = Outbox.SETTLE_GAS_BASE;
    uint256 public constant SETTLE_GAS_PER_ITEM = Outbox.SETTLE_GAS_PER_ITEM;
    uint256 public constant SETTLE_GAS_CAP = Outbox.SETTLE_GAS_CAP;

    /// @notice Why an order is refunded instead of cleared; checked in this order.
    uint8 public constant REFUND_NONE = 0;
    uint8 public constant REFUND_RECLAIM_NEAR = 1;
    uint8 public constant REFUND_EXPIRED = 2;
    uint8 public constant REFUND_STALE_MARKET = 3;

    // These share a slot with the owner, so updating one never writes a fresh slot.
    /// @notice Reactive blocks an open order waits before it can be cleared.
    uint8 public batchBlocks = 1;
    /// @notice Paused clears nothing: each tick refunds waiting and resting orders instead. Acknowledgements are
    ///         still recorded.
    bool public paused;
    /// @notice Whether this contract is subscribed to Cron1.
    bool public cronActive;
    /// @notice Clearing steps that failed in a row.
    uint8 public consecutiveFailures;
    /// @notice The last batch cleared. Batch ids start at 1.
    uint64 public batchId;

    /// @notice Chain index (0 Base Sepolia, 1 Unichain Sepolia) to its lane.
    Lane[2] public lanes;
    /// @dev Origin chain id to its route; a zero hook marks a chain that is not configured.
    mapping(uint256 chainId => Route) internal _routeOf;

    Book.Data internal _book;
    Ledger.Data internal _ledger;
    Outbox.Data internal _outbox;

    /// @notice While nonzero, ticks refund the queue up to this position (and the resting set) instead of
    ///         clearing: set after `MAX_CLEAR_FAILURES` failed clearings in a row.
    uint64 public drainUntil;
    /// @dev Set while the pool is paused because it fell into reserve debt rather than by the owner: an undone
    ///      fill that repays the debt then resumes it.
    bool internal _pausedForDebt;

    /// @dev Deposits, LP payouts and inventory moves.
    Operations.Data internal _ops;

    /// @dev Closed queue entries the step running in this transaction may still pass over: set by the tick
    ///      before it starts a step, from `MAX_STALE_PER_STEP` less what the tick itself skipped.
    uint256 internal transient _staleBudget;

    constructor(address owner_) Ownable(owner_) {}

    /// @dev The pool owes reserve debt: it stops trading and refunds every waiting and resting order.
    // The only call before it is to this contract's own linked library, which never calls back.
    // forge-lint: disable-next-item(reentrancy-events)
    function _pauseForDebt() internal {
        paused = true;
        _pausedForDebt = true;
        emit PausedSet(true);
    }

    /// @dev Why an order must be refunded now rather than cleared, if it must.
    // Deadlines and the reclaim window are the hook's own timestamps; the 60 s margin covers the clocks' drift.
    // forge-lint: disable-next-item(block-timestamp)
    function _refundReason(uint40 deadline, uint40 placedAt) internal view returns (uint8) {
        uint256 opens = uint256(placedAt) + RECLAIM_DELAY;
        if (deadline > opens) opens = deadline;
        if (block.timestamp + RECLAIM_MARGIN >= opens + RECLAIM_GRACE) return REFUND_RECLAIM_NEAR;
        if (deadline != 0) {
            if (block.timestamp >= deadline) return REFUND_EXPIRED;
        } else if (block.timestamp > uint256(placedAt) + MARKET_MAX_WAIT) {
            return REFUND_STALE_MARKET;
        }
        return REFUND_NONE;
    }
}
