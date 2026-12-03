// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {AbstractReactive} from "@reactive/src/base/AbstractReactive.sol";

import {Asset, Fill, SkipReason} from "../GemelTypes.sol";
import {IGemelHook} from "../interfaces/IGemelHook.sol";
import {Book} from "./Book.sol";
import {ClearingEngine} from "./ClearingEngine.sol";
import {ClearingState} from "./ClearingState.sol";
import {Ledger} from "./Ledger.sol";
import {LpOps} from "./LpOps.sol";
import {Operations} from "./Operations.sol";
import {Outbox} from "./Outbox.sol";

/// @title Gemel clearing
/// @notice The reactive contract on Reactive Network that keeps the single book for the Gemel pool on Base
///         Sepolia (chain 0) and Unichain Sepolia (chain 1). It hears every hook event and every CCTP mint into a
///         hook, records each order the moment it is placed, and on each Cron1 tick clears the waiting orders of
///         both chains together at one price against one curve, then pays them out on their own chains.
///         Between batches the same ticks resend lost callbacks, mint LP shares and pay LPs out, and move
///         inventory to the chain that needs it, so one pool's liquidity serves both chains.
/// @dev Each origin log arrives as its own reaction, in no fixed order across chains, so the book lives in
///      storage. `react` never reverts on an event from a configured hook or messenger: anything it does not
///      recognise is ignored without touching state, and the clearing and the other tick work each run in a
///      self-call whose failure is caught and reported. The clearing and refund steps live in `engine` and run on
///      this contract's storage by `delegatecall`; LP and inventory work lives in the linked library `Operations`.
///      A tick does one heavy job at most: clearing (or refunds) when a batch is due, else resends, else one LP
///      or inventory step.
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
    error BadBridgeFee();
    error MoveInProgress();
    error ReserveInDebt();
    error ReserveEmpty();

    event ChainConfigured(uint8 indexed chain, uint256 chainId, address hook, address tokenMessenger);
    event BatchBlocksSet(uint8 batchBlocks);
    event BridgeFeeSet(uint16 bps, uint32 flat);
    event UsdcSet(uint8 indexed chain, address usdc);
    event ShortfallCleared(uint8 indexed chain, Asset asset);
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
    /// @notice A callback with no acknowledgement this many Reactive blocks after it was sent goes out again, at
    ///         most `MAX_RESENDS` times; then it is given up as Stuck.
    uint256 public constant ACK_TIMEOUT_BLOCKS = Outbox.ACK_TIMEOUT_BLOCKS;
    uint256 public constant MAX_RESENDS = Outbox.MAX_RESENDS;
    /// @notice Reactive blocks a deposit, or a gETH burn, waits before it is acted on.
    uint256 public constant MATURITY_BLOCKS = Operations.MATURITY_BLOCKS;
    /// @notice Shares of the first deposit locked for good.
    uint256 public constant MINIMUM_LIQUIDITY = Operations.MINIMUM_LIQUIDITY;
    /// @notice Gas limit of `payLp`, `teleportOut`, `teleportIn` and `absorbUsdc`, and of `bridgeUsdcOut`.
    uint64 public constant CALLBACK_GAS_LIMIT = Operations.CALLBACK_GAS_LIMIT;
    uint64 public constant BRIDGE_GAS_LIMIT = Operations.BRIDGE_GAS_LIMIT;
    /// @notice Reactive blocks before a move the sending chain refused is planned again.
    uint256 public constant MOVE_RETRY_BLOCKS = Operations.MOVE_RETRY_BLOCKS;
    /// @notice Ticks in a row the order flow may take while other work waits. A batch stays due on every tick
    ///         while orders wait for inventory, so without this the move they wait for would never be sent.
    uint8 public constant MAX_ORDER_STREAK = 4;
    /// @notice Longest the order flow keeps yielding for one LP hold: a settlement's whole resend budget.
    uint256 public constant LP_HOLD_BLOCKS = LpOps.HOLD_BLOCKS;
    /// @notice Highest proportional part of the CCTP `maxFee`: 1%.
    uint16 public constant MAX_BRIDGE_FEE_BPS = 100;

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
        Operations.init(_ops);
        engine = new ClearingEngine();
    }

    // ---------------------------------------------------------------- owner

    // The only external calls here go to the Reactive system contract; `chainId` is range-checked before its cast.
    // forge-lint: disable-start(reentrancy-events, unsafe-typecast)
    /// @notice Binds chain `idx` to its hook and CCTP messenger and subscribes to all of the hook's events and to
    ///         USDC mints into it. Each index is configured once.
    function configureChain(uint8 idx, uint256 chainId, address hook, address tokenMessenger) external onlyOwner {
        if (idx > 1) revert BadChainIndex();
        if (lanes[idx].hook != address(0)) revert AlreadyConfigured();
        if (chainId == 0 || chainId > type(uint64).max || _routeOf[chainId].hook != address(0)) revert BadChainId();
        if (hook == address(0) || tokenMessenger == address(0)) revert ZeroAddress();

        lanes[idx] = Lane(uint64(chainId), hook, tokenMessenger);
        _routeOf[chainId] = Route(hook, idx);
        Operations.subscribeLane(chainId, hook, tokenMessenger);
        emit ChainConfigured(idx, chainId, hook, tokenMessenger);
    }
    // forge-lint: disable-end(reentrancy-events, unsafe-typecast)

    function setBatchBlocks(uint8 n) external onlyOwner {
        if (n == 0 || n > MAX_BATCH_BLOCKS) revert BadBatchBlocks();
        batchBlocks = n;
        emit BatchBlocksSet(n);
    }

    /// @notice Pausing starts refunding every waiting and resting order, one bounded tick at a time; unpausing
    ///         resumes clearing. Cron1 follows at once, so resting orders alone are refunded too.
    ///         The pool pauses itself when it falls into reserve debt. An undone fill that repays it resumes it, as
    ///         the pool is then whole at the prices it had. Otherwise it cannot be unpaused while it owes any, nor
    ///         while a reserve is empty with shares out, for nothing could clear.
    ///         To bring back a pool in debt, the owner deposits from the owner's address, on the chain that owes:
    ///         while the pool is in debt or a reserve is empty, those deposits mint no shares, repay the debt first
    ///         and leave the rest in the reserve. The pool prices from its reserves alone, so the owner must deposit
    ///         the debt plus whatever puts the reserves back at the market ratio before unpausing; at any other
    ///         ratio, trading would move the difference from the LPs to arbitrageurs. Like every deposit, that gift
    ///         matures only once no settlement is open: a Stuck one must be sent again (`retryStuck`) or its orders
    ///         reclaimed first. The owner's own `setPaused(true)` on a pool the debt paused turns that pause into
    ///         the owner's, which an undone fill repaying the debt no longer lifts.
    ///         A reserve taken to exactly 0 without any debt leaves the pool unpaused but unable to clear (a zero
    ///         reserve prices nothing): orders wait or rest until their own limits refund them, and the owner's
    ///         gift restores it as above.
    function setPaused(bool p) external onlyOwner {
        if (!p) {
            if (_ledger.indebted()) revert ReserveInDebt();
            if (_ledger.totalShares != 0 && (_ledger.reserveBase == 0 || _ledger.reserveQuote == 0)) {
                revert ReserveEmpty();
            }
        }
        paused = p;
        _pausedForDebt = false;
        emit PausedSet(p);
        _syncCron();
    }

    // ---- Owner powers, all bounded:
    // - setBridgeFee: what a USDC move offers CCTP; refused while one is under way, whose fee is fixed anyway.
    // - setUsdc: once per chain; nothing else can change which token a mint must be.
    // - retryStuck: sends a Stuck callback again exactly as it was; hooks act once per id, so nothing is paid twice.
    // - abortMove: writes a move that never landed off the reserve. Until a late landing is credited back, the
    //   reserve is lower by that amount.
    // - clearShortfall: inventory-policy bookkeeping only; no funds move.
    // - reserve debt: the pool pauses itself; deposits from the owner's address then repay the debt (no shares,
    //   any excess goes to the reserve; also while a reserve is empty), and unpausing is refused while any debt is
    //   left or a reserve is empty. The owner restores the market ratio before unpausing; see `setPaused`.

    /// @notice The CCTP `maxFee` offered when moving USDC: `amount * bps / 10_000 + flat`. Circle's forwarder keeps
    ///         all of it, so it is what a move costs the pool. Each move keeps the fee it was planned with; a change
    ///         is refused while a USDC move is under way.
    function setBridgeFee(uint16 bps, uint32 flat) external onlyOwner {
        if (bps > MAX_BRIDGE_FEE_BPS) revert BadBridgeFee();
        if (_ops.moves[uint8(Asset.Quote)].phase != Operations.MOVE_NONE) revert MoveInProgress();
        _ops.bridgeFeeBps = bps;
        _ops.bridgeFeeFlat = flat;
        emit BridgeFeeSet(bps, flat);
    }

    /// @notice Sends a callback given up as Stuck once more, unchanged, for instance after its hook's debt with
    ///         the callback proxy was paid. Its acknowledgement is applied as usual.
    function retryStuck(uint8 kind, uint64 id) external onlyOwner {
        Operations.retry(_ops, _outbox, _book, lanes, kind, id);
    }

    /// @notice The USDC that chain `idx`'s CCTP messenger mints into its hook. Set once per chain, never changed;
    ///         until both are set, no USDC moves between the chains and CCTP mints are ignored.
    function setUsdc(uint8 idx, address usdc) external onlyOwner {
        if (idx > 1) revert BadChainIndex();
        if (usdc == address(0)) revert ZeroAddress();
        emit UsdcSet(idx, usdc);
        Operations.setUsdc(_ops, idx, usdc);
        _syncCron();
    }

    /// @notice Writes off the move of asset `a` whose landing never came: the reserve drops by its in-flight
    ///         amount until a late landing, if any, is credited back. See `Operations.abort`.
    function abortMove(Asset a) external onlyOwner {
        Operations.abort(_ops, _ledger, _outbox, uint8(a));
        _syncCron();
    }

    /// @notice Forgets what `chain` was found short of asset `a`, for a need that is gone. It only steers the
    ///         inventory policy; batches still short record it again.
    function clearShortfall(uint8 chain, Asset a) external onlyOwner {
        if (chain > 1) revert BadChainIndex();
        _ledger.shortfall[chain][uint8(a)] = 0;
        emit ShortfallCleared(chain, a);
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
        if (state == Book.SETTLING) Operations.retireSettlement(_outbox, _book, r.settleId);
        else _outbox.skipSeen(r.settleId);
    }

    /// @dev A chain applied settlement `settleId`: every item still waiting on it is done, and the outbox entry
    ///      closes. Items the chain skipped have normally been handled by their `FillSkipped` already; should this
    ///      acknowledgement come first, the items it did not pay are marked done with the rest, and the settlement
    ///      still counts as open until their skips (or their traders' reclaims) have undone them, so no LP leaves
    ///      in between. A replay, or an acknowledgement from another chain, finds no entry and changes nothing.
    function _onSettlementApplied(uint8 chain, uint64 settleId, uint8 filled, uint8 refunded, uint8) internal virtual {
        Operations.settlementApplied(_outbox, _book, chain, settleId, uint256(filled) + refunded);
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
            _outbox.skipSeen(settleId);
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

    // The only call before it is to this contract's own linked library, which never calls back.
    // forge-lint: disable-next-item(reentrancy-events)
    function _close(uint256 key, uint8 chain, uint64 orderId, bool stuck) internal {
        _book.setState(key, Book.REVERSED);
        if (stuck) emit OrderStuck(chain, orderId);
    }

    /// @dev Undoes what an order's settlement item did to the books. A refund moved nothing. No LP has left since
    ///      the fill: withdrawals are valued only while no settlement is open. If the pool now owes reserve debt it
    ///      pauses; if this repays the debt another undone fill made, it resumes.
    // The only call before it is to this contract's own linked library, which never calls back.
    // forge-lint: disable-next-item(reentrancy-events)
    function _reverse(Book.Rec storage r) internal {
        if (r.settleId == 0 || r.flags & Book.REFUND != 0) return;
        if (Operations.undoFill(_ledger, r.chain, r.isBuy, r.amountIn, r.minOut)) {
            if (!paused) _pauseForDebt();
        } else if (_pausedForDebt && _ledger.reserveBase != 0 && _ledger.reserveQuote != 0) {
            // An undone fill repaid what another took: the pool is whole again, at the prices it had.
            paused = false;
            _pausedForDebt = false;
            emit PausedSet(false);
        }
    }

    // ---------------------------------------------------------------- LP and inventory events

    function _onLiquidityDeposited(uint8 chain, uint64 depositId, address lp, uint128 baseAmount, uint128 quoteAmount)
        internal
        virtual
    {
        LpOps.onDeposited(_ops, chain, depositId, lp, baseAmount, quoteAmount);
    }

    function _onWithdrawRequested(
        uint8 chain,
        uint64 withdrawId,
        address lp,
        uint128 shares,
        uint128 minBase,
        uint128 minQuote
    ) internal virtual {
        LpOps.onWithdrawRequested(_ops, _ledger, _outbox, chain, withdrawId, lp, shares, minBase, minQuote);
    }

    function _onLpPaid(uint8 chain, uint64 opId, address, uint128, uint128) internal virtual {
        LpOps.onLpPaid(_ops, _outbox, chain, opId);
    }

    /// @dev The hook keeps a payout it could not make open under its id, so the same `payLp` is simply sent again
    ///      when its timeout comes. A new id could pay the LP twice.
    function _onLpPayFailed(uint8 chain, uint64 opId) internal virtual {}

    /// @dev The burn is exactly the amount sent: the hook burns all of it or refuses.
    function _onTeleportedOut(uint8 chain, uint64 teleportId, uint128) internal virtual {
        Operations.onTeleportedOut(_ops, _outbox, chain, teleportId);
    }

    function _onTeleportedIn(uint8 chain, uint64 teleportId, uint128 amount) internal virtual {
        Operations.onTeleportedIn(_ops, _ledger, _outbox, chain, teleportId, amount);
    }

    function _onTeleportFailed(uint8 chain, uint64 teleportId, uint8) internal virtual {
        Operations.onTeleportFailed(_ops, _ledger, _outbox, chain, teleportId);
    }

    /// @dev The burn is exactly the amount sent: the hook burns all of it or refuses.
    function _onUsdcBridgedOut(uint8 chain, uint64 bridgeId, uint128) internal virtual {
        Operations.onUsdcBridgedOut(_ops, _ledger, _outbox, chain, bridgeId);
    }

    function _onUsdcAbsorbed(uint8 chain, uint64 bridgeId, uint128 amount) internal virtual {
        Operations.onUsdcAbsorbed(_ops, _ledger, _outbox, chain, bridgeId, amount);
    }

    function _onBridgeFailed(uint8 chain, uint64 bridgeId, uint8) internal virtual {
        Operations.onBridgeFailed(_ops, _ledger, _outbox, chain, bridgeId);
    }

    /// @dev CCTP minted `amount` of `mintToken` (net of `feeCollected`) to this chain's hook.
    function _onUsdcMinted(uint8 chain, address mintToken, uint256 amount, uint256 feeCollected) internal virtual {
        Operations.onUsdcMinted(_ops, chain, mintToken, amount, feeCollected);
    }

    // ---------------------------------------------------------------- Cron1 and clearing

    /// @dev One Cron1 tick, one heavy job at most. The order flow comes first: a clearing once the oldest waiting
    ///      order has waited `batchBlocks` blocks, or refunds while paused or after repeated clearing failures.
    ///      Otherwise the tick resends callbacks past their timeout, or else takes one LP or inventory step. After
    ///      `MAX_ORDER_STREAK` order ticks in a row, a tick that finds other work likely does that instead, and the
    ///      batch clears one block later. Every job runs as a self-call, so a failure is reported and leaves no trace
    ///      instead of reverting the reaction.
    // The only external calls are to this contract itself.
    // forge-lint: disable-next-item(reentrancy-no-eth, reentrancy-events)
    function _onCronTick(uint256) internal virtual {
        uint8 streak = _outbox.orderStreak;
        if ((streak < MAX_ORDER_STREAK || !_otherWorkLikely()) && _orderTick()) {
            if (streak < MAX_ORDER_STREAK) _outbox.orderStreak = streak + 1;
            return;
        }
        // While an LP step waits for the open settlements, the order flow keeps yielding until they drain.
        uint8 next = LpOps.holdForLp(_ops, _ledger, _outbox) ? MAX_ORDER_STREAK : 0;
        if (streak != next) _outbox.orderStreak = next;
        try this.workStep() {}
        catch (bytes memory reason) {
            emit OpsFailed(reason);
        }
    }

    /// @dev The order flow's job for this tick, if it has one: passing a long run of closed queue entries, a refund
    ///      step while paused or draining, or a clearing that is due.
    /// @return ran Whether the tick was spent on the order flow.
    // The only external calls are to this contract itself; `drainUntil` is read afterwards on purpose.
    // forge-lint: disable-next-item(reentrancy-no-eth, reentrancy-events)
    function _orderTick() internal returns (bool ran) {
        uint64 drain = drainUntil;
        bool refunding = paused || drain != 0;
        uint64 head = _book.head;
        (bool found, uint256 key) = _book.front(MAX_QUEUE_SCAN);
        uint256 skipped = _book.head - head;
        // A long run of closed entries takes the tick on its own, so neither a clearing nor a refund step ever
        // pays to pass more than `MAX_STALE_PER_STEP` of them.
        if (skipped > MAX_STALE_PER_STEP) return true;
        if (refunding) {
            uint64 endPos = paused ? type(uint64).max : drain;
            if (_book.resting.length == 0 && !(found && _book.head < endPos)) {
                if (drain != 0) drainUntil = 0;
                return false;
            }
            _staleBudget = MAX_STALE_PER_STEP - skipped;
            try this.refundStep(endPos) {}
            catch (bytes memory reason) {
                emit ClearFailed(reason);
            }
            if (drain != 0 && _book.head >= drain && _book.resting.length == 0) drainUntil = 0;
            return true;
        }
        if (!found || block.number < uint256(_book.recs[key].arrivalBlock) + batchBlocks) return false;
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
        return true;
    }

    /// @dev Whether work besides the order flow is likely waiting: a callback due for a resend, a deposit, a
    ///      withdraw request, a queued LP payout or a step of a move, or a chain short of or owing an asset. Six slot
    ///      reads, some of which the clearing makes anyway, so it can be checked before a clearing.
    ///      It errs on the side of yes. A tick that yields on it may find nothing it can do yet: a move already
    ///      under way while the shortfall it answers is recorded again, a deposit not yet matured, a payout waiting
    ///      on a move, a withdraw request behind a settlement still open. That tick is spent and its batch clears
    ///      one block later; with orders due on every tick this happens at most once every `MAX_ORDER_STREAK + 1`
    ///      ticks.
    function _otherWorkLikely() internal view returns (bool) {
        if (_outbox.live != 0 && block.number >= _outbox.resendAt) return true;
        if (Operations.waiting(_ops)) return true;
        for (uint256 c; c < 2; ++c) {
            uint128[2] storage short = _ledger.shortfall[c];
            uint128[2] storage owed = _ledger.deficit[c];
            if (short[0] | short[1] | owed[0] | owed[1] != 0) return true;
        }
        return false;
    }

    /// @notice One tick's work besides the order flow: the callbacks due for a resend, or else one LP or inventory
    ///         step. Callable only by this contract, from a Cron1 tick; see `Operations.work`.
    function workStep() external {
        _onlySelf();
        Operations.work(_ops, _ledger, _outbox, _book, lanes, owner());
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

    /// @dev Whether anything needs a tick: queued orders, callbacks awaiting acknowledgement (Stuck ones are not),
    ///      resting orders to refund while paused or draining, a step of a move, a deposit no open settlement holds
    ///      back, a withdraw request neither an open settlement nor reserve debt holds back, or an LP payout a tick
    ///      can move on. Resting
    ///      orders alone never do: they are looked at again only when a clearing runs for other work. Nor does a
    ///      payout that waits on a move already under way, or a withdraw request behind a Stuck settlement or a
    ///      debt: whatever changes that arrives in a reaction, which checks again. A pool in debt, once its orders
    ///      are refunded, rests.
    function _hasWork() internal view virtual returns (bool) {
        return _book.openCount != 0 || _outbox.live != 0 || ((paused || drainUntil != 0) && _book.resting.length != 0)
            || _ops.wake != 0
            || (_outbox.settlesOpen() == 0
                && (_ops.depositHead != _ops.depositTail || (_ops.exitHead != _ops.exitTail && !_ledger.indebted())))
            || (_ops.lpQueued != 0 && Operations.payoutsCanMove(_ops, _ledger));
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

    /// @notice What the pool owes beyond its reserves, per asset: nonzero only after an undone fill needed more than
    ///         a reserve held. While either is, the pool is paused.
    function reserveDebt() external view returns (uint256 base, uint256 quote) {
        uint128[2] storage owed = _ledger.reserveDebt;
        return (owed[0], owed[1]);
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

    /// @notice A deposit by its chain and the hook's deposit id: pending until it matures, then matured.
    function depositOf(uint8 chain, uint64 depositId) external view returns (Operations.Deposit memory) {
        return _ops.deposits[(uint256(chain) << 64) | depositId];
    }

    /// @notice An LP payout by its `payLp` id.
    function lpPayoutOf(uint64 opId) external view returns (Operations.LpOp memory) {
        return _ops.lpOps[opId];
    }

    /// @notice The first payout a withdraw request became: the one on the asked chain if that chain pays any of
    ///         it, else the one on the other chain. A part paid on the other chain besides one on the asked chain
    ///         is the next id. `type(uint64).max` if it was rejected, `type(uint64).max - 1` while it waits (for
    ///         the open settlements to close, or for a reserve debt to be repaid), 0 if never seen.
    ///         The part on the other chain is paid to the same address there. An LP whose address is a contract
    ///         it does not control on both chains (a Safe deployed on one, say) should withdraw only as much as the
    ///         asked chain holds; see `custodyOf`.
    function withdrawalOf(uint8 chain, uint64 withdrawId) external view returns (uint64) {
        return _ops.withdrawals[(uint256(chain) << 64) | withdrawId];
    }

    /// @notice The move of asset `a` in progress, if any.
    function moveOf(Asset a) external view returns (Operations.Move memory) {
        return _ops.moves[uint8(a)];
    }

    /// @notice Inventory of asset `a` burned on one chain and not yet credited on the other. Across the chains,
    ///         custody less deficit plus this equals the reserve.
    function inFlightOf(Asset a) external view returns (uint256) {
        return Operations.inFlight(_ops, uint8(a));
    }

    /// @notice The CCTP `maxFee` offered when moving USDC: `amount * bps / 10_000 + flat`.
    function bridgeFee() external view returns (uint16 bps, uint32 flat) {
        return (_ops.bridgeFeeBps, _ops.bridgeFeeFlat);
    }

    /// @notice The USDC chain `idx`'s CCTP messenger mints; zero until set.
    function usdcOf(uint8 idx) external view returns (address) {
        return _ops.usdc[idx];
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
        external
        view
        returns (uint8 chain, uint64 batch, uint256 priceX96, Fill[] memory fills)
    {
        return _outbox.settlement(_book, settleId);
    }
}
