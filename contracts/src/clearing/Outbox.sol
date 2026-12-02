// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @title Gemel outbox
/// @notice Every callback the clearing contract sends and is still waiting to see acknowledged. An entry lives
///         from the send until its chain's acknowledgement, so a lost callback can be sent again by id. A resend
///         rebuilds the payload from what is stored here and in the order book; payloads are never stored whole.
library Outbox {
    /// @notice Callback kinds, as carried by `CallbackSent` and `CallbackStuck`.
    uint8 internal constant SETTLE = 1;
    uint8 internal constant PAY_LP = 2;
    uint8 internal constant TELEPORT_IN = 3;
    uint8 internal constant TELEPORT_OUT = 4;
    uint8 internal constant BRIDGE_OUT = 5;
    uint8 internal constant ABSORB = 6;

    /// @notice Most items one `settle` callback carries.
    uint256 internal constant MAX_ITEMS = 12;

    /// @notice One callback awaiting its acknowledgement, in one slot. `kind` 0 marks an empty entry.
    /// @dev `ref` and `data` carry what a resend needs beyond the stored state: for a settlement, its batch id
    ///      and that batch's `priceX96`. A price is display data for the hooks; one that does not fit 128 bits
    ///      (over 2^32 raw quote units per raw base unit) is stored as the largest that does.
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
        /// @dev Entries waiting for an acknowledgement.
        uint64 live;
        /// @dev The id the next settlement gets; settle ids start at 1. It keeps the slot it shares with `live`
        ///      from ever being zero, so no send pays to create it.
        uint64 nextSettleId;
    }

    function init(Data storage o) internal {
        o.nextSettleId = 1;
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
            // A Reactive block number fits 32 bits for well over a century.
            // forge-lint: disable-next-line(unsafe-typecast)
            sentBlock: uint32(block.number),
            ref: ref,
            // casting to 'uint128' is safe because the value is capped first
            // forge-lint: disable-next-line(unsafe-typecast)
            data: data > type(uint128).max ? type(uint128).max : uint128(data)
        });
        ++o.live;
    }

    /// @notice Drops an entry once its acknowledgement has arrived.
    /// @return closed False when there was no such entry, as for a replayed acknowledgement.
    function close(Data storage o, uint8 kind, uint64 id) internal returns (bool closed) {
        uint256 key = keyOf(kind, id);
        if (o.entries[key].kind == 0) return false;
        delete o.entries[key];
        --o.live;
        return true;
    }

    function get(Data storage o, uint8 kind, uint64 id) internal view returns (Entry storage) {
        return o.entries[keyOf(kind, id)];
    }
}
