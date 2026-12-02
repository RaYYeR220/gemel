// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @title Gemel ledger
/// @notice The pool's books on the clearing contract: the one curve's reserves, LP shares, and a mirror of what
///         each hook holds in custody per asset.
library Ledger {
    struct Data {
        uint256 reserveBase;
        uint256 reserveQuote;
        uint256 totalShares;
        mapping(address lp => uint256) shares;
        /// @dev Indexed `[chain][asset]`.
        uint256[2][2] custody;
    }
}
