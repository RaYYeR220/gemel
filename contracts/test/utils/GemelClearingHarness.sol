// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Asset} from "../../src/GemelTypes.sol";
import {GemelClearing} from "../../src/clearing/GemelClearing.sol";
import {Book} from "../../src/clearing/Book.sol";
import {Outbox} from "../../src/clearing/Outbox.sol";

/// @notice GemelClearing with test-only access to its order book and ledger.
contract GemelClearingHarness is GemelClearing {
    using Book for Book.Data;

    constructor(address owner_) payable GemelClearing(owner_) {}

    /// @notice Sets the pool as a run of deposits would: reserves and each chain's inventory. Keep the inventory
    ///         adding up to the reserves.
    function seedPool(uint128 rb, uint128 rq, uint128 base0, uint128 quote0, uint128 base1, uint128 quote1) external {
        _ledger.reserveBase = rb;
        _ledger.reserveQuote = rq;
        _ledger.custody[0] = [base0, quote0];
        _ledger.custody[1] = [base1, quote1];
        _ops.seeded = 3;
    }

    /// @notice Takes the oldest open order into Settling, outside any settlement.
    function popOpen() external returns (bool found, uint256 key) {
        return _book.popFront(Book.SETTLING, type(uint256).max);
    }

    /// @notice Parks an open order in the resting set, as the clearing step does with an uncrossed limit order.
    /// @dev Unlike the clearing step, this leaves the order's queue entry in place; it is skipped as stale.
    function rest(uint8 chain, uint64 orderId) external {
        _book.setState(Book.keyOf(chain, orderId), Book.RESTING);
    }

    /// @notice Moves an order through the book's transition table directly.
    function setState(uint8 chain, uint64 orderId, uint8 to) external {
        _book.setState(Book.keyOf(chain, orderId), to);
    }

    function restingKeys() external view returns (uint72[] memory) {
        return _book.resting;
    }

    function queueBounds() external view returns (uint64 head, uint64 tail) {
        return (_book.head, _book.tail);
    }

    /// @notice Sets a chain's payout average for an asset, as a run of batches would.
    function setDemand(uint8 chain, Asset a, uint128 value) external {
        _ledger.demand[chain][uint8(a)] = value;
    }

    /// @notice Sets how many ticks in a row the order flow has had.
    function setOrderStreak(uint8 streak) external {
        _outbox.orderStreak = streak;
    }

    /// @notice Sets the bridge fee parameters directly, bypassing the owner setter's checks.
    function forceBridgeFee(uint16 bps, uint32 flat) external {
        _ops.bridgeFeeBps = bps;
        _ops.bridgeFeeFlat = flat;
    }

    /// @notice Sets what `chain` owes of asset `a`, as an undone fill would leave it.
    function setDeficit(uint8 chain, Asset a, uint128 value) external {
        _ledger.deficit[chain][uint8(a)] = value;
    }

    /// @notice Records that `chain` was found short of asset `a`, as a batch that could not pay would.
    function setShortfall(uint8 chain, Asset a, uint128 value) external {
        _ledger.shortfall[chain][uint8(a)] = value;
    }

    /// @notice Sets what the pool owes of asset `a` beyond its reserve, as an undone fill would leave it.
    function setReserveDebt(Asset a, uint128 value) external {
        _ledger.reserveDebt[uint8(a)] = value;
    }

    /// @notice Moves `n` of `from`'s LP shares to `to`, as if `to` had deposited them.
    function moveShares(address from, address to, uint256 n) external {
        _ledger.shares[from] -= n;
        _ledger.shares[to] += n;
    }

    /// @notice Settlements not yet closed, Stuck ones included.
    function settlesOpen() external view returns (uint256) {
        return Outbox.settlesOpen(_outbox);
    }
}
