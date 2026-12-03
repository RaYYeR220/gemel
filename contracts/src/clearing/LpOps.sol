// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";

import {MIN_LP_BASE, MIN_LP_QUOTE} from "../GemelTypes.sol";
import {IGemelClearing} from "../interfaces/IGemelClearing.sol";
import {IGemelHook} from "../interfaces/IGemelHook.sol";
import {ClearingState} from "./ClearingState.sol";
import {Ledger} from "./Ledger.sol";
import {Operations} from "./Operations.sol";
import {Outbox} from "./Outbox.sol";

/// @title Gemel LP operations
/// @notice The LP side of a Cron1 tick and of the LP events: deposits maturing into shares, withdraw requests
///         valued and paid, and LP payouts queued, sent and acknowledged. Its state is `Operations.Data`.
/// @dev A linked library of its own, beside `Operations`, so neither outgrows the contract size limit. Like
///      `Operations`, it runs on the clearing contract's storage and under its address. Nothing here runs in a
///      clearing step.
// The only external call anywhere below is the system contract's callback request, which never calls back.
// forge-lint: disable-start(reentrancy-events)
library LpOps {
    using Ledger for Ledger.Data;
    using Outbox for Outbox.Data;

    uint8 private constant DEPOSIT_PENDING = Operations.DEPOSIT_PENDING;
    uint8 private constant DEPOSIT_MATURED = Operations.DEPOSIT_MATURED;
    uint8 private constant LP_QUEUED = Operations.LP_QUEUED;
    uint8 private constant LP_SENT = Operations.LP_SENT;
    uint8 private constant LP_PAID = Operations.LP_PAID;
    uint64 private constant REJECTED = Operations.REJECTED;
    uint64 private constant WAITING = Operations.WAITING;
    uint256 private constant MATURITY_BLOCKS = Operations.MATURITY_BLOCKS;
    uint256 private constant MINIMUM_LIQUIDITY = Operations.MINIMUM_LIQUIDITY;
    /// @notice Smallest exit, as the hook's smallest deposit: one leg of at least 0.001 gETH or 1 USDC. A smaller
    ///         one is refused unless it redeems all of the LP's shares.
    uint256 internal constant MIN_EXIT_BASE = MIN_LP_BASE;
    uint256 internal constant MIN_EXIT_QUOTE = MIN_LP_QUOTE;
    uint64 private constant CALLBACK_GAS_LIMIT = Operations.CALLBACK_GAS_LIMIT;
    uint256 private constant LP_SCAN = Operations.LP_SCAN;
    uint8 private constant MOVE_NONE = Operations.MOVE_NONE;

    /// @notice Longest the order flow keeps yielding for one LP hold: a settlement's whole resend budget.
    uint256 internal constant HOLD_BLOCKS = Outbox.ACK_TIMEOUT_BLOCKS * (1 + Outbox.MAX_RESENDS);

    ISystemContract private constant SYSTEM = ISystemContract(payable(0x8888888888888888888888888888888888888888));

    /// @notice Whether the order flow should keep yielding so the open settlements drain: an LP exit or a matured
    ///         deposit waits for them, and trading would keep opening new ones. A hold ends `HOLD_BLOCKS` after it
    ///         began, or earlier once nothing waits; either way another can begin only after as long again without
    ///         one. So no stream of LP events can hold trading back more than one window in two, a Stuck settlement
    ///         cannot halt it, and one answered late cannot leave the LP step waiting for good.
    // A Reactive block number fits 32 bits for well over a century.
    // forge-lint: disable-next-item(unsafe-typecast)
    function holdForLp(Operations.Data storage s, Ledger.Data storage l, Outbox.Data storage o)
        external
        returns (bool)
    {
        uint32 until = s.lpHoldUntil;
        if (o.settlesOpen() == 0 || !_waitsOnSettlements(s, l)) {
            // A hold that ends early still starts the cooldown, so the LP side never holds more than one window in
            // two, however it is fed.
            if (until != 0 && block.number <= until) s.lpHoldUntil = uint32(block.number - 1);
            return false;
        }
        if (until == 0 || block.number > until + HOLD_BLOCKS) {
            s.lpHoldUntil = uint32(block.number + HOLD_BLOCKS);
            return true;
        }
        return block.number <= until;
    }

    /// @dev Whether an LP step waits for the open settlements to close: the oldest withdraw request, if its LP still
    ///      has the shares and the pool owes no reserve debt (otherwise draining would not let it go), or a matured
    ///      deposit.
    function _waitsOnSettlements(Operations.Data storage s, Ledger.Data storage l) private view returns (bool) {
        uint32 head = s.exitHead;
        if (head != s.exitTail) {
            Operations.Exit storage x = s.exits[head];
            if (l.shares[x.lp] >= x.shares && !l.indebted()) return true;
        }
        uint32 pos = s.depositHead;
        if (pos == s.depositTail) return false;
        return block.number >= uint256(s.deposits[s.depositQueue[pos / 3][pos % 3]].arrivalBlock) + MATURITY_BLOCKS;
    }

    /// @notice One tick's LP step, if there is one: mature a deposit, value a waiting withdraw request, or send
    ///         an LP payout. `owner` is the address whose deposits repay reserve debt.
    function step(
        Operations.Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        ClearingState.Lane[2] storage lanes,
        address owner
    ) external returns (bool) {
        // Deposits and withdraw requests take turns going first, so a stream of one cannot starve the other.
        bool exitFirst = s.exitFirst;
        bool ran = exitFirst
            ? _nextExit(s, l, o) || _mature(s, l, o, lanes, owner)
            : _mature(s, l, o, lanes, owner) || _nextExit(s, l, o);
        if (ran) {
            s.exitFirst = !exitFirst;
            return true;
        }
        return _payLp(s, l, o, lanes);
    }

    // ---------------------------------------------------------------- LP events

    /// @notice Records a deposit; its shares are minted once it has matured. A replay is ignored.
    // A Reactive block number fits 32 bits for well over a century; a key is an 8-bit chain over a 64-bit id.
    // forge-lint: disable-next-item(unsafe-typecast)
    function onDeposited(
        Operations.Data storage s,
        uint8 chain,
        uint64 depositId,
        address lp,
        uint128 baseAmount,
        uint128 quoteAmount
    ) external {
        uint256 key = _key(chain, depositId);
        if (s.deposits[key].state != 0) return;
        s.deposits[key] = Operations.Deposit(lp, chain, DEPOSIT_PENDING, uint32(block.number), baseAmount, quoteAmount);
        uint32 pos = s.depositTail;
        s.depositQueue[pos / 3][pos % 3] = uint72(key);
        s.depositTail = pos + 1;
    }

    /// @notice A withdraw request. One from an LP without the shares it names is refused at once (reason 1) and
    ///         never waits or holds trading back. That includes a request sent before the LP's own deposit has
    ///         matured: a frontend should wait for `SharesMinted`. Otherwise it is valued at once if no settlement is
    ///         open, the pool owes no reserve debt and none is waiting ahead of it; else it waits its turn, so no
    ///         fill it is valued with can be undone after the LP has left, and no LP leaves a pool in debt. Such a
    ///         waiting request may hold trading back for one window (see `holdForLp`), even one that is then refused
    ///         for its minimums. A replay is ignored.
    function onWithdrawRequested(
        Operations.Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        uint8 chain,
        uint64 withdrawId,
        address lp,
        uint128 shares,
        uint128 minBase,
        uint128 minQuote
    ) external {
        uint256 key = _key(chain, withdrawId);
        if (s.withdrawals[key] != 0) return;
        if (shares == 0 || l.shares[lp] < shares) return _reject(s, key, chain, withdrawId, 1);
        // One waiting request per LP, so one LP cannot line up a stream of them ahead of everyone else's.
        if (s.exitWaiting[lp]) return _reject(s, key, chain, withdrawId, 4);
        uint32 tail = s.exitTail;
        if (tail == s.exitHead && o.settlesOpen() == 0 && !l.indebted()) {
            _exit(s, l, chain, withdrawId, lp, shares, minBase, minQuote);
            return;
        }
        s.exits[tail] = Operations.Exit(lp, chain, withdrawId, shares, minBase, minQuote);
        s.exitTail = tail + 1;
        s.exitWaiting[lp] = true;
        s.withdrawals[key] = WAITING;
    }

    /// @notice The LP was paid. Accepted only from the chain the payout was sent to, and once.
    function onLpPaid(Operations.Data storage s, Outbox.Data storage o, uint8 chain, uint64 opId) external {
        if (!_ack(o, Outbox.PAY_LP, opId, chain)) return;
        s.lpOps[opId].state = LP_PAID;
        advanceSent(s);
    }

    /// @dev Matures the oldest deposit once it has waited `MATURITY_BLOCKS` and no settlement is open, so no deposit
    ///      is ever valued with a fill that may still be undone.
    ///      Into a working pool (both reserves hold something), or the very first deposit, it joins (`_join`).
    ///      Otherwise the pool owes reserve debt or has emptied a reserve, and nothing is minted against it: the
    ///      owner's deposit is a gift that repays and restores it (`_repay`); anyone else's never enters the books
    ///      and is refunded whole, at once if its chain owes none of the assets refunded, otherwise once that chain
    ///      is repaid (its tokens are in the hook, but the hook's free custody there is short by what it owes).
    function _mature(
        Operations.Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        ClearingState.Lane[2] storage lanes,
        address owner
    ) private returns (bool) {
        uint32 pos = s.depositHead;
        if (pos == s.depositTail || o.settlesOpen() != 0) return false;
        Operations.Deposit storage d = s.deposits[s.depositQueue[pos / 3][pos % 3]];
        if (block.number < uint256(d.arrivalBlock) + MATURITY_BLOCKS) return false;
        s.depositHead = pos + 1;
        d.state = DEPOSIT_MATURED;
        if ((l.reserveBase != 0 && l.reserveQuote != 0) || (l.totalShares == 0 && !l.indebted())) {
            _join(s, l, d);
        } else if (d.lp == owner) {
            _repay(l, d.chain, d.baseAmount, d.quoteAmount);
        } else if (_owesAny(l, d.chain, d.baseAmount, d.quoteAmount)) {
            _owe(s, d.lp, d.chain, d.baseAmount, d.quoteAmount);
        } else {
            _sendPayout(s, o, lanes, _record(s, d.lp, d.chain, d.baseAmount, d.quoteAmount));
        }
        return true;
    }

    /// @dev Whether `chain` owes any of the assets a payout of `b` gETH and `q` USDC pays.
    function _owesAny(Ledger.Data storage l, uint8 chain, uint128 b, uint128 q) private view returns (bool) {
        uint128[2] storage owed = l.deficit[chain];
        return (b != 0 && owed[Ledger.BASE] != 0) || (q != 0 && owed[Ledger.QUOTE] != 0);
    }

    /// @dev A matured deposit into a pool that owes nothing: the shares it is worth, the rest refunded.
    // casting to 'uint128' is safe because each refund is part of a 128-bit deposit
    // forge-lint: disable-next-item(unsafe-typecast)
    function _join(Operations.Data storage s, Ledger.Data storage l, Operations.Deposit storage d) private {
        (address lp, uint8 chain, uint128 b, uint128 q) = (d.lp, d.chain, d.baseAmount, d.quoteAmount);
        (uint256 minted, uint256 usedB, uint256 usedQ) = _shares(l, b, q);
        if (minted != 0) {
            // casting to 'uint8' is safe because a chain index is 0 or 1
            // forge-lint: disable-next-line(unsafe-typecast)
            uint8 bit = uint8(1 << chain);
            if (s.seeded & bit == 0) s.seeded |= bit;
            l.shares[lp] += minted;
            l.addReserves(int256(usedB), int256(usedQ));
            l.credit(chain, Ledger.BASE, usedB);
            l.credit(chain, Ledger.QUOTE, usedQ);
            emit IGemelClearing.SharesMinted(lp, minted);
        }
        if (b > usedB || q > usedQ) _owe(s, lp, chain, uint128(b - usedB), uint128(q - usedQ));
    }

    /// @dev The owner's deposit while the pool owes reserve debt or has emptied a reserve: a gift that repays and
    ///      restores it. It mints no shares. All of it goes onto its chain's books and into the reserves, where it
    ///      repays the debt first; whatever is left over stays in the reserve, owned by the shares already out.
    function _repay(Ledger.Data storage l, uint8 chain, uint128 b, uint128 q) private {
        l.credit(chain, Ledger.BASE, b);
        l.credit(chain, Ledger.QUOTE, q);
        l.addReserves(int256(uint256(b)), int256(uint256(q)));
    }

    /// @dev Shares a deposit of `b` gETH and `q` USDC mints, and how much of each the pool takes for them.
    function _shares(Ledger.Data storage l, uint128 b, uint128 q)
        private
        returns (uint256 minted, uint256 usedB, uint256 usedQ)
    {
        uint256 total = l.totalShares;
        if (total == 0) {
            uint256 root = _sqrt(uint256(b) * q);
            if (root <= MINIMUM_LIQUIDITY) return (0, 0, 0);
            l.totalShares = root;
            l.shares[address(0)] = MINIMUM_LIQUIDITY;
            emit IGemelClearing.SharesMinted(address(0), MINIMUM_LIQUIDITY);
            return (root - MINIMUM_LIQUIDITY, b, q);
        }
        uint256 rb = l.reserveBase;
        uint256 rq = l.reserveQuote;
        if (rb == 0 || rq == 0) return (0, 0, 0);
        minted = FullMath.mulDiv(b, total, rb);
        uint256 byQuote = FullMath.mulDiv(q, total, rq);
        if (byQuote < minted) minted = byQuote;
        if (minted == 0) return (0, 0, 0);
        l.totalShares = total + minted;
        usedB = FullMath.mulDivRoundingUp(minted, rb, total);
        usedQ = FullMath.mulDivRoundingUp(minted, rq, total);
    }

    /// @dev Values the oldest waiting withdraw request, once no settlement is open and no reserve debt is owed.
    function _nextExit(Operations.Data storage s, Ledger.Data storage l, Outbox.Data storage o) private returns (bool) {
        uint32 pos = s.exitHead;
        if (pos == s.exitTail) return false;
        Operations.Exit memory x = s.exits[pos];
        // One its LP no longer has the shares for is refused at once (by `_exit`), whatever else is open.
        if (l.shares[x.lp] >= x.shares && (o.settlesOpen() != 0 || l.indebted())) return false;
        delete s.exitWaiting[x.lp];
        delete s.exits[pos];
        s.exitHead = pos + 1;
        _exit(s, l, x.chain, x.withdrawId, x.lp, x.shares, x.minBase, x.minQuote);
        return true;
    }

    /// @dev Values a withdraw request at the current reserves and pays it, or rejects it (see `_reject`; the shares
    ///      are never taken).
    // casting to 'uint128' is safe because each amount is a part of a 128-bit reserve
    // forge-lint: disable-next-item(unsafe-typecast)
    function _exit(
        Operations.Data storage s,
        Ledger.Data storage l,
        uint8 chain,
        uint64 withdrawId,
        address lp,
        uint128 shares,
        uint128 minBase,
        uint128 minQuote
    ) private {
        uint256 key = _key(chain, withdrawId);
        uint256 held = l.shares[lp];
        if (shares == 0 || held < shares) return _reject(s, key, chain, withdrawId, 1);
        uint256 total = l.totalShares;
        uint256 baseAmount = FullMath.mulDiv(l.reserveBase, shares, total);
        uint256 quoteAmount = FullMath.mulDiv(l.reserveQuote, shares, total);
        if (baseAmount < minBase || quoteAmount < minQuote || baseAmount + quoteAmount == 0) {
            return _reject(s, key, chain, withdrawId, 2);
        }
        // A dust exit costs the pool a payout and its acknowledgement for next to nothing: only a whole balance may.
        if (shares != held && baseAmount < MIN_EXIT_BASE && quoteAmount < MIN_EXIT_QUOTE) {
            return _reject(s, key, chain, withdrawId, 3);
        }
        l.shares[lp] = held - shares;
        l.totalShares = total - shares;
        emit IGemelClearing.SharesBurned(lp, shares);
        l.addReserves(-int256(baseAmount), -int256(quoteAmount));
        s.withdrawals[key] = _payOut(s, l, lp, chain, baseAmount, quoteAmount);
    }

    /// @dev Refuses withdraw request `key`: reason 1 too few shares, 2 below its minimums, 3 dust (both legs under
    ///      the smallest exit and not the LP's whole balance), 4 another request of the LP's still waits. Nothing is
    ///      taken.
    function _reject(Operations.Data storage s, uint256 key, uint8 chain, uint64 withdrawId, uint8 reason) private {
        s.withdrawals[key] = REJECTED;
        emit IGemelClearing.WithdrawRejected(chain, withdrawId, reason);
    }

    /// @dev Pays an LP `baseAmount` and `quoteAmount` from what `chain` holds, the rest from what the other chain
    ///      holds, one payout per chain. If both together hold less (some of the asset is moving between them), the
    ///      rest is owed on the chain the move lands on and paid when it does. Returns the first payout's id.
    ///      The other chain pays the same address. That is the LP's own account for an EOA; a contract wallet may
    ///      not exist, or belong to someone else, at that address there (`GemelClearing.withdrawalOf`).
    // casting to 'uint128' is safe because each part is at most a 128-bit amount
    // forge-lint: disable-next-item(unsafe-typecast)
    function _payOut(
        Operations.Data storage s,
        Ledger.Data storage l,
        address lp,
        uint8 chain,
        uint256 baseAmount,
        uint256 quoteAmount
    ) private returns (uint64 first) {
        (uint256 baseHere, uint256 baseThere) = _split(s, l, chain, Ledger.BASE, baseAmount);
        (uint256 quoteHere, uint256 quoteThere) = _split(s, l, chain, Ledger.QUOTE, quoteAmount);
        if (baseHere + quoteHere != 0) first = _owe(s, lp, chain, uint128(baseHere), uint128(quoteHere));
        if (baseThere + quoteThere != 0) {
            uint64 op = _owe(s, lp, 1 - chain, uint128(baseThere), uint128(quoteThere));
            if (first == 0) first = op;
        }
    }

    /// @dev Splits `amount` of `asset` between `chain` (first) and the other chain by what each holds, and takes
    ///      each part off its chain. What neither holds is in flight; it goes to the chain the move lands on, which
    ///      owes it until then.
    function _split(Operations.Data storage s, Ledger.Data storage l, uint8 chain, uint256 asset, uint256 amount)
        private
        returns (uint256 here, uint256 there)
    {
        uint256 other = 1 - chain;
        uint256 held = l.custody[chain][asset];
        here = amount < held ? amount : held;
        uint256 rest = amount - here;
        held = l.custody[other][asset];
        there = rest < held ? rest : held;
        rest -= there;
        if (rest != 0) {
            Operations.Move storage m = s.moves[asset];
            if (m.phase != MOVE_NONE && m.to == other) there += rest;
            else here += rest;
        }
        l.debit(chain, asset, here);
        l.debit(other, asset, there);
    }

    /// @dev Sends the oldest payout of the first class its chain can cover (owing nothing of what it pays), looking
    ///      first at the class after the one served last, so classes take turns.
    // casting to 'uint8' is safe because a class is below 8
    // forge-lint: disable-next-item(unsafe-typecast)
    function _payLp(
        Operations.Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        ClearingState.Lane[2] storage lanes
    ) private returns (bool) {
        if (s.lpQueued == 0) return false;
        uint256 start = s.payNext;
        for (uint256 i; i < 8; ++i) {
            uint256 k = (start + i) & 7;
            uint32 head = s.payEnds[2 * k];
            if (head == s.payEnds[2 * k + 1]) continue;
            (, bool base, bool quote) = owing(l, k);
            if (base || quote) continue;
            s.payEnds[2 * k] = head + 1;
            s.payNext = uint8((k + 1) & 7);
            --s.lpQueued;
            _sendPayout(s, o, lanes, s.payQueue[(k << 32) | (head >> 2)][head & 3]);
            return true;
        }
        return false;
    }

    /// @dev For payout class `k`: its chain, and whether that chain owes gETH or USDC the class pays.
    function owing(Ledger.Data storage l, uint256 k) internal view returns (uint256 chain, bool base, bool quote) {
        chain = k >> 2;
        uint128[2] storage owed = l.deficit[chain];
        base = k & 1 != 0 && owed[Ledger.BASE] != 0;
        quote = k & 2 != 0 && owed[Ledger.QUOTE] != 0;
    }

    /// @dev Moves the sent-payout head past payouts already paid or given up, a bounded number at a time.
    function advanceSent(Operations.Data storage s) internal {
        uint32 head = s.sentHead;
        uint32 last = s.sentTail;
        uint32 pos = head;
        for (uint256 k = 0; k < LP_SCAN && pos < last; ++k) {
            if (s.lpOps[s.sentQueue[pos >> 2][pos & 3]].state == LP_SENT) break;
            ++pos;
        }
        if (pos != head) s.sentHead = pos;
    }

    /// @dev Sends payout `id` and puts it in line for the resend scan.
    function _sendPayout(
        Operations.Data storage s,
        Outbox.Data storage o,
        ClearingState.Lane[2] storage lanes,
        uint64 id
    ) private {
        Operations.LpOp storage op = s.lpOps[id];
        op.state = LP_SENT;
        uint32 pos = s.sentTail;
        s.sentQueue[pos >> 2][pos & 3] = id;
        s.sentTail = pos + 1;
        uint8 chain = op.chain;
        _request(
            lanes,
            chain,
            CALLBACK_GAS_LIMIT,
            abi.encodeCall(IGemelHook.payLp, (address(0), id, op.lp, op.baseAmount, op.quoteAmount))
        );
        _sent(o, Outbox.PAY_LP, id, chain, 0, 0);
    }

    /// @dev Records a payout owed to `lp` on `chain` and queues it in its class until that chain can cover it.
    function _owe(Operations.Data storage s, address lp, uint8 chain, uint128 baseAmount, uint128 quoteAmount)
        private
        returns (uint64 opId)
    {
        opId = _record(s, lp, chain, baseAmount, quoteAmount);
        uint256 k = uint256(chain) * 4 + (baseAmount != 0 ? 1 : 0) + (quoteAmount != 0 ? 2 : 0);
        uint32 tail = s.payEnds[2 * k + 1];
        s.payQueue[(k << 32) | (tail >> 2)][tail & 3] = opId;
        s.payEnds[2 * k + 1] = tail + 1;
        ++s.lpQueued;
    }

    /// @dev Records a payout owed to `lp` on `chain`.
    function _record(Operations.Data storage s, address lp, uint8 chain, uint128 baseAmount, uint128 quoteAmount)
        private
        returns (uint64 opId)
    {
        opId = s.nextLpOp++;
        s.lpOps[opId] = Operations.LpOp(lp, chain, LP_QUEUED, baseAmount, quoteAmount);
        emit IGemelClearing.LpPayoutQueued(opId, lp, chain, baseAmount, quoteAmount);
    }

    /// @dev Closes the entry an acknowledgement answers, if it is ours: present and sent to that chain.
    function _ack(Outbox.Data storage o, uint8 kind, uint64 id, uint8 chain) private returns (bool) {
        Outbox.Entry storage e = o.get(kind, id);
        if (e.kind == 0 || e.chain != chain) return false;
        o.close(kind, id);
        return true;
    }

    function _sent(Outbox.Data storage o, uint8 kind, uint64 id, uint8 chain, uint64 ref, uint256 data) private {
        o.open(kind, id, chain, 0, ref, data);
        emit IGemelClearing.CallbackSent(kind, id, chain, 1);
    }

    // Each callback request is a call of its own on purpose.
    // forge-lint: disable-next-item(calls-loop)
    function _request(ClearingState.Lane[2] storage lanes, uint8 chain, uint64 gasLimit, bytes memory payload) private {
        ClearingState.Lane storage lane = lanes[chain];
        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: lane.chainId, recipient: lane.hook, gasLimit: gasLimit, payload: payload
            })
        );
    }

    function _key(uint8 chain, uint64 id) private pure returns (uint256) {
        return (uint256(chain) << 64) | id;
    }

    /// @dev Integer square root, rounded down.
    function _sqrt(uint256 x) private pure returns (uint256 r) {
        if (x < 4) return x == 0 ? 0 : 1;
        r = x;
        uint256 y = x / 2 + 1;
        while (y < r) {
            r = y;
            y = (x / y + y) / 2;
        }
    }
}
// forge-lint: disable-end(reentrancy-events)
