// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";

import {Fill} from "../GemelTypes.sol";
import {IGemelHook} from "../interfaces/IGemelHook.sol";
import {BatchMath, Clearing, MathOrder} from "../libraries/BatchMath.sol";
import {Book} from "./Book.sol";
import {ClearingState} from "./ClearingState.sol";
import {Ledger} from "./Ledger.sol";
import {Outbox} from "./Outbox.sol";

/// @title Gemel clearing engine
/// @notice The clearing and refund steps of `GemelClearing`, kept in a contract of their own so each stays within
///         the contract size limit. The clearing contract runs them with `delegatecall`, on its own storage and
///         under its own address: every event and callback request comes from the clearing contract.
/// @dev Called directly, every step reverts.
contract ClearingEngine is ClearingState {
    using Book for Book.Data;
    using Ledger for Ledger.Data;
    using Outbox for Outbox.Data;
    using SafeCast for uint256;

    error NotDelegated();

    /// @dev One order as a clearing step handles it. `fate` is what the step does with it.
    struct Cand {
        uint256 key;
        uint128 amountIn;
        uint128 minOut;
        uint128 amountOut;
        uint64 orderId;
        uint40 deadline;
        uint8 chain;
        bool isBuy;
        bool resting;
        uint8 fate;
    }

    /// @dev The outcome of a batch, before it is written down.
    struct Plan {
        bool cleared;
        uint16 filled;
        uint16 waiting;
        uint128 buyQuoteIn;
        uint128 sellBaseIn;
        uint256 priceX96;
        int256 ammBaseDelta;
        int256 ammQuoteDelta;
        /// @dev What each chain was asked to pay out of each asset, before any order had to wait for custody.
        uint256[4] demand;
        /// @dev Paid in minus paid out per chain and asset, as `Ledger` flat indexes.
        int256[4] custodyDelta;
    }

    /// @dev Settlements being assembled in one step: one open settlement per chain at a time.
    struct Out {
        uint64 batchId;
        uint256 priceX96;
        uint64 nextSettleId;
        uint64[2] settleId;
        uint256[2] n;
        Fill[][2] fills;
    }

    ISystemContract private constant SYSTEM = ISystemContract(payable(0x8888888888888888888888888888888888888888));

    /// @dev What a clearing step does with an order.
    uint8 internal constant WAIT = 0;
    uint8 internal constant FILL = 1;
    uint8 internal constant REFUND = 2;
    /// @dev Waits: its chain lacks the custody to pay it this batch, or the batch would pay it nothing.
    uint8 internal constant DEFER = 3;

    address private immutable _self;

    constructor() ClearingState(msg.sender) {
        _self = address(this);
    }

    /// @notice One clearing: takes up to `MAX_OPEN_PER_CLEAR` queued orders that arrived before this block plus
    ///         every resting order, clears them at one price, and sends each chain its settlements.
    /// @dev Orders that can no longer be filled safely are refunded instead. If a chain lacks the custody to pay
    ///      what the batch asks of it, that chain's largest payouts wait and the batch is cleared once more
    ///      without them; should that still not fit, nothing is filled this batch.
    // The only external call in a step is the system contract's callback request, which never calls back.
    // forge-lint: disable-next-item(reentrancy-events)
    function clearStep() external {
        _onlyDelegated();
        Cand[] memory cands = _select();
        Plan memory p = _plan(cands);
        Out memory o = _newOut();
        if (p.cleared) {
            _ledger.addReserves(p.ammBaseDelta, p.ammQuoteDelta);
            _ledger.addCustody(p.custodyDelta);
            _ledger.updateDemand(p.demand);
            uint64 id = batchId + 1;
            batchId = id;
            o.batchId = id;
            o.priceX96 = p.priceX96;
            emit BatchCleared(
                id, p.priceX96, p.buyQuoteIn, p.sellBaseIn, p.ammBaseDelta, p.ammQuoteDelta, p.filled, p.waiting
            );
        }
        // Fills go first, so a settlement's paid items sit together.
        uint256 n = cands.length;
        for (uint256 j; j < n; ++j) {
            if (cands[j].fate == FILL) _addItem(o, cands[j], false);
        }
        for (uint256 j; j < n; ++j) {
            Cand memory c = cands[j];
            if (c.fate == REFUND) _addItem(o, c, true);
            else if (c.fate != FILL) _park(o, c);
        }
        _finish(o);
    }

    /// @notice Refunds up to `MAX_REFUNDS_PER_TICK` orders: resting ones first, then queued ones before position
    ///         `endPos`.
    function refundStep(uint64 endPos) external {
        _onlyDelegated();
        Out memory o = _newOut();
        uint256 budget = MAX_REFUNDS_PER_TICK;
        uint72[] storage set = _book.resting;
        for (uint256 len = set.length; budget != 0 && len != 0; --len) {
            _addItem(o, _refundCand(set[len - 1]), true);
            --budget;
        }
        uint256[] memory keys = _book.take(budget, _staleBudget, endPos, type(uint32).max);
        for (uint256 i; i < keys.length; ++i) {
            _addItem(o, _refundCand(keys[i]), true);
        }
        _finish(o);
    }

    function _onlyDelegated() internal view {
        if (address(this) == _self) revert NotDelegated();
    }

    /// @dev The batch: resting orders from the back of the set (so leaving it is cheap), then queued orders in
    ///      arrival order. Orders that must not be filled are marked for a refund.
    function _select() internal returns (Cand[] memory cands) {
        uint72[] storage set = _book.resting;
        uint256 nr = set.length;
        // A Reactive block number fits 32 bits for well over a century.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256[] memory open = _book.take(MAX_OPEN_PER_CLEAR, _staleBudget, type(uint64).max, uint32(block.number));
        cands = new Cand[](nr + open.length);
        uint256 j = 0;
        for (uint256 i = nr; i != 0;) {
            --i;
            cands[j++] = _load(set[i], true);
        }
        for (uint256 i; i < open.length; ++i) {
            cands[j++] = _load(open[i], false);
        }
    }

    function _load(uint256 key, bool resting) internal view returns (Cand memory c) {
        Book.Rec memory r = _book.recs[key];
        c.key = key;
        c.amountIn = r.amountIn;
        c.minOut = r.minOut;
        c.orderId = r.orderId;
        c.deadline = r.deadline;
        c.chain = r.chain;
        c.isBuy = r.isBuy;
        c.resting = resting;
        if (_refundReason(r.deadline, r.placedAt) != REFUND_NONE) c.fate = REFUND;
    }

    function _refundCand(uint256 key) internal pure returns (Cand memory c) {
        c.key = key;
        // A key is an 8-bit chain over a 64-bit order id.
        // forge-lint: disable-start(unsafe-typecast)
        c.chain = uint8(key >> 64);
        c.orderId = uint64(key);
        // forge-lint: disable-end(unsafe-typecast)
    }

    /// @dev Clears the batch and fits it to each chain's custody. Writes only the shortfalls it finds.
    function _plan(Cand[] memory cands) internal returns (Plan memory p) {
        uint256 n = cands.length;
        uint256 m = 0;
        for (uint256 j; j < n; ++j) {
            if (cands[j].fate == WAIT) ++m;
        }
        if (m == 0) return p;
        uint256 rb = _ledger.reserveBase;
        uint256 rq = _ledger.reserveQuote;
        if (rb == 0 || rq == 0) {
            // No pool yet, or one in reserve debt: market orders wait and limit orders rest. A pool in debt also
            // pauses, whatever recorded the debt, so the next ticks refund them.
            if (_ledger.indebted()) _pauseForDebt();
            // casting to 'uint16' is safe because a batch holds at most 14 orders
            // forge-lint: disable-next-line(unsafe-typecast)
            p.waiting = uint16(m);
            return p;
        }
        uint256[4] memory free;
        uint256[4] memory owed;
        for (uint256 i; i < 4; ++i) {
            free[i] = _ledger.custody[i >> 1][i & 1];
            // A chain owes an asset only while it holds none of it.
            if (free[i] == 0) owed[i] = _ledger.deficit[i >> 1][i & 1];
        }

        p.cleared = true;
        _clear(cands, rb, rq, p);
        (uint256[4] memory paid, uint256[4] memory paidIn, bool zero) = _flows(cands);
        p.demand = paid;
        if (_deferShort(cands, paid, paidIn, free, owed) || zero) {
            _unfill(cands);
            _clear(cands, rb, rq, p);
            (paid, paidIn, zero) = _flows(cands);
            if (_noteShort(paid, paidIn, free, owed) || zero) {
                // Still does not fit: everything waits for the inventory to arrive.
                _unfill(cands);
                _noTrade(p, rb, rq);
                delete paid;
                delete paidIn;
            }
        }
        for (uint256 j; j < n; ++j) {
            uint8 fate = cands[j].fate;
            if (fate == FILL) ++p.filled;
            else if (fate != REFUND) ++p.waiting;
        }
        for (uint256 i; i < 4; ++i) {
            // casting to 'int256' is safe because both sums are below 2^134
            // forge-lint: disable-next-line(unsafe-typecast)
            p.custodyDelta[i] = int256(paidIn[i]) - int256(paid[i]);
        }
    }

    /// @dev Runs the curve over the orders marked WAIT and marks the ones it fills.
    function _clear(Cand[] memory cands, uint256 rb, uint256 rq, Plan memory p) internal pure {
        uint256 n = cands.length;
        uint256 m = 0;
        for (uint256 j; j < n; ++j) {
            if (cands[j].fate == WAIT) ++m;
        }
        if (m == 0) {
            _noTrade(p, rb, rq);
            return;
        }
        MathOrder[] memory orders = new MathOrder[](m);
        uint256[] memory index = new uint256[](m);
        uint256 k = 0;
        for (uint256 j; j < n; ++j) {
            Cand memory c = cands[j];
            if (c.fate != WAIT) continue;
            orders[k] = MathOrder(c.isBuy, c.amountIn, c.minOut);
            index[k++] = j;
        }
        Clearing memory r = BatchMath.clear(orders, rb, rq, FEE_PIPS);
        for (k = 0; k < m; ++k) {
            if (!r.active[k]) continue;
            Cand memory c = cands[index[k]];
            c.fate = FILL;
            c.amountOut = r.amountOut[k];
        }
        p.priceX96 = r.priceX96;
        p.buyQuoteIn = r.buyQuoteIn;
        p.sellBaseIn = r.sellBaseIn;
        p.ammBaseDelta = r.ammBaseDelta;
        p.ammQuoteDelta = r.ammQuoteDelta;
    }

    /// @dev Takes back every fill of a clearing that will not stand.
    function _unfill(Cand[] memory cands) internal pure {
        uint256 n = cands.length;
        for (uint256 j; j < n; ++j) {
            Cand memory c = cands[j];
            if (c.fate == FILL) {
                c.fate = WAIT;
                c.amountOut = 0;
            }
        }
    }

    /// @dev A batch where nothing trades, shown at the curve's mid price.
    function _noTrade(Plan memory p, uint256 rb, uint256 rq) internal pure {
        p.priceX96 = (rq << 96) / rb;
        p.buyQuoteIn = 0;
        p.sellBaseIn = 0;
        p.ammBaseDelta = 0;
        p.ammQuoteDelta = 0;
    }

    /// @dev Per chain and asset: what the batch's fills pay out there, and what they pay in. A fill that would pay
    ///      nothing (the reserve it draws on is all but empty) is no fill: it waits instead, and `zero` says the
    ///      batch must be cleared again without it.
    function _flows(Cand[] memory cands)
        internal
        pure
        returns (uint256[4] memory paid, uint256[4] memory paidIn, bool zero)
    {
        uint256 n = cands.length;
        for (uint256 j; j < n; ++j) {
            Cand memory c = cands[j];
            if (c.fate != FILL) continue;
            if (c.amountOut == 0) {
                c.fate = DEFER;
                zero = true;
                continue;
            }
            uint256 row = uint256(c.chain) * 2;
            if (c.isBuy) {
                paid[row + Ledger.BASE] += c.amountOut;
                paidIn[row + Ledger.QUOTE] += c.amountIn;
            } else {
                paid[row + Ledger.QUOTE] += c.amountOut;
                paidIn[row + Ledger.BASE] += c.amountIn;
            }
        }
    }

    /// @dev For each chain and asset whose payouts exceed its free custody plus what the batch pays in there, less
    ///      any deficit the chain carries, records the shortfall and makes that chain's largest such payouts wait
    ///      until the rest fits. A chain asked to pay out nothing of an asset is never short of it: what the batch
    ///      pays in there only repays its deficit.
    /// @return short Whether any order was made to wait.
    function _deferShort(
        Cand[] memory cands,
        uint256[4] memory paid,
        uint256[4] memory paidIn,
        uint256[4] memory free,
        uint256[4] memory owed
    ) internal returns (bool short) {
        uint256 n = cands.length;
        for (uint256 i; i < 4; ++i) {
            uint256 room = free[i] + paidIn[i];
            if (paid[i] == 0 || paid[i] + owed[i] <= room) continue;
            uint256 need = paid[i] + owed[i] - room;
            _ledger.noteShortfall(i >> 1, i & 1, need);
            short = true;
            // casting to 'uint8' is safe because a flat index is below 4
            // forge-lint: disable-next-line(unsafe-typecast)
            uint8 chain = uint8(i >> 1);
            // Buys are paid in gETH, sells in USDC.
            bool paysBase = (i & 1) == Ledger.BASE;
            while (need != 0) {
                uint256 best = n;
                uint128 most = 0;
                for (uint256 j; j < n; ++j) {
                    Cand memory c = cands[j];
                    if (c.fate == FILL && c.chain == chain && c.isBuy == paysBase && c.amountOut >= most) {
                        best = j;
                        most = c.amountOut;
                    }
                }
                if (best == n) break;
                cands[best].fate = DEFER;
                need = most >= need ? 0 : need - most;
            }
        }
    }

    /// @dev Records every shortfall left after the second clearing.
    /// @return short Whether any chain is still short.
    function _noteShort(
        uint256[4] memory paid,
        uint256[4] memory paidIn,
        uint256[4] memory free,
        uint256[4] memory owed
    ) internal returns (bool short) {
        for (uint256 i; i < 4; ++i) {
            uint256 room = free[i] + paidIn[i];
            if (paid[i] == 0 || paid[i] + owed[i] <= room) continue;
            _ledger.noteShortfall(i >> 1, i & 1, paid[i] + owed[i] - room);
            short = true;
        }
    }

    /// @dev An order the batch did not fill: a market order goes to the back of the queue to wait, a limit
    ///      order rests (or is refunded when the resting set is full).
    function _park(Out memory o, Cand memory c) internal {
        if (c.resting) return;
        if (c.deadline == 0) {
            _book.requeue(c.key);
        } else if (_book.restingFull()) {
            _addItem(o, c, true);
        } else {
            _book.setState(c.key, Book.RESTING);
        }
    }

    function _newOut() internal view returns (Out memory o) {
        o.nextSettleId = _outbox.nextSettleId;
    }

    /// @dev Puts one order into its chain's open settlement, starting one when needed, and sends the settlement
    ///      as soon as it holds `MAX_ITEMS_PER_CALLBACK` items.
    function _addItem(Out memory o, Cand memory c, bool refund) internal {
        uint8 chain = c.chain;
        uint256 i = o.n[chain];
        uint64 settleId = o.settleId[chain];
        if (i == 0) {
            settleId = o.nextSettleId++;
            o.settleId[chain] = settleId;
            o.fills[chain] = _fillsBuffer();
        }
        uint128 amountOut = refund ? 0 : c.amountOut;
        _book.enterSettlement(c.key, uint256(settleId).toUint32(), refund, amountOut);
        _outbox.settles[settleId].orderIds[i] = c.orderId;
        o.fills[chain][i] = Fill(c.orderId, amountOut, refund);
        o.n[chain] = ++i;
        if (i == MAX_ITEMS_PER_CALLBACK) _send(o, chain);
    }

    /// @dev Room for one settlement's items. Each entry is written before it is read, and `_send` trims the length
    ///      to the items added, so unlike `new Fill[](n)` it builds no empty structs only to replace them.
    function _fillsBuffer() private pure returns (Fill[] memory f) {
        uint256 size = MAX_ITEMS_PER_CALLBACK;
        assembly ("memory-safe") {
            f := mload(0x40)
            mstore(f, size)
            mstore(0x40, add(f, shl(5, add(size, 1))))
        }
    }

    function _finish(Out memory o) internal {
        _send(o, 0);
        _send(o, 1);
        if (o.nextSettleId != _outbox.nextSettleId) _outbox.nextSettleId = o.nextSettleId;
    }

    /// @dev Sends a chain's open settlement and records it in the outbox.
    // The system contract never calls back into the clearing contract.
    // forge-lint: disable-next-item(reentrancy-events, reentrancy-no-eth, calls-loop)
    function _send(Out memory o, uint8 chain) internal {
        uint256 n = o.n[chain];
        if (n == 0) return;
        uint64 settleId = o.settleId[chain];
        Fill[] memory fills = o.fills[chain];
        assembly ("memory-safe") {
            mstore(fills, n)
        }
        Lane storage lane = lanes[chain];
        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: lane.chainId,
                recipient: lane.hook,
                gasLimit: Outbox.settleGas(n),
                payload: abi.encodeCall(IGemelHook.settle, (address(0), settleId, o.batchId, o.priceX96, fills))
            })
        );
        // casting to 'uint8' is safe because a settlement holds at most 14 items
        // forge-lint: disable-next-line(unsafe-typecast)
        _outbox.open(Outbox.SETTLE, settleId, chain, uint8(n), o.batchId, o.priceX96);
        emit CallbackSent(Outbox.SETTLE, settleId, chain, 1);
        o.n[chain] = 0;
        o.settleId[chain] = 0;
    }
}
