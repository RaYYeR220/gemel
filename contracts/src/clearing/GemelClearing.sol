// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {AbstractReactive} from "@reactive/src/base/AbstractReactive.sol";

import {Asset, Fill, SkipReason} from "../GemelTypes.sol";
import {IGemelHook} from "../interfaces/IGemelHook.sol";
import {Book} from "./Book.sol";
import {ClearingEngine} from "./ClearingEngine.sol";
import {ClearingState} from "./ClearingState.sol";
import {Ledger} from "./Ledger.sol";
import {Outbox} from "./Outbox.sol";

/// @title Gemel clearing
/// @notice The reactive contract on Reactive Network that keeps the single book for the Gemel pool on Base
///         Sepolia (chain 0) and Unichain Sepolia (chain 1). It hears every hook event and every CCTP mint into a
///         hook, records each order the moment it is placed, and on each Cron1 tick clears the waiting orders of
///         both chains together at one price against one curve, then pays them out on their own chains.
/// @dev Each origin log arrives as its own reaction, in no fixed order across chains, so the book lives in
///      storage. `react` never reverts on an event from a configured hook or messenger: anything it does not
///      recognise is ignored without touching state, and the clearing itself runs in a self-call whose failure
///      is caught and reported. The clearing and refund steps live in `engine` and run on this contract's
///      storage by `delegatecall`.
contract GemelClearing is AbstractReactive, ClearingState {
    using Book for Book.Data;
    using Ledger for Ledger.Data;
    using Outbox for Outbox.Data;

    error AlreadyConfigured();
    error BadChainIndex();
    error BadChainId();
    error ZeroAddress();
    error BadBatchBlocks();
    error OnlySelf();

    event ChainConfigured(uint8 indexed chain, uint256 chainId, address hook, address tokenMessenger);
    event BatchBlocksSet(uint8 batchBlocks);
    event PausedSet(bool paused);
    /// @notice The system contract refused a Cron1 subscribe or unsubscribe; the next reaction tries again.
    event CronSyncFailed(bool subscribe, bytes reason);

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

    /// @notice Runs this contract's clearing and refund steps on its storage; see `ClearingEngine`.
    ClearingEngine public immutable engine;

    constructor(address owner_) payable ClearingState(owner_) {
        _book.init();
        _ledger.init();
        _outbox.init();
        engine = new ClearingEngine();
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

    /// @notice Pausing starts refunding every waiting and resting order, one bounded tick at a time; unpausing
    ///         resumes clearing. Cron1 follows at once, so resting orders alone are refunded too.
    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
        _syncCron();
    }

    // ---------------------------------------------------------------- reactions

    // Indexed uint64 and address topics are ABI-padded words, so narrowing them is exact; a Reactive block number
    // fits 32 bits for well over a century.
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
        if (!_book.add(chain, orderId, isBuy, amountIn, minOut, deadline, placedAt, uint32(block.number))) return;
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

    // ---------------------------------------------------------------- settlement outcomes

    /// @dev The trader reclaimed an order that is in a settlement, or whose acknowledged settlement turns out
    ///      not to have paid it. Its settlement is undone at the batch price, once: the order ends Reversed.
    function _onLateReclaim(uint8 chain, uint64 orderId) internal virtual {
        uint256 key = Book.keyOf(chain, orderId);
        Book.Rec storage r = _book.recs[key];
        uint8 state = r.state;
        if (state != Book.SETTLING && (state != Book.DONE || r.settleId == 0)) return;
        _reverse(r);
        _book.setState(key, Book.REVERSED);
    }

    /// @dev A chain applied settlement `settleId`: every item still waiting on it is done, and the outbox entry
    ///      closes. Items the chain skipped have already been handled by their `FillSkipped`. A replay, or an
    ///      acknowledgement from another chain, finds no entry and changes nothing.
    function _onSettlementApplied(uint8 chain, uint64 settleId, uint8, uint8, uint8) internal virtual {
        Outbox.Entry storage e = _outbox.get(Outbox.SETTLE, settleId);
        if (e.kind == 0 || e.chain != chain) return;
        uint256 count = e.count;
        Outbox.SettleItems storage items = _outbox.settles[settleId];
        for (uint256 i; i < count; ++i) {
            uint256 key = Book.keyOf(chain, items.orderIds[i]);
            Book.Rec storage r = _book.recs[key];
            if (r.state == Book.SETTLING && r.settleId == settleId) _book.setState(key, Book.DONE);
        }
        _outbox.close(Outbox.SETTLE, settleId);
    }

    /// @dev The chain refused one item of settlement `settleId`. Its effect on the books is undone at the batch
    ///      price, then:
    ///      - `NotPending`: the order is gone on its chain (reclaimed); it closes.
    ///      - a refund that could not be paid: closes as stuck, never retried.
    ///      - a refused fill (failed payout, too little custody, missed limit): back to the queue for the next
    ///        batch, until its `MAX_PAYOUT_FAILURES`th refusal closes it as stuck. Too little custody also
    ///        records that chain's shortfall of the asset the fill pays.
    ///      An item whose acknowledgement was handled first is closed the same way, with no retry.
    function _onFillSkipped(uint8 chain, uint64 orderId, uint64 settleId, uint8 reason) internal virtual {
        uint256 key = Book.keyOf(chain, orderId);
        Book.Rec storage r = _book.recs[key];
        if (settleId == 0 || r.settleId != settleId) return;
        uint8 state = r.state;
        if (state == Book.DONE) {
            _reverse(r);
            _close(key, chain, orderId, reason != uint8(SkipReason.NotPending));
            return;
        }
        if (state != Book.SETTLING) return;

        _reverse(r);
        uint8 flags = r.flags;
        if (reason == uint8(SkipReason.NotPending)) {
            _close(key, chain, orderId, false);
        } else if (flags & Book.REFUND != 0) {
            _close(key, chain, orderId, true);
        } else {
            if (reason == uint8(SkipReason.InsufficientCustody)) {
                _ledger.noteShortfall(chain, r.isBuy ? Ledger.BASE : Ledger.QUOTE, r.minOut);
            }
            if ((flags & Book.FAILS_MASK) / Book.FAIL_STEP + 1 >= MAX_PAYOUT_FAILURES) {
                _close(key, chain, orderId, true);
            } else {
                r.flags = flags + Book.FAIL_STEP;
                _book.reopen(key);
            }
        }
    }

    function _close(uint256 key, uint8 chain, uint64 orderId, bool stuck) internal {
        _book.setState(key, Book.REVERSED);
        if (stuck) emit OrderStuck(chain, orderId);
    }

    /// @dev Undoes what an order's settlement item did to the books. A refund moved nothing.
    function _reverse(Book.Rec storage r) internal {
        if (r.settleId == 0 || r.flags & Book.REFUND != 0) return;
        _ledger.reverseFill(r.chain, r.isBuy, r.amountIn, r.minOut);
    }

    // ---------------------------------------------------------------- handlers filled in by the LP and inventory flows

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

    // ---------------------------------------------------------------- Cron1 and clearing

    /// @dev One Cron1 tick. Paused, or after repeated clearing failures, it refunds instead of clearing.
    ///      Otherwise it clears once the oldest waiting order has waited `batchBlocks` blocks. The step runs as a
    ///      self-call, so a failure is reported and leaves no trace instead of reverting the reaction.
    // The only external calls are to this contract itself.
    // forge-lint: disable-next-item(reentrancy-no-eth, reentrancy-events)
    function _onCronTick(uint256) internal virtual {
        if (paused) {
            _refundBook(type(uint64).max);
            return;
        }
        uint64 drain = drainUntil;
        if (drain != 0) {
            _refundBook(drain);
            if (_book.head >= drain && _book.resting.length == 0) drainUntil = 0;
            return;
        }
        uint64 head = _book.head;
        (bool found, uint256 key) = _book.front(MAX_QUEUE_SCAN);
        uint256 skipped = _book.head - head;
        if (!found || skipped > MAX_STALE_PER_STEP) return;
        if (block.number < uint256(_book.recs[key].arrivalBlock) + batchBlocks) return;
        _staleBudget = MAX_STALE_PER_STEP - skipped;
        try this.clearStep() {
            if (consecutiveFailures != 0) consecutiveFailures = 0;
        } catch (bytes memory reason) {
            emit ClearFailed(reason);
            uint8 failures = consecutiveFailures + 1;
            if (failures >= MAX_CLEAR_FAILURES) {
                failures = 0;
                drainUntil = _book.tail;
            }
            consecutiveFailures = failures;
        }
    }

    // The only external call is to this contract itself; `drainUntil` is read by the caller afterwards on purpose.
    // forge-lint: disable-next-item(reentrancy-events, reentrancy-no-eth)
    function _refundBook(uint64 endPos) internal {
        _staleBudget = MAX_STALE_PER_STEP;
        try this.refundStep(endPos) {}
        catch (bytes memory reason) {
            emit ClearFailed(reason);
        }
    }

    /// @notice One clearing: takes up to `MAX_OPEN_PER_CLEAR` queued orders that arrived before this block plus
    ///         every resting order, clears them at one price, and sends each chain its settlements. Callable only
    ///         by this contract, from a Cron1 tick; see `ClearingEngine.clearStep`.
    function clearStep() external {
        _onlySelf();
        _runEngine(abi.encodeCall(ClearingEngine.clearStep, ()));
    }

    /// @notice Refunds up to `MAX_REFUNDS_PER_TICK` orders: resting ones first, then queued ones before position
    ///         `endPos`. Callable only by this contract, from a Cron1 tick.
    function refundStep(uint64 endPos) external {
        _onlySelf();
        _runEngine(abi.encodeCall(ClearingEngine.refundStep, (endPos)));
    }

    function _onlySelf() internal view {
        if (msg.sender != address(this)) revert OnlySelf();
    }

    /// @dev Runs a step of the engine on this contract's storage, passing on its revert.
    // The engine is this contract's own code, deployed by its constructor.
    // forge-lint: disable-next-item(controlled-delegatecall)
    function _runEngine(bytes memory step) internal {
        (bool ok, bytes memory reason) = address(engine).delegatecall(step);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(reason, 32), mload(reason))
            }
        }
    }

    // ---------------------------------------------------------------- Cron1 subscription

    /// @dev Whether anything needs a tick: queued orders, callbacks awaiting acknowledgement, or resting orders
    ///      to refund while paused or draining. Resting orders alone never do: they are looked at again only
    ///      when a clearing runs for other work.
    function _hasWork() internal view virtual returns (bool) {
        return _book.openCount != 0 || _outbox.live != 0 || ((paused || drainUntil != 0) && _book.resting.length != 0);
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

    /// @notice What an order's settlement pays it, while that settlement stands (the order is Settling or Done);
    ///         0 for a refund, an undone settlement or none.
    function settledOut(uint8 chain, uint64 orderId) external view returns (uint128) {
        Book.Rec storage r = _book.get(chain, orderId);
        uint8 state = r.state;
        if ((state != Book.SETTLING && state != Book.DONE) || r.settleId == 0 || r.flags & Book.REFUND != 0) {
            return 0;
        }
        return r.minOut;
    }

    /// @notice Why an order would be refunded rather than cleared if a batch ran now (`REFUND_*`).
    function refundReason(uint8 chain, uint64 orderId) external view returns (uint8) {
        Book.Rec storage r = _book.get(chain, orderId);
        return _refundReason(r.deadline, r.placedAt);
    }

    /// @notice The curve's reserves: gETH (base) and USDC (quote), across both chains.
    function reserves() external view returns (uint256 base, uint256 quote) {
        return (_ledger.reserveBase, _ledger.reserveQuote);
    }

    /// @notice The pool's inventory of asset `a` on `chain`: what the hook there holds beyond the inputs of its
    ///         pending orders, as this contract accounts it.
    function custodyOf(uint8 chain, Asset a) external view returns (uint256) {
        return _ledger.custody[chain][uint8(a)];
    }

    /// @notice Moving average of what `chain` pays out of asset `a` per batch, with 8 fractional bits. It starts
    ///         at 1 (1/256 of a raw unit).
    function demandOf(uint8 chain, Asset a) external view returns (uint256) {
        return _ledger.demand[chain][uint8(a)];
    }

    /// @notice How much of asset `a` `chain` was found missing to pay its batches.
    function shortfallOf(uint8 chain, Asset a) external view returns (uint256) {
        return _ledger.shortfall[chain][uint8(a)];
    }

    /// @notice How much of asset `a` `chain` owes: inventory it paid out that an undone fill took back. Whatever
    ///         the chain takes in next repays it first. Across both chains, custody less deficit is the reserves.
    function deficitOf(uint8 chain, Asset a) external view returns (uint256) {
        return _ledger.deficit[chain][uint8(a)];
    }

    function sharesOf(address lp) external view returns (uint256) {
        return _ledger.shares[lp];
    }

    function totalShares() external view returns (uint256) {
        return _ledger.totalShares;
    }

    /// @notice The last settle id handed out. Settle ids start at 1.
    function lastSettleId() external view returns (uint64) {
        return _outbox.nextSettleId - 1;
    }

    /// @notice Callbacks waiting for their acknowledgement.
    function outboxLive() external view returns (uint64) {
        return _outbox.live;
    }

    function outboxOf(uint8 kind, uint64 id) external view returns (Outbox.Entry memory) {
        return _outbox.get(kind, id);
    }

    /// @notice A settlement still awaiting its acknowledgement, rebuilt from storage as it would be sent again:
    ///         its chain, batch, price and the items still waiting on it. Empty once acknowledged.
    function settlementOf(uint64 settleId)
        public
        view
        returns (uint8 chain, uint64 batch, uint256 priceX96, Fill[] memory fills)
    {
        Outbox.Entry storage e = _outbox.get(Outbox.SETTLE, settleId);
        if (e.kind == 0) return (0, 0, 0, new Fill[](0));
        chain = e.chain;
        batch = e.ref;
        priceX96 = e.data;
        uint256 count = e.count;
        Outbox.SettleItems storage items = _outbox.settles[settleId];
        fills = new Fill[](count);
        uint256 n = 0;
        for (uint256 i; i < count; ++i) {
            uint64 orderId = items.orderIds[i];
            Book.Rec storage r = _book.get(chain, orderId);
            if (r.state != Book.SETTLING || r.settleId != settleId) continue;
            bool refund = r.flags & Book.REFUND != 0;
            fills[n++] = Fill(orderId, refund ? 0 : r.minOut, refund);
        }
        assembly ("memory-safe") {
            mstore(fills, n)
        }
    }
}
