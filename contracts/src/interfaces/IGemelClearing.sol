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
    /// A withdraw request on `chain` was refused; nothing was burned. reason: 1 = insufficient shares, 2 = below
    /// minimums.
    event WithdrawRejected(uint8 indexed chain, uint64 indexed withdrawId, uint8 reason);
    event ClearFailed(bytes reason);
    /// A tick's work besides clearing (resends, LP payouts, inventory moves) failed and left no trace; the next
    /// tick tries again.
    event OpsFailed(bytes reason);
    /// A move of `asset` whose landing never came was written off by the owner: `amount` left the reserve. If it
    /// lands after all, it is credited back as found inventory.
    event MoveAborted(uint8 indexed asset, uint64 indexed id, uint128 amount);
    /// An LP is owed `baseAmount` gETH and `quoteAmount` USDC on `chain`: a withdrawal, or the part of a deposit the
    /// pool did not take. It is paid by the `payLp` callback with id `opId`.
    event LpPayoutQueued(uint64 indexed opId, address indexed lp, uint8 chain, uint128 baseAmount, uint128 quoteAmount);
    /// The USDC leg of LP payout `opId` was cut by `amount`: the CCTP fee of the move that brought its USDC to its
    /// chain, or the share of such a move written off; or, when bringing it would cost more than it is worth, what
    /// its chain owed it.
    event LpBridgeFeeCharged(uint64 indexed opId, uint128 amount);
    /// An undone fill took back more of `asset` than the pool held: LP payout `opId`, valued while that fill was
    /// unconfirmed, gives back `amount` of it.
    event LpPayoutClawedBack(uint64 indexed opId, uint8 asset, uint128 amount);
    /// An order whose chain could not pay it out, after its retries, and that the clearing contract will no longer
    /// settle. Its input is still held for it on that chain: the trader takes it back with `reclaim`.
    event OrderStuck(uint8 indexed chain, uint64 indexed orderId);
}
