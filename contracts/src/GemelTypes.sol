// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

// Chain indices used across the hook and the clearing contract.
uint8 constant BASE_SEPOLIA = 0;
uint8 constant UNICHAIN_SEPOLIA = 1;

// Smallest nonzero leg of an LP deposit, and the smallest LP exit unless it redeems a whole balance: 0.001 gETH and
// 1 USDC. The hook refuses smaller deposits; the clearing contract refuses smaller exits.
uint256 constant MIN_LP_BASE = 1e15;
uint256 constant MIN_LP_QUOTE = 1e6;

/// The two sides of the pool: base is gETH, quote is USDC.
enum Asset {
    Base,
    Quote
}

/// Outcome of one order in a settlement. `refund` means the input is returned, not filled.
struct Fill {
    uint64 orderId;
    uint128 amountOut;
    bool refund;
}

/// Why a fill was skipped during settlement.
enum SkipReason {
    NotPending,
    BelowMinOut,
    InsufficientCustody,
    PayoutFailed
}

/// Why an inventory move (gETH teleport or CCTP burn) was aborted; `None` marks a move that went through.
/// Carried as `uint8` in `TeleportFailed` / `BridgeFailed`.
enum MoveFailure {
    None,
    InsufficientCustody,
    NoRemoteHook,
    MessengerReverted
}
