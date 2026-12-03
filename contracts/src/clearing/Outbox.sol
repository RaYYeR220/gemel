// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Fill} from "../GemelTypes.sol";
import {Book} from "./Book.sol";

/// @title Gemel outbox
/// @notice Every callback the clearing contract sends and is still waiting to see acknowledged. An entry lives
///         from the send until its chain's acknowledgement, so a lost callback can be sent again by id. A resend
///         rebuilds the payload from what is stored here, in the order book and in the LP and inventory records;
///         payloads are never stored whole.
/// @dev A callback with no acknowledgement `ACK_TIMEOUT_BLOCKS` after it was sent goes out again, up to
///      `MAX_RESENDS` times. After that the entry is marked Stuck: it is kept, so a late acknowledgement is still
///      applied, but it is no longer counted as waiting work and is not sent again.
library Outbox {
    /// @notice Callback kinds, as carried by `CallbackSent` and `CallbackStuck`.
    uint8 internal constant SETTLE = 1;
    uint8 internal constant PAY_LP = 2;
    uint8 internal constant TELEPORT_IN = 3;
    uint8 internal constant TELEPORT_OUT = 4;
    uint8 internal constant BRIDGE_OUT = 5;
    uint8 internal constant ABSORB = 6;

    /// @notice Most items one `settle` callback carries: a whole batch, `MAX_OPEN_PER_CLEAR` (10) queued orders and
    ///         `Book.MAX_RESTING` (4) resting ones, so each chain's part of a clearing goes out in one call, where
    ///         crossing orders on that chain can pay each other. A refund step of more orders goes out in several.
    uint256 internal constant MAX_ITEMS = 14;
    /// @notice A `settle` callback's gas limit: `SETTLE_GAS_BASE + SETTLE_GAS_PER_ITEM` per item, capped.
    uint256 internal constant SETTLE_GAS_BASE = 300_000;
    uint256 internal constant SETTLE_GAS_PER_ITEM = 110_000;
    uint256 internal constant SETTLE_GAS_CAP = 3_000_000;
    /// @notice Reactive blocks to wait for an acknowledgement before a callback is sent again.
    uint256 internal constant ACK_TIMEOUT_BLOCKS = 10;
    /// @notice Times a callback is sent again before it is given up as Stuck.
    uint256 internal constant MAX_RESENDS = 3;
    /// @notice `Entry.attempts` flag of an entry given up as Stuck; the low bits still count its sends.
    uint8 internal constant STUCK = 0x80;

    /// @notice One callback awaiting its acknowledgement, in one slot. `kind` 0 marks an empty entry.
    /// @dev `ref` and `data` carry what a resend needs beyond the stored state: for a settlement, its batch id
    ///      and that batch's `priceX96`; for a teleport or a CCTP burn, the amount in `data` (and the burn's
    ///      `maxFee` in `ref`). A settlement's price is display only: each item pays the amount stored with its
    ///      order, never an amount derived from the price. So a price over 128 bits (above 2^32 raw quote units per
    ///      raw base unit) is stored as the largest that fits rather than given a slot of its own.
    struct Entry {
        uint8 kind;
        uint8 chain;
        uint8 attempts;
        uint8 count;
        uint32 sentBlock;
        uint64 ref;
        uint128 data;
    }

    /// @notice The orders of one settlement, in the order they were sent, all on the settlement's chain. What
    ///         each item pays is in its order's record (`Book.Rec.minOut` for a fill; a refund returns the input).
    struct SettleItems {
        uint64[MAX_ITEMS] orderIds;
    }

    struct Data {
        mapping(uint256 key => Entry) entries;
        mapping(uint64 settleId => SettleItems) settles;
        /// @dev Per settlement acknowledged before all of its skips were seen: the skips still to come. It counts
        ///      as open until they have all undone their fills.
        mapping(uint64 settleId => uint256) skipsPending;
        /// @dev Entries waiting for an acknowledgement; Stuck entries are not counted.
        uint64 live;
        /// @dev The id the next settlement gets; settle ids start at 1. It keeps the slot it shares with `live`
        ///      from ever being zero, so no send pays to create it.
        uint64 nextSettleId;
        /// @dev Every settlement below this id is acknowledged or Stuck, so the resend scan starts here.
        uint64 settleHead;
        /// @dev No entry is due for a resend before this block; 0 when none was ever sent.
        uint32 resendAt;
        /// @dev Ticks in a row that went to the order flow (clearing, refunds, queue skips). It lives here
        ///      because every clearing that sends a settlement writes this slot anyway.
        uint8 orderStreak;
        /// @dev Settlements closed, counted modulo 2^24. Every settlement id issued is sent, so with
        ///      `nextSettleId` it gives how many are still open (`settlesOpen`) without the clearing writing a thing.
        uint24 settlesClosed;
    }

    function init(Data storage o) internal {
        o.nextSettleId = 1;
        o.settleHead = 1;
    }

    function keyOf(uint8 kind, uint64 id) internal pure returns (uint256) {
        return (uint256(kind) << 64) | id;
    }

    /// @notice Records a callback just sent for the first time.
    function open(Data storage o, uint8 kind, uint64 id, uint8 chain, uint8 count, uint64 ref, uint256 data) internal {
        o.entries[keyOf(kind, id)] = Entry({
            kind: kind,
            chain: chain,
            attempts: 1,
            count: count,
            sentBlock: _now(),
            ref: ref,
            // casting to 'uint128' is safe because the value is capped first
            // forge-lint: disable-next-line(unsafe-typecast)
            data: data > type(uint128).max ? type(uint128).max : uint128(data)
        });
        ++o.live;
        _dueBy(o, _now() + ACK_TIMEOUT_BLOCKS);
    }

    /// @notice Drops an entry once its acknowledgement has arrived, Stuck or not.
    /// @return closed False when there was no such entry, as for a replayed acknowledgement.
    function close(Data storage o, uint8 kind, uint64 id) internal returns (bool closed) {
        Entry storage e = o.entries[keyOf(kind, id)];
        if (e.kind == 0) return false;
        bool stuck = e.attempts & STUCK != 0;
        delete o.entries[keyOf(kind, id)];
        if (!stuck) --o.live;
        if (kind == SETTLE) {
            unchecked {
                ++o.settlesClosed;
            }
        }
        return true;
    }

    /// @notice Closes settlement `id` on its acknowledgement. If `unseen` of its items were skipped by its chain
    ///         and their skips have not been handled yet, it still counts as open until `skipSeen` has seen them
    ///         all: their fills are undone only then, and no LP may leave in between.
    /// @dev There is no other way out: should a skip never be handled and its trader never reclaim the order, the
    ///      settlement counts as open for good, and LP exits and deposits wait (trading goes on, the LP hold coming
    ///      back now and then). Reactive delivers every log of a transaction, so this takes a lost reaction.
    function closeSettle(Data storage o, uint64 id, uint256 unseen) internal {
        if (unseen == 0) {
            close(o, SETTLE, id);
            return;
        }
        uint256 key = keyOf(SETTLE, id);
        bool stuck = o.entries[key].attempts & STUCK != 0;
        delete o.entries[key];
        if (!stuck) --o.live;
        o.skipsPending[id] = unseen;
    }

    /// @notice One skip of settlement `id` that arrived after its acknowledgement has undone its fill.
    function skipSeen(Data storage o, uint64 id) internal {
        uint256 n = o.skipsPending[id];
        if (n == 0) return;
        o.skipsPending[id] = n - 1;
        if (n == 1) {
            unchecked {
                ++o.settlesClosed;
            }
        }
    }

    /// @notice Settlements sent and not yet closed, Stuck ones included: while any is open, a fill may still be
    ///         undone. Fewer than 2^24 are ever open at once, so the count modulo 2^24 is the count.
    function settlesOpen(Data storage o) internal view returns (uint256) {
        unchecked {
            // casting to 'uint24' is safe because the difference is taken modulo 2^24 on purpose
            // forge-lint: disable-next-line(unsafe-typecast)
            return uint24(uint24(o.nextSettleId - 1) - o.settlesClosed);
        }
    }

    function get(Data storage o, uint8 kind, uint64 id) internal view returns (Entry storage) {
        return o.entries[keyOf(kind, id)];
    }

    /// @notice An entry still waiting for its acknowledgement and still being sent: present and not Stuck.
    function isLive(Entry storage e) internal view returns (bool) {
        return e.kind != 0 && e.attempts & STUCK == 0;
    }

    /// @notice Records one more send of a live entry. The resend scan that sends it sets `resendAt` itself.
    /// @return attempt The number of sends so far, this one included.
    function resent(Entry storage e) internal returns (uint8 attempt) {
        attempt = e.attempts + 1;
        e.attempts = attempt;
        e.sentBlock = _now();
    }

    /// @notice Gives a live entry up: it stays for a late acknowledgement but no longer counts as waiting work.
    function markStuck(Data storage o, Entry storage e) internal {
        e.attempts |= STUCK;
        --o.live;
    }

    /// @notice Lowers the block before which no entry is due, to `due` if that is earlier.
    function _dueBy(Data storage o, uint256 due) private {
        uint32 prev = o.resendAt;
        // A Reactive block number fits 32 bits for well over a century.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (prev == 0 || due < prev) o.resendAt = uint32(due);
    }

    function _now() private view returns (uint32) {
        // A Reactive block number fits 32 bits for well over a century.
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint32(block.number);
    }

    /// @notice The gas limit of a `settle` callback carrying `items` items.
    function settleGas(uint256 items) internal pure returns (uint64) {
        uint256 gasLimit = SETTLE_GAS_BASE + SETTLE_GAS_PER_ITEM * items;
        // casting to 'uint64' is safe because the limit is capped at 3,000,000
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint64(gasLimit > SETTLE_GAS_CAP ? SETTLE_GAS_CAP : gasLimit);
    }

    /// @notice A settlement still awaiting its acknowledgement, rebuilt from storage as it would be sent again:
    ///         its chain, batch, price and the items still waiting on it. Empty once acknowledged.
    function settlement(Data storage o, Book.Data storage b, uint64 settleId)
        internal
        view
        returns (uint8 chain, uint64 batch, uint256 priceX96, Fill[] memory fills)
    {
        Entry storage e = get(o, SETTLE, settleId);
        if (e.kind == 0) return (0, 0, 0, new Fill[](0));
        chain = e.chain;
        batch = e.ref;
        priceX96 = e.data;
        uint256 count = e.count;
        SettleItems storage items = o.settles[settleId];
        fills = new Fill[](count);
        uint256 n = 0;
        for (uint256 i; i < count; ++i) {
            uint64 orderId = items.orderIds[i];
            Book.Rec storage r = b.recs[Book.keyOf(chain, orderId)];
            if (r.state != Book.SETTLING || r.settleId != settleId) continue;
            bool refund = r.flags & Book.REFUND != 0;
            fills[n++] = Fill(orderId, refund ? 0 : r.minOut, refund);
        }
        assembly ("memory-safe") {
            mstore(fills, n)
        }
    }
}
