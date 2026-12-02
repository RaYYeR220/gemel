// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @title Gemel order book
/// @notice The clearing contract's record of every order from both chains, keyed by `(chain, orderId)`.
///         Open orders wait in an arrival-ordered queue; uncrossed limit orders rest in a small set that every
///         clearing looks at again.
/// @dev Records are never deleted. A closed order keeps its key as a tombstone, so a replayed `OrderPlaced`
///      is ignored and a stale queue entry can never come back to life.
///      The queue is append-only with a head index. Every Open record has exactly one queue entry at or after
///      the head. An order leaves Open by changing state, and the head skips such entries lazily, so each one
///      is passed over once. A clearing takes orders off the front (`take`); each one it takes either leaves
///      Open or goes to the back of the queue again (`requeue`). Moving a Resting or Settling order back to
///      Open appends a fresh entry, which is safe because such an order's old entry is already behind the head.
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
    /// @notice Closed, with its settlement undone at the batch price (or never applied): its chain refused the
    ///         item or the trader reclaimed the order first.
    uint8 internal constant REVERSED = 5;

    /// @notice Most limit orders resting at once. Every clearing reconsiders all of them, so this and
    ///         `GemelClearing.MAX_OPEN_PER_CLEAR` together bound the largest batch, and with it the gas of the
    ///         reaction that clears it.
    uint256 internal constant MAX_RESTING = 4;

    /// @notice `flags`: the order's current settlement item is a refund of its input, not a fill.
    uint8 internal constant REFUND = 1;
    /// @notice `flags`: fills of this order that its chain refused, counted in bits 1–2.
    uint8 internal constant FAIL_STEP = 2;
    uint8 internal constant FAILS_MASK = 6;

    /// @dev Allowed moves as a bitmap over `from * 8 + to`.
    uint256 private constant ALLOWED = (1 << (OPEN * 8 + RESTING)) | (1 << (OPEN * 8 + SETTLING))
        | (1 << (OPEN * 8 + DONE)) | (1 << (RESTING * 8 + SETTLING)) | (1 << (RESTING * 8 + DONE))
        | (1 << (RESTING * 8 + OPEN)) | (1 << (SETTLING * 8 + DONE)) | (1 << (SETTLING * 8 + REVERSED))
        | (1 << (SETTLING * 8 + OPEN)) | (1 << (SETTLING * 8 + RESTING)) | (1 << (DONE * 8 + REVERSED));

    /// @notice One order, in two slots: the first holds what the order is, the second where it stands.
    /// @dev `settleId` 0 means the order is in no settlement; settle ids start at 1.
    ///      `minOut` is the least this contract will fill the order for. It starts as the trader's own limit.
    ///      When a settlement fills the order, it becomes that fill's `amountOut`, which is never below the
    ///      limit: that is what the settlement pays, what undoing it takes back, and, should the order's chain
    ///      refuse the fill, the floor for its retry. A refund leaves it alone.
    struct Rec {
        // slot 0
        uint128 amountIn;
        uint64 orderId;
        uint40 deadline;
        uint8 chain;
        bool isBuy;
        // slot 1
        uint128 minOut;
        uint32 arrivalBlock;
        uint40 placedAt;
        uint8 state;
        uint32 settleId;
        uint8 flags;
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
        uint32 arrivalBlock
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

        _append(b, key);
        ++b.openCount;
        return true;
    }

    /// @notice Moves a record to another state, keeping the open count, the queue and the resting set in step.
    /// @dev The move is checked against the transition table before anything else, so a move to the state the
    ///      record is already in, to `NONE` or out of range reverts. Moving into Resting reverts when the set is
    ///      full; check `restingFull` first. Moving into Open appends a queue entry.
    // Its reverts guard against a move no flow makes; a clearing step that hit one fails as a whole and is reported.
    // forge-lint: disable-next-item(require-revert-in-loop)
    function setState(Data storage b, uint256 key, uint8 to) internal {
        Rec storage r = b.recs[key];
        uint8 from = r.state;
        if (to > REVERSED || (ALLOWED >> (uint256(from) * 8 + to)) & 1 == 0) revert BadTransition(from, to);

        if (from == OPEN) --b.openCount;
        else if (from == RESTING) _unrest(b, key);

        if (to == RESTING) {
            if (b.resting.length == MAX_RESTING) revert RestingFull();
            // forge-lint: disable-next-line(unsafe-typecast)
            b.resting.push(uint72(key));
        } else if (to == OPEN) {
            _append(b, key);
            ++b.openCount;
        }
        r.state = to;
    }

    /// @notice Puts an Open or Resting order into settlement `settleId`: as a fill paying `amountOut`, or as a
    ///         refund of its input.
    /// @dev The same move as `setState(key, SETTLING)`, writing the order's second slot once.
    // forge-lint: disable-next-item(require-revert-in-loop)
    function enterSettlement(Data storage b, uint256 key, uint32 settleId, bool refund, uint128 amountOut) internal {
        Rec storage r = b.recs[key];
        uint8 from = r.state;
        if (from == OPEN) --b.openCount;
        else if (from == RESTING) _unrest(b, key);
        else revert BadTransition(from, SETTLING);
        uint8 flags = r.flags;
        r.state = SETTLING;
        r.settleId = settleId;
        if (refund) {
            r.flags = flags | REFUND;
        } else {
            r.flags = flags & ~REFUND;
            r.minOut = amountOut;
        }
    }

    /// @notice Sends an order whose settlement item was refused back to the queue for another try, at no less
    ///         than the fill it was refused. It leaves that settlement for good: a late echo of it no longer
    ///         matches the order.
    function reopen(Data storage b, uint256 key) internal {
        setState(b, key, OPEN);
        Rec storage r = b.recs[key];
        r.settleId = 0;
        r.flags &= ~REFUND;
    }

    function restingFull(Data storage b) internal view returns (bool) {
        return b.resting.length == MAX_RESTING;
    }

    /// @notice The oldest open order, dropping at most `maxScan` stale entries in front of it.
    /// @return found False when the queue is empty, or when the scan stopped first; the next call goes on.
    function front(Data storage b, uint256 maxScan) internal returns (bool found, uint256 key) {
        uint64 pos;
        (pos, key, found) = _seek(b, maxScan);
        if (pos != b.head) b.head = pos;
    }

    /// @notice Takes the oldest open order out of the queue and moves it to `to`.
    function popFront(Data storage b, uint8 to, uint256 maxScan) internal returns (bool found, uint256 key) {
        uint64 pos;
        (pos, key, found) = _seek(b, maxScan);
        if (found) {
            b.head = pos + 1;
            setState(b, key, to);
        } else if (pos != b.head) {
            b.head = pos;
        }
    }

    /// @notice Takes up to `maxTake` open orders off the front of the queue, oldest first, passing over at most
    ///         `maxStale` closed entries and nothing at or past position `endPos`. It stops at the first open order
    ///         that arrived in block `arrivedBefore` or later, and at a closed entry beyond its budget, which the
    ///         next call passes over instead.
    /// @dev A taken order is still Open but has no queue entry: the caller must move it out of Open or `requeue`
    ///      it before its step ends.
    function take(Data storage b, uint256 maxTake, uint256 maxStale, uint64 endPos, uint32 arrivedBefore)
        internal
        returns (uint256[] memory keys)
    {
        keys = new uint256[](maxTake);
        uint256 n = 0;
        uint256 stale = 0;
        uint64 pos = b.head;
        uint64 end = b.tail;
        if (endPos < end) end = endPos;
        for (; pos < end && n < maxTake; ++pos) {
            uint256 key = b.queue[pos / 3][pos % 3];
            Rec storage r = b.recs[key];
            if (r.state == OPEN) {
                if (r.arrivalBlock >= arrivedBefore) break;
                keys[n++] = key;
            } else {
                if (stale == maxStale) break;
                ++stale;
            }
        }
        if (pos != b.head) b.head = pos;
        assembly ("memory-safe") {
            mstore(keys, n)
        }
    }

    /// @notice Sends a taken, still-Open order to the back of the queue.
    function requeue(Data storage b, uint256 key) internal {
        _append(b, key);
    }

    function _append(Data storage b, uint256 key) private {
        uint64 pos = b.tail;
        // A key is 72 bits wide: an 8-bit chain over a 64-bit order id.
        // forge-lint: disable-next-line(unsafe-typecast)
        b.queue[pos / 3][pos % 3] = uint72(key);
        b.tail = pos + 1;
    }

    /// @dev First queue position at or after the head whose order is still Open, looking at no more than
    ///      `maxScan` entries. Returns the position where it stopped and key 0 when there is none.
    function _seek(Data storage b, uint256 maxScan) private view returns (uint64 pos, uint256 key, bool found) {
        uint64 end = b.tail;
        pos = b.head;
        // casting to 'uint64' is safe because maxScan is below end - pos here
        // forge-lint: disable-next-line(unsafe-typecast)
        if (end - pos > maxScan) end = pos + uint64(maxScan);
        for (; pos < end; ++pos) {
            key = b.queue[pos / 3][pos % 3];
            found = b.recs[key].state == OPEN;
            if (found) return (pos, key, found);
        }
        key = 0;
    }

    /// @dev Swap-and-pop from the resting set, searching from the back. A Resting record is always in the set.
    function _unrest(Data storage b, uint256 key) private {
        uint72[] storage set = b.resting;
        uint256 last = set.length - 1;
        for (uint256 i = last + 1; i != 0;) {
            --i;
            if (set[i] == key) {
                if (i != last) set[i] = set[last];
                set.pop();
                return;
            }
        }
    }
}
