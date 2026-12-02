// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {AbstractReactive} from "@reactive/src/base/AbstractReactive.sol";

import {Asset} from "../GemelTypes.sol";
import {IGemelClearing} from "../interfaces/IGemelClearing.sol";
import {IGemelHook} from "../interfaces/IGemelHook.sol";
import {Book} from "./Book.sol";
import {Ledger} from "./Ledger.sol";

/// @title Gemel clearing
/// @notice The reactive contract on Reactive Network that keeps the single book for the Gemel pool on Base
///         Sepolia (chain 0) and Unichain Sepolia (chain 1). It hears every hook event and every CCTP mint into a
///         hook, records each order the moment it is placed, and keeps Cron1 running only while there is work.
/// @dev Each origin log arrives as its own reaction, in no fixed order across chains, so the book lives in
///      storage. `react` never reverts on an event from a configured hook or messenger: anything it does not
///      recognise is ignored without touching state.
contract GemelClearing is AbstractReactive, Ownable, IGemelClearing {
    using Book for Book.Data;

    error AlreadyConfigured();
    error BadChainIndex();
    error BadChainId();
    error ZeroAddress();
    error BadBatchBlocks();

    event ChainConfigured(uint8 indexed chain, uint256 chainId, address hook, address tokenMessenger);
    event BatchBlocksSet(uint8 batchBlocks);
    event PausedSet(bool paused);
    /// @notice The system contract refused a Cron1 subscribe or unsubscribe; the next reaction tries again.
    event CronSyncFailed(bool subscribe, bytes reason);

    /// @notice One chain's hook and the CCTP messenger that mints USDC into it.
    struct Lane {
        uint64 chainId;
        address hook;
        address messenger;
    }

    /// @dev What `react` needs to place a log, in one slot: the chain's index and its hook.
    struct Route {
        address hook;
        uint8 chain;
    }

    /// @notice Reactive Network's clock contract and its every-block tick.
    address public constant CRON = 0x0000000000000000000000000000000000fffFfF;
    uint256 public constant CRON1_TOPIC = 0xf02d6ea5c22a71cffe930a4523fcb4f129be6c804db50e4202fb4e0b07ccb514;
    /// @notice CCTP v2 `MintAndWithdraw(address indexed mintRecipient, uint256 amount, address indexed mintToken,
    ///         uint256 feeCollected)`.
    uint256 public constant MINT_AND_WITHDRAW_TOPIC =
        0x50c55e915134d457debfa58eb6f4342956f8b0616d51a89a3659360178e1ab63;
    uint8 public constant MAX_BATCH_BLOCKS = 10;

    uint256 internal constant ORDER_PLACED = uint256(IGemelHook.OrderPlaced.selector);
    uint256 internal constant ORDER_RECLAIMED = uint256(IGemelHook.OrderReclaimed.selector);
    uint256 internal constant SETTLEMENT_APPLIED = uint256(IGemelHook.SettlementApplied.selector);
    uint256 internal constant FILL_SKIPPED = uint256(IGemelHook.FillSkipped.selector);
    uint256 internal constant LIQUIDITY_DEPOSITED = uint256(IGemelHook.LiquidityDeposited.selector);
    uint256 internal constant WITHDRAW_REQUESTED = uint256(IGemelHook.WithdrawRequested.selector);
    uint256 internal constant LP_PAID = uint256(IGemelHook.LpPaid.selector);
    uint256 internal constant LP_PAY_FAILED = uint256(IGemelHook.LpPayFailed.selector);
    uint256 internal constant TELEPORTED_OUT = uint256(IGemelHook.TeleportedOut.selector);
    uint256 internal constant TELEPORTED_IN = uint256(IGemelHook.TeleportedIn.selector);
    uint256 internal constant TELEPORT_FAILED = uint256(IGemelHook.TeleportFailed.selector);
    uint256 internal constant USDC_BRIDGED_OUT = uint256(IGemelHook.UsdcBridgedOut.selector);
    uint256 internal constant USDC_ABSORBED = uint256(IGemelHook.UsdcAbsorbed.selector);
    uint256 internal constant BRIDGE_FAILED = uint256(IGemelHook.BridgeFailed.selector);

    /// @dev ABI size of `OrderPlaced` data: isBuy, amountIn, minOut, deadline, placedAt.
    uint256 internal constant ORDER_PLACED_DATA = 160;

    // These three share a slot with the owner, so flipping one never writes a fresh slot.
    /// @notice Reactive blocks an open order waits before it can be cleared.
    uint8 public batchBlocks = 1;
    /// @notice Paused stops new batches; orders and acknowledgements are still recorded.
    bool public paused;
    /// @notice Whether this contract is subscribed to Cron1.
    bool public cronActive;

    /// @notice Chain index (0 Base Sepolia, 1 Unichain Sepolia) to its lane.
    Lane[2] public lanes;
    /// @dev Origin chain id to its route; a zero hook marks a chain that is not configured.
    mapping(uint256 chainId => Route) internal _routeOf;

    Book.Data internal _book;
    /// @dev Written by the clearing step and the LP flows.
    // forge-lint: disable-next-line(uninitialized-state)
    Ledger.Data internal _ledger;

    constructor(address owner_) payable Ownable(owner_) {
        _book.init();
    }

    // ---------------------------------------------------------------- owner

    // The only external calls here go to the Reactive system contract; `chainId` is range-checked before its cast.
    // forge-lint: disable-start(calls-loop, reentrancy-events, unsafe-typecast)
    /// @notice Binds chain `idx` to its hook and CCTP messenger and subscribes to all of the hook's events and to
    ///         USDC mints into it. Each index is configured once.
    function configureChain(uint8 idx, uint256 chainId, address hook, address tokenMessenger) external onlyOwner {
        if (idx > 1) revert BadChainIndex();
        if (lanes[idx].hook != address(0)) revert AlreadyConfigured();
        if (chainId == 0 || chainId > type(uint64).max || _routeOf[chainId].hook != address(0)) revert BadChainId();
        if (hook == address(0) || tokenMessenger == address(0)) revert ZeroAddress();

        lanes[idx] = Lane(uint64(chainId), hook, tokenMessenger);
        _routeOf[chainId] = Route(hook, idx);

        uint256[14] memory topics = [
            ORDER_PLACED,
            ORDER_RECLAIMED,
            SETTLEMENT_APPLIED,
            FILL_SKIPPED,
            LIQUIDITY_DEPOSITED,
            WITHDRAW_REQUESTED,
            LP_PAID,
            LP_PAY_FAILED,
            TELEPORTED_OUT,
            TELEPORTED_IN,
            TELEPORT_FAILED,
            USDC_BRIDGED_OUT,
            USDC_ABSORBED,
            BRIDGE_FAILED
        ];
        for (uint256 i; i < topics.length; ++i) {
            SYSTEM.subscribe(chainId, hook, topics[i], REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        }
        SYSTEM.subscribe(
            chainId, tokenMessenger, MINT_AND_WITHDRAW_TOPIC, uint256(uint160(hook)), REACTIVE_IGNORE, REACTIVE_IGNORE
        );
        emit ChainConfigured(idx, chainId, hook, tokenMessenger);
    }
    // forge-lint: disable-end(calls-loop, reentrancy-events, unsafe-typecast)

    function setBatchBlocks(uint8 n) external onlyOwner {
        if (n == 0 || n > MAX_BATCH_BLOCKS) revert BadBatchBlocks();
        batchBlocks = n;
        emit BatchBlocksSet(n);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }

    // ---------------------------------------------------------------- reactions

    // Indexed uint64 and address topics are ABI-padded words, so narrowing them is exact; a Reactive block number
    // fits 64 bits.
    // forge-lint: disable-start(unsafe-typecast)
    /// @notice Entry point for every subscribed log: hook events, CCTP mints into a hook, and Cron1 ticks.
    function react(LogRecord calldata log) external onlySystem {
        address source = log.contractAddress;
        if (source == CRON) {
            if (log.chainId != block.chainid || log.topic0 != CRON1_TOPIC) return;
            _onCronTick(log.topic1);
        } else {
            Route memory route = _routeOf[log.chainId];
            if (route.hook == address(0)) return;
            uint8 chain = route.chain;
            if (source == route.hook) {
                if (!_routeHookEvent(chain, log)) return;
            } else if (
                log.topic0 == MINT_AND_WITHDRAW_TOPIC && log.topic1 == uint256(uint160(route.hook))
                    && source == lanes[chain].messenger
            ) {
                (uint256 amount, uint256 feeCollected) = abi.decode(log.data, (uint256, uint256));
                _onUsdcMinted(chain, address(uint160(log.topic2)), amount, feeCollected);
            } else {
                return;
            }
        }
        _syncCron();
    }

    /// @dev Decodes a hook event and hands it to its handler. False for a topic the hook does not emit.
    function _routeHookEvent(uint8 chain, LogRecord calldata log) internal returns (bool) {
        uint256 topic = log.topic0;
        uint64 id = uint64(log.topic1);
        if (topic == ORDER_PLACED) {
            _onOrderPlaced(chain, log);
        } else if (topic == ORDER_RECLAIMED) {
            _onOrderReclaimed(chain, id);
        } else if (topic == SETTLEMENT_APPLIED) {
            (uint8 filled, uint8 refunded, uint8 skipped) = abi.decode(log.data, (uint8, uint8, uint8));
            _onSettlementApplied(chain, id, filled, refunded, skipped);
        } else if (topic == FILL_SKIPPED) {
            _onFillSkipped(chain, id, uint64(log.topic2), abi.decode(log.data, (uint8)));
        } else if (topic == LIQUIDITY_DEPOSITED) {
            (uint128 baseAmount, uint128 quoteAmount) = abi.decode(log.data, (uint128, uint128));
            _onLiquidityDeposited(chain, id, address(uint160(log.topic2)), baseAmount, quoteAmount);
        } else if (topic == WITHDRAW_REQUESTED) {
            (uint128 shares, uint128 minBase, uint128 minQuote) = abi.decode(log.data, (uint128, uint128, uint128));
            _onWithdrawRequested(chain, id, address(uint160(log.topic2)), shares, minBase, minQuote);
        } else if (topic == LP_PAID) {
            (uint128 baseAmount, uint128 quoteAmount) = abi.decode(log.data, (uint128, uint128));
            _onLpPaid(chain, id, address(uint160(log.topic2)), baseAmount, quoteAmount);
        } else if (topic == LP_PAY_FAILED) {
            _onLpPayFailed(chain, id);
        } else if (topic == TELEPORTED_OUT) {
            _onTeleportedOut(chain, id, abi.decode(log.data, (uint128)));
        } else if (topic == TELEPORTED_IN) {
            _onTeleportedIn(chain, id, abi.decode(log.data, (uint128)));
        } else if (topic == TELEPORT_FAILED) {
            _onTeleportFailed(chain, id, abi.decode(log.data, (uint8)));
        } else if (topic == USDC_BRIDGED_OUT) {
            _onUsdcBridgedOut(chain, id, abi.decode(log.data, (uint128)));
        } else if (topic == USDC_ABSORBED) {
            _onUsdcAbsorbed(chain, id, abi.decode(log.data, (uint128)));
        } else if (topic == BRIDGE_FAILED) {
            _onBridgeFailed(chain, id, abi.decode(log.data, (uint8)));
        } else {
            return false;
        }
        return true;
    }

    /// @dev Records the order as Open with this Reactive block as its arrival. A key already in the book (a
    ///      replay) is ignored. `orderId` is topic1 and the recipient topic2; the hook pays the recipient itself.
    function _onOrderPlaced(uint8 chain, LogRecord calldata log) internal virtual {
        if (log.data.length != ORDER_PLACED_DATA) return;
        (bool isBuy, uint128 amountIn, uint128 minOut, uint40 deadline, uint40 placedAt) =
            abi.decode(log.data, (bool, uint128, uint128, uint40, uint40));
        uint64 orderId = uint64(log.topic1);
        if (!_book.add(chain, orderId, isBuy, amountIn, minOut, deadline, placedAt, uint64(block.number))) return;
        emit OrderSeen(chain, orderId, log.txHash, log.blockNumber);
    }

    // forge-lint: disable-end(unsafe-typecast)

    /// @dev An order reclaimed before it was filled simply leaves the book. One already in a settlement goes to
    ///      `_onLateReclaim`. Unknown keys and orders already closed without a fill are ignored.
    function _onOrderReclaimed(uint8 chain, uint64 orderId) internal virtual {
        uint256 key = Book.keyOf(chain, orderId);
        Book.Rec storage r = _book.recs[key];
        uint8 state = r.state;
        if (state == Book.OPEN || state == Book.RESTING) {
            _book.setState(key, Book.DONE);
        } else if (state == Book.SETTLING || (state == Book.DONE && r.settleId != 0)) {
            _onLateReclaim(chain, orderId);
        }
    }

    // ---------------------------------------------------------------- handlers filled in by clearing and ops

    /// @dev The trader reclaimed an order that is already in a settlement.
    function _onLateReclaim(uint8 chain, uint64 orderId) internal virtual {}

    function _onSettlementApplied(uint8 chain, uint64 settleId, uint8 filled, uint8 refunded, uint8 skipped)
        internal
        virtual {}

    function _onFillSkipped(uint8 chain, uint64 orderId, uint64 settleId, uint8 reason) internal virtual {}

    function _onLiquidityDeposited(uint8 chain, uint64 depositId, address lp, uint128 baseAmount, uint128 quoteAmount)
        internal
        virtual {}

    function _onWithdrawRequested(
        uint8 chain,
        uint64 withdrawId,
        address lp,
        uint128 shares,
        uint128 minBase,
        uint128 minQuote
    ) internal virtual {}

    function _onLpPaid(uint8 chain, uint64 opId, address lp, uint128 baseAmount, uint128 quoteAmount)
        internal
        virtual {}

    function _onLpPayFailed(uint8 chain, uint64 opId) internal virtual {}

    function _onTeleportedOut(uint8 chain, uint64 teleportId, uint128 amount) internal virtual {}

    function _onTeleportedIn(uint8 chain, uint64 teleportId, uint128 amount) internal virtual {}

    function _onTeleportFailed(uint8 chain, uint64 teleportId, uint8 reason) internal virtual {}

    function _onUsdcBridgedOut(uint8 chain, uint64 bridgeId, uint128 amount) internal virtual {}

    function _onUsdcAbsorbed(uint8 chain, uint64 bridgeId, uint128 amount) internal virtual {}

    function _onBridgeFailed(uint8 chain, uint64 bridgeId, uint8 reason) internal virtual {}

    /// @dev CCTP minted `amount` USDC (net of `feeCollected`) to this chain's hook.
    function _onUsdcMinted(uint8 chain, address mintToken, uint256 amount, uint256 feeCollected) internal virtual {}

    /// @dev One Cron1 tick; `blockNumber` is the Reactive block that emitted it.
    function _onCronTick(uint256 blockNumber) internal virtual {}

    // ---------------------------------------------------------------- Cron1

    /// @dev Whether anything needs a tick. Resting orders never do: they are looked at again only when a
    ///      clearing runs for other work.
    function _hasWork() internal view virtual returns (bool) {
        return _book.openCount != 0;
    }

    /// @dev Runs at the end of every reaction: subscribes to Cron1 when work appears and unsubscribes in the
    ///      reaction that finds none. A refusal from the system contract leaves the flag as it was, so the next
    ///      reaction retries instead of this one reverting.
    // The system contract never calls back into this one.
    // forge-lint: disable-next-item(reentrancy-no-eth, reentrancy-events)
    function _syncCron() internal {
        bool work = _hasWork();
        if (work == cronActive) return;
        if (work) {
            try SYSTEM.subscribe(block.chainid, CRON, CRON1_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE) {
                cronActive = true;
            } catch (bytes memory reason) {
                emit CronSyncFailed(true, reason);
            }
        } else {
            try SYSTEM.unsubscribe(
                block.chainid, CRON, CRON1_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE
            ) {
                cronActive = false;
            } catch (bytes memory reason) {
                emit CronSyncFailed(false, reason);
            }
        }
    }

    // ---------------------------------------------------------------- views

    /// @notice Orders waiting in the queue.
    function openCount() external view returns (uint256) {
        return _book.openCount;
    }

    /// @notice Limit orders resting until they cross or expire.
    function restingCount() external view returns (uint256) {
        return _book.resting.length;
    }

    /// @notice The book's record of an order; `state` is `Book.NONE` for an order never seen.
    function orderOf(uint8 chain, uint64 orderId) external view returns (Book.Rec memory) {
        return _book.get(chain, orderId);
    }

    /// @notice The curve's reserves: gETH (base) and USDC (quote), across both chains.
    function reserves() external view returns (uint256 base, uint256 quote) {
        return (_ledger.reserveBase, _ledger.reserveQuote);
    }

    /// @notice What the hook on `chain` holds of asset `a`, as this contract accounts it.
    function custodyOf(uint8 chain, Asset a) external view returns (uint256) {
        return _ledger.custody[chain][uint8(a)];
    }

    function sharesOf(address lp) external view returns (uint256) {
        return _ledger.shares[lp];
    }

    function totalShares() external view returns (uint256) {
        return _ledger.totalShares;
    }
}
