// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Fill} from "../GemelTypes.sol";

/// Hook-side events (consumed by the clearing contract) and callback entrypoints.
/// The first argument of every callback is the clearing contract address injected by Reactive.
interface IGemelHook {
    event OrderPlaced(
        uint64 indexed orderId,
        address indexed recipient,
        bool isBuy,
        uint128 amountIn,
        uint128 minOut,
        uint40 deadline,
        uint40 placedAt
    );
    event OrderReclaimed(uint64 indexed orderId);
    event SettlementApplied(uint64 indexed settleId, uint8 filled, uint8 refunded, uint8 skipped);
    event FillSkipped(uint64 indexed orderId, uint64 indexed settleId, uint8 reason);
    event LiquidityDeposited(uint64 indexed depositId, address indexed lp, uint128 baseAmount, uint128 quoteAmount);
    event WithdrawRequested(
        uint64 indexed withdrawId, address indexed lp, uint128 shares, uint128 minBase, uint128 minQuote
    );
    event LpPaid(uint64 indexed opId, address indexed lp, uint128 baseAmount, uint128 quoteAmount);
    event TeleportedOut(uint64 indexed teleportId, uint128 amount);
    event TeleportedIn(uint64 indexed teleportId, uint128 amount);
    event UsdcBridgedOut(uint64 indexed bridgeId, uint128 amount);
    event UsdcAbsorbed(uint64 indexed bridgeId, uint128 amount);

    function settle(address rc, uint64 settleId, uint64 batchId, uint256 priceX96, Fill[] calldata fills) external;
    function payLp(address rc, uint64 opId, address lp, uint128 baseAmount, uint128 quoteAmount) external;
    function teleportOut(address rc, uint64 teleportId, uint128 amount) external;
    function teleportIn(address rc, uint64 teleportId, uint128 amount) external;
    function bridgeUsdcOut(address rc, uint64 bridgeId, uint128 amount, uint128 maxFee) external;
    function absorbUsdc(address rc, uint64 bridgeId) external;
}
