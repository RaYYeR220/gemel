// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {GemelClearing} from "../../src/clearing/GemelClearing.sol";
import {Book} from "../../src/clearing/Book.sol";

/// @notice GemelClearing with test-only access to its order book, standing in for the clearing step.
contract GemelClearingHarness is GemelClearing {
    using Book for Book.Data;

    constructor(address owner_) payable GemelClearing(owner_) {}

    /// @notice Takes the oldest open order into a settlement, as the clearing step will.
    function popOpen() external returns (bool found, uint256 key) {
        return _book.popFront(Book.SETTLING);
    }

    /// @notice Parks an open order in the resting set, as the clearing step does with an uncrossed limit order.
    function rest(uint8 chain, uint64 orderId) external {
        _book.setState(Book.keyOf(chain, orderId), Book.RESTING);
    }

    function restingKeys() external view returns (uint72[] memory) {
        return _book.resting;
    }
}
