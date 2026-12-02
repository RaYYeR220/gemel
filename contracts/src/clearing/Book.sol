// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @title Gemel order book
/// @notice The clearing contract's record of every order from both chains, keyed by `(chain, orderId)`.
///         Open orders wait in an arrival-ordered queue; uncrossed limit orders rest in a small set that every
///         clearing looks at again.
/// @dev Records are never deleted. A closed order keeps its key as a tombstone, so a replayed `OrderPlaced`
///      is ignored and a stale queue entry can never come back to life.
///      The queue is append-only with a head index. An order leaves it by changing state; the head skips such
///      entries lazily, so each one is passed over once. Every Open record has exactly one queue entry at or
///      after the head, which is why nothing but `add` ever moves a record into Open.
library Book {
    error BadTransition(uint8 from, uint8 to);
    error RestingFull();

    /// @notice Order states. `NONE` is the zero value of a key never seen.
    uint8 internal constant NONE = 0;
    /// @notice In the queue, waiting for a clearing.
    uint8 internal constant OPEN = 1;
    /// @notice A limit order that did not cross; reconsidered by every clearing until its deadline.
    uint8 internal constant RESTING = 2;
    /// @notice In a settlement sent to its chain, waiting for the acknowledgement.
    uint8 internal constant SETTLING = 3;
    /// @notice Closed: settled and acknowledged, or reclaimed before it was ever filled.
    uint8 internal constant DONE = 4;
    /// @notice A fill its chain refused or that the trader reclaimed, undone at the batch price.
    uint8 internal constant REVERSED = 5;

    uint256 internal constant MAX_RESTING = 16;

    /// @notice One order. Fields are ordered so the record packs into three slots: what ingest writes fills the
    ///         first two, and the settlement outcome lives alone in the third.
    /// @dev `settleId` 0 means the order never entered a settlement; settle ids start at 1.
    struct Rec {
        // slot 0
        uint128 amountIn;
        uint64 orderId;
        uint40 deadline;
        uint8 chain;
        bool isBuy;
        // slot 1
        uint128 minOut;
        uint64 arrivalBlock;
        uint40 placedAt;
        uint8 state;
        // slot 2
        uint128 amountOut;
        uint64 settleId;
    }

    struct Data {
        mapping(uint256 key => Rec) recs;
        /// @dev Queue position `p` lives at `queue[p / 3][p % 3]`: three keys per slot.
        mapping(uint256 word => uint72[3]) queue;
        uint64 head;
        uint64 tail;
        uint64 openCount;
        uint72[] resting;
    }

    /// @notice Starts the queue at position 1, so the slot holding the counters is never zero and no order
    ///         pays to create it.
    function init(Data storage b) internal {
        b.head = 1;
        b.tail = 1;
    }

    function keyOf(uint8 chain, uint64 orderId) internal pure returns (uint256) {
        return (uint256(chain) << 64) | orderId;
    }

    function get(Data storage b, uint8 chain, uint64 orderId) internal view returns (Rec storage) {
        return b.recs[keyOf(chain, orderId)];
    }

    /// @notice Records a new order as Open at the back of the queue. A key already in the book is left untouched.
    /// @return added False when the key was already known.
    function add(
        Data storage b,
        uint8 chain,
        uint64 orderId,
        bool isBuy,
        uint128 amountIn,
        uint128 minOut,
        uint40 deadline,
        uint40 placedAt,
        uint64 arrivalBlock
    ) internal returns (bool added) {
        uint256 key = keyOf(chain, orderId);
        Rec storage r = b.recs[key];
        if (r.state != NONE) return false;

        r.amountIn = amountIn;
        r.orderId = orderId;
        r.deadline = deadline;
        r.chain = chain;
        r.isBuy = isBuy;
        r.minOut = minOut;
        r.arrivalBlock = arrivalBlock;
        r.placedAt = placedAt;
        r.state = OPEN;

        uint64 pos = b.tail;
        // A key is 72 bits wide: an 8-bit chain over a 64-bit order id.
        // forge-lint: disable-next-line(unsafe-typecast)
        b.queue[pos / 3][pos % 3] = uint72(key);
        b.tail = pos + 1;
        ++b.openCount;
        return true;
    }

    /// @notice Moves a record to another state, keeping the open count and the resting set in step.
    /// @dev Open is entered only through `add`. Moving into Resting reverts when the set is full; check
    ///      `restingFull` first.
    function setState(Data storage b, uint256 key, uint8 to) internal {
        Rec storage r = b.recs[key];
        uint8 from = r.state;
        if (from == to) return;
        if (from == NONE || to <= OPEN || to > REVERSED) revert BadTransition(from, to);

        if (from == OPEN) --b.openCount;
        else if (from == RESTING) _unrest(b, key);

        if (to == RESTING) {
            if (b.resting.length == MAX_RESTING) revert RestingFull();
            // forge-lint: disable-next-line(unsafe-typecast)
            b.resting.push(uint72(key));
        }
        r.state = to;
    }

    function restingFull(Data storage b) internal view returns (bool) {
        return b.resting.length == MAX_RESTING;
    }

    /// @notice The oldest open order, dropping the stale entries in front of it.
    function front(Data storage b) internal returns (bool found, uint256 key) {
        uint64 pos;
        (pos, key, found) = _seek(b);
        if (pos != b.head) b.head = pos;
    }

    /// @notice Takes the oldest open order out of the queue and moves it to `to`.
    function popFront(Data storage b, uint8 to) internal returns (bool found, uint256 key) {
        uint64 pos;
        (pos, key, found) = _seek(b);
        if (found) {
            b.head = pos + 1;
            setState(b, key, to);
        } else if (pos != b.head) {
            b.head = pos;
        }
    }

    /// @dev First queue position at or after the head whose order is still Open, or the tail and key 0.
    function _seek(Data storage b) private view returns (uint64 pos, uint256 key, bool found) {
        uint64 tail = b.tail;
        for (pos = b.head; pos < tail; ++pos) {
            key = b.queue[pos / 3][pos % 3];
            found = b.recs[key].state == OPEN;
            if (found) return (pos, key, found);
        }
        key = 0;
    }

    /// @dev Swap-and-pop from the resting set. A Resting record is always in the set, so the key is found.
    function _unrest(Data storage b, uint256 key) private {
        uint72[] storage set = b.resting;
        uint256 last = set.length - 1;
        for (uint256 i; i <= last; ++i) {
            if (set[i] == key) {
                if (i != last) set[i] = set[last];
                set.pop();
                return;
            }
        }
    }
}
