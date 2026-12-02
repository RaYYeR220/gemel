// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// Events emitted by the clearing contract on the Reactive Network.
interface IGemelClearing {
    event OrderSeen(uint8 indexed chain, uint64 indexed orderId, uint256 originTxHash, uint256 originBlock);
    event BatchCleared(
        uint64 indexed batchId,
        uint256 priceX96,
        uint128 buyQuoteIn,
        uint128 sellBaseIn,
        int256 ammBaseDelta,
        int256 ammQuoteDelta,
        uint16 filled,
        uint16 waiting
    );
    event CallbackSent(uint8 indexed kind, uint64 indexed id, uint8 chain, uint8 attempt);
    event CallbackStuck(uint8 indexed kind, uint64 indexed id);
    event InventoryMove(uint8 indexed asset, uint8 fromChain, uint8 toChain, uint128 amount, uint64 id);
    event SharesMinted(address indexed lp, uint256 shares);
    event SharesBurned(address indexed lp, uint256 shares);
    /// reason: 1 = insufficient shares, 2 = below minimums.
    event WithdrawRejected(uint64 indexed withdrawId, uint8 reason);
    event ClearFailed(bytes reason);
    /// An order whose chain could not pay it out, after its retries, and that the clearing contract will no longer
    /// settle. Its input is still held for it on that chain: the trader takes it back with `reclaim`.
    event OrderStuck(uint8 indexed chain, uint64 indexed orderId);
}
