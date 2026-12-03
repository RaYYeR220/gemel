// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";

import {Fill} from "../GemelTypes.sol";
import {IGemelClearing} from "../interfaces/IGemelClearing.sol";
import {IGemelHook} from "../interfaces/IGemelHook.sol";
import {Book} from "./Book.sol";
import {ClearingState} from "./ClearingState.sol";
import {Ledger} from "./Ledger.sol";
import {Outbox} from "./Outbox.sol";

/// @title Gemel operations
/// @notice What a Cron1 tick does besides clearing orders: sending lost callbacks again, minting LP shares for
///         matured deposits and paying LPs out on the chain they ask, and moving inventory between the two chains
///         to wherever it is needed (gETH by teleport, USDC over CCTP v2).
/// @dev A linked library: the clearing contract runs these functions on its own storage and under its own address,
///      so every event and callback request comes from the clearing contract, while this code does not count
///      against the clearing contract's size.
///
///      Books. A deposit is credited to its chain's inventory and the reserves when it matures, by what the pool
///      takes; the part it does not take stays out of the books until it is refunded. A withdrawal comes out of the
///      reserves and the paying chain's inventory when it is accepted; if that chain holds too little, the rest is
///      its deficit, which inventory moving in repays first, and the payout waits for it. A move takes its amount
///      off the sending chain when the burn is reported and puts it on the receiving chain when it lands; in
///      between it is in flight. So across the chains, inventory less deficits plus what is in flight always equals
///      the reserves.
// The only external call anywhere below is the system contract's callback request, which never calls back.
// forge-lint: disable-start(reentrancy-events)
library Operations {
    using Ledger for Ledger.Data;
    using Outbox for Outbox.Data;

    error NotStuck();
    error NotInFlight();
    error UsdcAlreadySet();
    error ReserveTooSmall();

    /// @notice A deposit, keyed by its chain and the hook's deposit id.
    struct Deposit {
        address lp;
        uint8 chain;
        uint8 state;
        uint32 arrivalBlock;
        uint128 baseAmount;
        uint128 quoteAmount;
    }

    /// @notice A payout owed to an LP on one chain: a withdrawal, or the part of a deposit the pool did not take.
    ///         Its id is the `opId` of its `payLp` callback.
    struct LpOp {
        address lp;
        uint8 chain;
        uint8 state;
        uint128 baseAmount;
        uint128 quoteAmount;
    }

    /// @notice The one move of an asset in progress, from chain `from` to chain `to`.
    /// @dev `readyBlock`: while a gETH burn matures, the block it may be minted from; with no move, the block
    ///      before which a failed move is not planned again.
    struct Move {
        uint128 amount;
        uint64 id;
        uint32 readyBlock;
        uint8 from;
        uint8 to;
        uint8 phase;
        uint8 flags;
    }

    struct Data {
        // One slot: what keeps Cron1 on besides orders and callbacks, and the id counters.
        uint32 depositHead;
        uint32 depositTail;
        uint32 lpQueued;
        uint8 wake;
        uint64 nextLpOp;
        uint64 nextMoveId;
        // One slot.
        uint64 lpHead;
        uint16 bridgeFeeBps;
        uint32 bridgeFeeFlat;
        /// @dev The `maxFee` offered with the USDC move in progress, fixed when it was planned: what its own mint's
        ///      fee is held to and what an absorb that swept it is measured against.
        uint64 quoteMaxFee;
        /// @dev The queued LP payout the USDC move in progress brings USDC for, which pays its CCTP fee; 0 when the
        ///      pool pays it.
        uint64 quotePayer;
        /// @dev Per chain, the absorb waiting for its acknowledgement there; 0 for none.
        uint64[2] absorbing;
        /// @dev Per asset (as in `Asset`), its move in progress.
        Move[2] moves;
        /// @dev Deposits in arrival order: position `p` at `depositQueue[p / 3][p % 3]`, three keys per slot.
        mapping(uint256 word => uint72[3]) depositQueue;
        mapping(uint256 key => Deposit) deposits;
        mapping(uint64 opId => LpOp) lpOps;
        /// @dev Withdraw request (by chain and the hook's id) to the payout it became, or `REJECTED`.
        mapping(uint256 key => uint64) withdrawals;
        /// @dev Per chain, the USDC its CCTP messenger mints. Mints of anything else are ignored, and no USDC
        ///      moves until both are set.
        address[2] usdc;
    }

    uint8 internal constant DEPOSIT_PENDING = 1;
    uint8 internal constant DEPOSIT_MATURED = 2;

    uint8 internal constant LP_QUEUED = 1;
    uint8 internal constant LP_SENT = 2;
    uint8 internal constant LP_PAID = 3;
    /// @notice Its `payLp` went unacknowledged through every resend. It stays open on the hook.
    uint8 internal constant LP_STUCK = 4;

    uint8 internal constant MOVE_NONE = 0;
    /// @notice gETH: `teleportOut` sent. USDC: `bridgeUsdcOut` sent.
    uint8 internal constant MOVE_SENT = 1;
    /// @notice Burned on `from`; in flight. gETH matures before it is minted; USDC waits for CCTP's mint.
    uint8 internal constant MOVE_BURNED = 2;
    /// @notice gETH: `teleportIn` sent.
    uint8 internal constant MOVE_LANDING = 3;

    /// @notice A USDC move an absorb was requested for, under the move's id. It is never bound twice.
    uint8 internal constant BOUND = 1;
    /// @notice A USDC move whose USDC landed before its burn was reported.
    uint8 internal constant ABSORBED = 2;
    /// @notice A USDC move whose own CCTP mint was seen: the right token, the burned amount in gross, a fee within
    ///         its `maxFee`. Only then is an absorb bound to it.
    uint8 internal constant MINTED = 4;

    /// @dev `wake` bits: bit `chain` asks for an absorb on that chain; this one, a matured burn's teleportIn.
    uint8 internal constant WAKE_TELEPORT_IN = 4;

    uint64 internal constant REJECTED = type(uint64).max;

    /// @notice Reactive blocks a deposit or a gETH burn waits before it is acted on.
    uint256 internal constant MATURITY_BLOCKS = 5;
    /// @notice Shares of the first deposit locked for good, so the share price can never be reset.
    uint256 internal constant MINIMUM_LIQUIDITY = 1000;
    /// @notice Gas limit of `payLp`, `teleportOut`, `teleportIn` and `absorbUsdc`: the hook gets about
    ///         (limit - 176k) * 63/64 of it, about 319k.
    uint64 internal constant CALLBACK_GAS_LIMIT = 500_000;
    /// @notice Gas limit of `bridgeUsdcOut`, which also runs the CCTP burn: about 516k for the hook. Through the
    ///         test messenger the first burn takes about 418k, later ones about 220k.
    uint64 internal constant BRIDGE_GAS_LIMIT = 700_000;
    /// @notice Most callbacks one tick sends again.
    uint256 internal constant MAX_RESENDS_PER_TICK = 4;
    /// @notice Settlements one tick looks at for a resend, from the oldest still waiting.
    uint256 internal constant SETTLE_SCAN = 8;
    /// @notice LP payouts one tick looks at, from the oldest still open.
    uint256 internal constant LP_SCAN = 4;
    /// @notice Reactive blocks before an aborted move is planned again.
    uint256 internal constant MOVE_RETRY_BLOCKS = 10;
    /// @notice Smallest moves: 0.001 gETH and 1 USDC, which also keeps CCTP's `maxFee` below the amount.
    uint256 internal constant MIN_MOVE_BASE = 1e15;
    uint256 internal constant MIN_MOVE_QUOTE = 1e6;
    /// @notice Smallest CCTP mint absorbed on its own when no USDC move is headed there; smaller ones wait for
    ///         the next absorb, which takes the hook's whole balance.
    uint256 internal constant MIN_FREE_ABSORB = 1e6;

    ISystemContract private constant SYSTEM = ISystemContract(payable(0x8888888888888888888888888888888888888888));
    /// @dev Reactive's wildcard topic.
    uint256 private constant IGNORE = 0xa65f96fc951c35ead38878e0f0b7a3c744a6f5ccc1476b313353ce31712313ad;
    /// @dev CCTP v2 `MintAndWithdraw(address indexed mintRecipient, uint256 amount, address indexed mintToken,
    ///      uint256 feeCollected)`.
    uint256 private constant MINT_AND_WITHDRAW = 0x50c55e915134d457debfa58eb6f4342956f8b0616d51a89a3659360178e1ab63;

    function init(Data storage s) internal {
        s.depositHead = 1;
        s.depositTail = 1;
        s.nextLpOp = 1;
        s.nextMoveId = 1;
        s.lpHead = 1;
        s.bridgeFeeBps = 2;
        s.bridgeFeeFlat = 70_000;
    }

    /// @notice Whether a deposit, a queued LP payout or a step of a move is waiting, from one slot. Cheap, and on
    ///         the generous side: a queued payout may be unable to move on yet (see `payoutsCanMove`).
    function waiting(Data storage s) internal view returns (bool) {
        return s.depositHead != s.depositTail || s.lpQueued != 0 || s.wake != 0;
    }

    /// @notice Whether a deposit or a step of a move needs a tick. Queued LP payouts are checked apart, by
    ///         `payoutsCanMove`.
    function due(Data storage s) internal view returns (bool) {
        return s.depositHead != s.depositTail || s.wake != 0;
    }

    /// @notice Whether a tick can move a queued LP payout on: its chain covers it now, or a move that would repay
    ///         what its chain owes can be planned (if only after an aborted move's pause). A payout waiting on a
    ///         move already under way, or on inventory no chain can spare, needs no tick: whatever changes that
    ///         arrives in a reaction of its own.
    function payoutsCanMove(Data storage s, Ledger.Data storage l) external view returns (bool) {
        uint64 id = s.lpHead;
        uint64 end = s.nextLpOp;
        uint64 payer = s.quotePayer;
        for (uint256 k = 0; k < LP_SCAN && id < end; ++k) {
            LpOp storage op = s.lpOps[id];
            if (op.state != LP_QUEUED || id++ == payer) continue;
            if (_covered(l, op)) return true;
            uint128[2] storage owed = l.deficit[op.chain];
            if (op.baseAmount != 0 && owed[Ledger.BASE] != 0 && _canStart(s, l, Ledger.BASE, op.chain)) return true;
            if (op.quoteAmount != 0 && owed[Ledger.QUOTE] != 0 && _canStart(s, l, Ledger.QUOTE, op.chain)) {
                return true;
            }
        }
        return false;
    }

    /// @notice What is burned on one chain and not yet credited on the other.
    function inFlight(Data storage s, uint256 asset) internal view returns (uint256) {
        Move storage m = s.moves[asset];
        uint8 phase = m.phase;
        if (phase != MOVE_BURNED && phase != MOVE_LANDING) return 0;
        return asset == Ledger.QUOTE ? m.amount - _held(s) : m.amount;
    }

    /// @dev The fee a USDC move the pool pays for set aside when it was planned: its whole `maxFee`, so nothing
    ///      that happens to the reserve meanwhile can leave the fee uncovered. A move a payout pays for holds none.
    function _held(Data storage s) private view returns (uint256) {
        return s.quotePayer == 0 ? s.quoteMaxFee : 0;
    }

    // ---------------------------------------------------------------- LP events

    /// @notice Records a deposit; its shares are minted once it has matured. A replay is ignored.
    // A Reactive block number fits 32 bits for well over a century; a key is an 8-bit chain over a 64-bit id.
    // forge-lint: disable-next-item(unsafe-typecast)
    function onDeposited(
        Data storage s,
        uint8 chain,
        uint64 depositId,
        address lp,
        uint128 baseAmount,
        uint128 quoteAmount
    ) external {
        uint256 key = _key(chain, depositId);
        if (s.deposits[key].state != 0) return;
        s.deposits[key] = Deposit(lp, chain, DEPOSIT_PENDING, uint32(block.number), baseAmount, quoteAmount);
        uint32 pos = s.depositTail;
        s.depositQueue[pos / 3][pos % 3] = uint72(key);
        s.depositTail = pos + 1;
    }

    /// @notice Burns `shares` now and owes the LP their part of both reserves on `chain`, unless they hold too few
    ///         shares (rejected, reason 1) or their part is below their minimums (rejected, reason 2; the shares
    ///         are never taken). A replay is ignored.
    // casting to 'uint128' is safe because each amount is a part of a 128-bit reserve
    // forge-lint: disable-next-item(unsafe-typecast)
    function onWithdrawRequested(
        Data storage s,
        Ledger.Data storage l,
        uint8 chain,
        uint64 withdrawId,
        address lp,
        uint128 shares,
        uint128 minBase,
        uint128 minQuote
    ) external {
        uint256 key = _key(chain, withdrawId);
        if (s.withdrawals[key] != 0) return;
        uint256 held = l.shares[lp];
        if (shares == 0 || held < shares) {
            s.withdrawals[key] = REJECTED;
            emit IGemelClearing.WithdrawRejected(chain, withdrawId, 1);
            return;
        }
        uint256 total = l.totalShares;
        uint256 baseAmount = FullMath.mulDiv(l.reserveBase, shares, total);
        uint256 quoteAmount = FullMath.mulDiv(l.reserveQuote, shares, total);
        if (baseAmount < minBase || quoteAmount < minQuote || baseAmount + quoteAmount == 0) {
            s.withdrawals[key] = REJECTED;
            emit IGemelClearing.WithdrawRejected(chain, withdrawId, 2);
            return;
        }
        l.shares[lp] = held - shares;
        l.totalShares = total - shares;
        emit IGemelClearing.SharesBurned(lp, shares);
        l.addReserves(-int256(baseAmount), -int256(quoteAmount));
        l.debit(chain, Ledger.BASE, baseAmount);
        l.debit(chain, Ledger.QUOTE, quoteAmount);
        s.withdrawals[key] = _owe(s, lp, chain, uint128(baseAmount), uint128(quoteAmount));
    }

    /// @notice The LP was paid. Accepted only from the chain the payout was sent to, and once.
    function onLpPaid(Data storage s, Outbox.Data storage o, uint8 chain, uint64 opId) external {
        if (!_ack(o, Outbox.PAY_LP, opId, chain)) return;
        s.lpOps[opId].state = LP_PAID;
        _advanceLpHead(s);
    }

    // ---------------------------------------------------------------- inventory events

    /// @notice The gETH is burned on the sending chain: it leaves that chain's books and is in flight until it is
    ///         minted on the other, once the burn has matured.
    // A Reactive block number fits 32 bits for well over a century.
    // forge-lint: disable-next-item(unsafe-typecast)
    function onTeleportedOut(
        Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        uint8 chain,
        uint64 id,
        uint128 amount
    ) external {
        if (!_ack(o, Outbox.TELEPORT_OUT, id, chain)) return;
        Move storage m = s.moves[Ledger.BASE];
        if (m.id != id || m.phase != MOVE_SENT) return;
        l.debit(chain, Ledger.BASE, amount);
        m.amount = amount;
        m.phase = MOVE_BURNED;
        m.readyBlock = uint32(block.number + MATURITY_BLOCKS);
        s.wake |= WAKE_TELEPORT_IN;
    }

    /// @notice The gETH is minted on the receiving chain: the move is done.
    function onTeleportedIn(
        Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        uint8 chain,
        uint64 id,
        uint128 amount
    ) external {
        if (!_ack(o, Outbox.TELEPORT_IN, id, chain)) return;
        l.credit(chain, Ledger.BASE, amount);
        Move storage m = s.moves[Ledger.BASE];
        if (m.id == id && m.phase == MOVE_LANDING) {
            _landed(s, l, Ledger.BASE, chain);
        } else {
            // A move written off with `abort` landed after all: found inventory, the pool's again.
            l.addReserves(int256(uint256(amount)), 0);
        }
    }

    /// @notice The sending chain refused the teleport and burned nothing: the move is dropped, to be planned again
    ///         later under a new id.
    function onTeleportFailed(Data storage s, Outbox.Data storage o, uint8 chain, uint64 id) external {
        if (!_ack(o, Outbox.TELEPORT_OUT, id, chain)) return;
        _abort(s, Ledger.BASE, id, MOVE_SENT);
    }

    /// @notice The USDC is burned on the sending chain for CCTP. It leaves that chain's books and is in flight
    ///         until its mint is absorbed on the other, unless that happened first.
    function onUsdcBridgedOut(
        Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        uint8 chain,
        uint64 id,
        uint128 amount
    ) external {
        if (!_ack(o, Outbox.BRIDGE_OUT, id, chain)) return;
        Move storage m = s.moves[Ledger.QUOTE];
        if (m.id != id || m.phase != MOVE_SENT) return;
        // Its mint already landed, and the whole move was booked then.
        if (m.flags & ABSORBED != 0) return _landed(s, l, Ledger.QUOTE, m.to);
        // The fee set aside at planning already left the sending chain.
        l.debit(chain, Ledger.QUOTE, amount - _held(s));
        m.amount = amount;
        m.phase = MOVE_BURNED;
    }

    /// @notice The sending chain refused the CCTP burn and its custody is unchanged: the move is dropped, to be
    ///         planned again later under a new id.
    ///         The fee set aside for it returns to the reserve. Should its "own" mint have landed already (someone
    ///         else's CCTP transfer of exactly its gross), that USDC stays as found inventory and the sending chain
    ///         gets back what was booked off it.
    function onBridgeFailed(Data storage s, Ledger.Data storage l, Outbox.Data storage o, uint8 chain, uint64 id)
        external
    {
        if (!_ack(o, Outbox.BRIDGE_OUT, id, chain)) return;
        Move storage m = s.moves[Ledger.QUOTE];
        if (m.id != id || m.phase != MOVE_SENT) return;
        uint256 back = m.flags & ABSORBED != 0 ? m.amount : _held(s);
        l.credit(chain, Ledger.QUOTE, back);
        // casting to 'int256' is safe because the amount is 128-bit
        // forge-lint: disable-next-line(unsafe-typecast)
        l.addReserves(0, int256(back));
        _abort(s, Ledger.QUOTE, id, MOVE_SENT);
    }

    /// @notice CCTP minted `amount` USDC (net of `fee`) into `chain`'s hook. The mint carries no id. It is the
    ///         move's own mint only if it is that lane's USDC, its gross is exactly what the move burned and its fee
    ///         is within the move's `maxFee`; anyone can relay a CCTP transfer to the hook, so nothing else is
    ///         taken for the move. Any other mint of at least `MIN_FREE_ABSORB` is absorbed on its own; smaller
    ///         ones wait for the next absorb.
    function onUsdcMinted(Data storage s, uint8 chain, address token, uint256 amount, uint256 fee) external {
        if (token == address(0) || token != s.usdc[chain]) return;
        Move storage m = s.moves[Ledger.QUOTE];
        uint8 flags = m.flags;
        if (
            m.phase != MOVE_NONE && m.to == chain && flags & (MINTED | ABSORBED) == 0 && amount + fee == m.amount
                && fee <= s.quoteMaxFee
        ) {
            m.flags = flags | MINTED;
        } else if (amount < MIN_FREE_ABSORB) {
            return;
        }
        // casting to 'uint8' is safe because a chain index is 0 or 1
        // forge-lint: disable-next-line(unsafe-typecast)
        s.wake |= uint8(1 << chain);
    }

    /// @notice The hook absorbed `amount` USDC, its whole balance: the authoritative credit to its chain. It holds
    ///         the USDC move headed there when it was requested for that move (same id; move and absorb ids share
    ///         one counter), or when the move's own mint was seen and this absorb took at least the burn less its
    ///         `maxFee`, as an absorb that ran after the mint does. Then the move lands, once: what CCTP kept on the
    ///         way comes out of the pool's USDC reserve. Any other USDC arriving this way is added to the reserve.
    ///         Every unit absorbed is credited once and every unit burned taken off once, in any order, so a Stuck
    ///         absorb that lands late, or is sent again, still lands the move exactly once.
    function onUsdcAbsorbed(
        Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        uint8 chain,
        uint64 id,
        uint128 amount
    ) external {
        if (!_ack(o, Outbox.ABSORB, id, chain)) return;
        if (s.absorbing[chain] == id) s.absorbing[chain] = 0;
        l.credit(chain, Ledger.QUOTE, amount);
        Move storage m = s.moves[Ledger.QUOTE];
        uint8 flags = m.flags;
        if (
            m.phase != MOVE_NONE && m.to == chain && flags & ABSORBED == 0
                && (m.id == id || (flags & MINTED != 0 && uint256(amount) + s.quoteMaxFee >= m.amount))
        ) {
            // The move lands. What CCTP kept on the way is paid by the payout the move was for; otherwise it comes
            // out of the fee set aside at planning, and the rest of that returns. If the burn is not reported yet,
            // it is booked now: the move's own mint shows it happened.
            uint256 sent = m.amount;
            uint256 held = _held(s);
            bool burned = m.phase == MOVE_BURNED;
            if (!burned) {
                l.debit(m.from, Ledger.QUOTE, sent - held);
                m.flags = flags | ABSORBED;
            }
            uint256 charged = sent > amount ? _chargePayer(s, l, chain, sent - amount) : 0;
            // casting to 'int256' is safe because every term is 128-bit
            // forge-lint: disable-next-line(unsafe-typecast)
            l.addReserves(0, int256(uint256(amount) + charged + held) - int256(sent));
            if (burned) _landed(s, l, Ledger.QUOTE, chain);
            return;
        }
        l.addReserves(0, int256(uint256(amount)));
    }

    // ---------------------------------------------------------------- tick

    /// @notice One tick's work besides clearing: the callbacks due for a resend if there are any, otherwise one
    ///         step: an absorb, a matured teleport, a deposit, an LP payout or a new inventory move.
    function work(
        Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        Book.Data storage b,
        ClearingState.Lane[2] storage lanes
    ) external {
        if (o.live != 0 && block.number >= o.resendAt && _resend(s, o, b, lanes)) return;
        _step(s, l, o, lanes);
    }

    /// @notice Sends a Stuck callback once more, as it was. It stays Stuck: the ticks do not wait for it.
    function retry(
        Data storage s,
        Outbox.Data storage o,
        Book.Data storage b,
        ClearingState.Lane[2] storage lanes,
        uint8 kind,
        uint64 id
    ) external {
        Outbox.Entry storage e = o.get(kind, id);
        uint8 attempts = e.attempts;
        if (e.kind == 0 || attempts & Outbox.STUCK == 0) revert NotStuck();
        _resendEntry(s, o, b, lanes, e, kind, id);
        uint8 sends = attempts & ~Outbox.STUCK;
        if (sends < ~Outbox.STUCK) ++sends;
        e.attempts = Outbox.STUCK | sends;
        // A Reactive block number fits 32 bits for well over a century.
        // forge-lint: disable-next-line(unsafe-typecast)
        e.sentBlock = uint32(block.number);
        emit IGemelClearing.CallbackSent(kind, id, e.chain, sends);
    }

    /// @notice Writes off a move whose landing never came: burned on its sending chain, never credited on the
    ///         other. Its in-flight amount leaves the reserve, and the asset may move again after a pause. Should
    ///         it land after all, it is credited as found inventory (a late absorb or teleport is still applied).
    ///         Only a move nothing else will land: gETH once its `teleportIn` was sent (while the burn matures,
    ///         the next ticks send it), USDC once its burn was reported. A USDC move made for a payout is borne by
    ///         that payout first, as its fee would have been. Refused if the rest is more than the reserve holds.
    function abort(Data storage s, Ledger.Data storage l, Outbox.Data storage o, uint256 asset) external {
        Move storage m = s.moves[asset];
        uint8 phase = m.phase;
        if (phase != (asset == Ledger.BASE ? MOVE_LANDING : MOVE_BURNED)) revert NotInFlight();
        (uint64 id, uint128 amount, uint8 to) = (m.id, m.amount, m.to);
        if (asset == Ledger.BASE) {
            if (amount > l.reserveBase) revert ReserveTooSmall();
            // Stop waiting for the teleportIn; a late acknowledgement is still applied.
            Outbox.Entry storage e = o.get(Outbox.TELEPORT_IN, id);
            if (Outbox.isLive(e)) o.markStuck(e);
            l.addReserves(-int256(uint256(amount)), 0);
        } else {
            uint256 lost = amount - _held(s);
            uint256 rest = lost - _chargePayer(s, l, to, lost);
            if (rest > l.reserveQuote) revert ReserveTooSmall();
            // casting to 'int256' is safe because the rest is at most a 128-bit amount
            // forge-lint: disable-next-line(unsafe-typecast)
            l.addReserves(0, -int256(rest));
        }
        _abort(s, asset, id, phase);
        // casting to 'uint8' is safe because an asset index is 0 or 1
        // forge-lint: disable-next-line(unsafe-typecast)
        emit IGemelClearing.MoveAborted(uint8(asset), id, amount);
    }

    /// @notice An undone fill must give back `gap` more of `asset` than the pool holds: LPs left while the fill was
    ///         unconfirmed, and their payouts were valued with it in the reserves. Queued payouts, oldest first, give
    ///         back what they can of that asset; their chains owe that much less. What no queued payout covers is
    ///         left to the reserve.
    // casting to 'uint128' is safe because each cut is at most a 128-bit leg
    // forge-lint: disable-next-item(unsafe-typecast)
    function clawBack(Data storage s, Ledger.Data storage l, uint256 asset, uint256 gap) external {
        uint64 id = s.lpHead;
        uint64 end = s.nextLpOp;
        uint64 payer = s.quotePayer;
        for (uint256 k = 0; k < LP_SCAN && id < end && gap != 0; ++k) {
            LpOp storage op = s.lpOps[id];
            // The payout a USDC move is under way for keeps its USDC leg for that move's fee.
            if (op.state == LP_QUEUED && !(asset == Ledger.QUOTE && id == payer)) {
                uint128 leg = asset == Ledger.BASE ? op.baseAmount : op.quoteAmount;
                uint256 cut = leg < gap ? leg : gap;
                if (cut != 0) {
                    if (asset == Ledger.BASE) op.baseAmount = leg - uint128(cut);
                    else op.quoteAmount = leg - uint128(cut);
                    l.credit(op.chain, asset, cut);
                    if (asset == Ledger.BASE) l.addReserves(int256(cut), 0);
                    else l.addReserves(0, int256(cut));
                    gap -= cut;
                    emit IGemelClearing.LpPayoutClawedBack(id, uint8(asset), uint128(cut));
                }
            }
            ++id;
        }
    }

    /// @notice Subscribes to every event of a chain's hook, and to CCTP mints into that hook.
    // Each subscription is a call of its own on purpose.
    // forge-lint: disable-next-item(calls-loop)
    function subscribeLane(uint256 chainId, address hook, address messenger) external {
        bytes32[14] memory topics = [
            IGemelHook.OrderPlaced.selector,
            IGemelHook.OrderReclaimed.selector,
            IGemelHook.SettlementApplied.selector,
            IGemelHook.FillSkipped.selector,
            IGemelHook.LiquidityDeposited.selector,
            IGemelHook.WithdrawRequested.selector,
            IGemelHook.LpPaid.selector,
            IGemelHook.LpPayFailed.selector,
            IGemelHook.TeleportedOut.selector,
            IGemelHook.TeleportedIn.selector,
            IGemelHook.TeleportFailed.selector,
            IGemelHook.UsdcBridgedOut.selector,
            IGemelHook.UsdcAbsorbed.selector,
            IGemelHook.BridgeFailed.selector
        ];
        for (uint256 i; i < topics.length; ++i) {
            SYSTEM.subscribe(chainId, hook, uint256(topics[i]), IGNORE, IGNORE, IGNORE);
        }
        SYSTEM.subscribe(chainId, messenger, MINT_AND_WITHDRAW, uint256(uint160(hook)), IGNORE, IGNORE);
    }

    /// @notice Sets the USDC a lane's CCTP messenger mints, once.
    function setUsdc(Data storage s, uint8 chain, address token) external {
        if (s.usdc[chain] != address(0)) revert UsdcAlreadySet();
        s.usdc[chain] = token;
    }

    // ---------------------------------------------------------------- resend

    /// @dev Where a resend scan stands: resends left this tick, the earliest block another entry falls due, and
    ///      whether anything was sent.
    struct Scan {
        uint256 budget;
        uint256 next;
        bool sent;
    }

    /// @dev Sends again every callback past its timeout, up to `MAX_RESENDS_PER_TICK`, and gives up those past
    ///      their last try. Looks at the oldest settlements still waiting, the oldest LP payouts, and each move's
    ///      and each chain's absorb's current callback.
    // casting to 'uint32' is safe because the block is a Reactive block number
    // forge-lint: disable-next-item(unsafe-typecast)
    function _resend(Data storage s, Outbox.Data storage o, Book.Data storage b, ClearingState.Lane[2] storage lanes)
        private
        returns (bool)
    {
        Scan memory sc = Scan(MAX_RESENDS_PER_TICK, block.number + Outbox.ACK_TIMEOUT_BLOCKS, false);

        uint64 head = o.settleHead;
        uint64 end = o.nextSettleId;
        uint64 id = head;
        bool front = true;
        for (uint256 k = 0; k < SETTLE_SCAN && id < end; ++k) {
            Outbox.Entry storage e = o.get(Outbox.SETTLE, id);
            if (Outbox.isLive(e)) {
                front = false;
                _visit(s, o, b, lanes, sc, e, Outbox.SETTLE, id);
            }
            // Everything before the first settlement still waiting is done with.
            if (front) head = id + 1;
            ++id;
        }
        if (head != o.settleHead) o.settleHead = head;
        // More settlements than the scan reached: look again on the next tick.
        if (id < end) sc.next = block.number + 1;

        _advanceLpHead(s);
        id = s.lpHead;
        end = s.nextLpOp;
        for (uint256 k = 0; k < LP_SCAN && id < end; ++k) {
            if (s.lpOps[id].state == LP_SENT) _visitId(s, o, b, lanes, sc, Outbox.PAY_LP, id);
            ++id;
        }

        Move storage m = s.moves[Ledger.BASE];
        if (m.phase == MOVE_SENT) _visitId(s, o, b, lanes, sc, Outbox.TELEPORT_OUT, m.id);
        else if (m.phase == MOVE_LANDING) _visitId(s, o, b, lanes, sc, Outbox.TELEPORT_IN, m.id);
        m = s.moves[Ledger.QUOTE];
        if (m.phase == MOVE_SENT) _visitId(s, o, b, lanes, sc, Outbox.BRIDGE_OUT, m.id);
        for (uint256 c; c < 2; ++c) {
            uint64 a = s.absorbing[c];
            if (a != 0) _visitId(s, o, b, lanes, sc, Outbox.ABSORB, a);
        }

        o.resendAt = uint32(sc.next);
        return sc.sent;
    }

    function _visitId(
        Data storage s,
        Outbox.Data storage o,
        Book.Data storage b,
        ClearingState.Lane[2] storage lanes,
        Scan memory sc,
        uint8 kind,
        uint64 id
    ) private {
        Outbox.Entry storage e = o.get(kind, id);
        if (Outbox.isLive(e)) _visit(s, o, b, lanes, sc, e, kind, id);
    }

    /// @dev One live entry: not yet due, sent again, or given up.
    function _visit(
        Data storage s,
        Outbox.Data storage o,
        Book.Data storage b,
        ClearingState.Lane[2] storage lanes,
        Scan memory sc,
        Outbox.Entry storage e,
        uint8 kind,
        uint64 id
    ) private {
        uint256 dueAt = uint256(e.sentBlock) + Outbox.ACK_TIMEOUT_BLOCKS;
        if (block.number < dueAt) {
            if (dueAt < sc.next) sc.next = dueAt;
            return;
        }
        if (e.attempts >= 1 + Outbox.MAX_RESENDS) {
            o.markStuck(e);
            emit IGemelClearing.CallbackStuck(kind, id);
            if (kind == Outbox.PAY_LP) {
                s.lpOps[id].state = LP_STUCK;
            } else if (kind == Outbox.ABSORB && s.absorbing[e.chain] == id) {
                // Later mints there may be absorbed again. This one still lands its move once if it ever does; so
                // does any later absorb that sweeps the move's USDC.
                s.absorbing[e.chain] = 0;
            }
            return;
        }
        if (sc.budget == 0) {
            sc.next = block.number + 1;
            return;
        }
        --sc.budget;
        _resendEntry(s, o, b, lanes, e, kind, id);
        emit IGemelClearing.CallbackSent(kind, id, e.chain, Outbox.resent(e));
        sc.sent = true;
    }

    /// @dev Rebuilds a callback's payload from storage and requests it again.
    // casting to 'uint128' is safe because `ref` holds a 64-bit fee
    // forge-lint: disable-next-item(unsafe-typecast)
    function _resendEntry(
        Data storage s,
        Outbox.Data storage o,
        Book.Data storage b,
        ClearingState.Lane[2] storage lanes,
        Outbox.Entry storage e,
        uint8 kind,
        uint64 id
    ) private {
        uint64 gasLimit = CALLBACK_GAS_LIMIT;
        bytes memory payload;
        if (kind == Outbox.SETTLE) {
            (, uint64 batch, uint256 priceX96, Fill[] memory fills) = o.settlement(b, id);
            gasLimit = Outbox.settleGas(fills.length);
            payload = abi.encodeCall(IGemelHook.settle, (address(0), id, batch, priceX96, fills));
        } else if (kind == Outbox.PAY_LP) {
            LpOp storage op = s.lpOps[id];
            payload = abi.encodeCall(IGemelHook.payLp, (address(0), id, op.lp, op.baseAmount, op.quoteAmount));
        } else if (kind == Outbox.TELEPORT_OUT) {
            payload = abi.encodeCall(IGemelHook.teleportOut, (address(0), id, e.data));
        } else if (kind == Outbox.TELEPORT_IN) {
            payload = abi.encodeCall(IGemelHook.teleportIn, (address(0), id, e.data));
        } else if (kind == Outbox.BRIDGE_OUT) {
            gasLimit = BRIDGE_GAS_LIMIT;
            payload = abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), id, e.data, uint128(e.ref)));
        } else {
            payload = abi.encodeCall(IGemelHook.absorbUsdc, (address(0), id));
        }
        _request(lanes, e.chain, gasLimit, payload);
    }

    // ---------------------------------------------------------------- one step

    /// @dev The first of these that has something to do: absorb minted USDC, mint a matured gETH burn, mature a
    ///      deposit, pay an LP, start an inventory move.
    function _step(Data storage s, Ledger.Data storage l, Outbox.Data storage o, ClearingState.Lane[2] storage lanes)
        private
    {
        uint8 wake = s.wake;
        for (uint8 c; c < 2; ++c) {
            if (wake & (1 << c) != 0 && s.absorbing[c] == 0) {
                _absorb(s, o, lanes, c);
                return;
            }
        }
        Move storage m = s.moves[Ledger.BASE];
        if (m.phase == MOVE_BURNED && block.number >= m.readyBlock) {
            _teleportIn(s, o, lanes, m);
            return;
        }
        if (_mature(s, l)) return;
        if (_payLp(s, l, o, lanes)) return;
        if (_rebalance(s, l, o, lanes, Ledger.BASE)) return;
        _rebalance(s, l, o, lanes, Ledger.QUOTE);
    }

    /// @dev Asks `chain`'s hook to absorb the USDC CCTP minted into it: for the USDC move headed there, under that
    ///      move's id, or else under a fresh one.
    function _absorb(Data storage s, Outbox.Data storage o, ClearingState.Lane[2] storage lanes, uint8 chain) private {
        Move storage m = s.moves[Ledger.QUOTE];
        uint64 id;
        uint8 flags = m.flags;
        if (m.phase != MOVE_NONE && m.to == chain && flags & (MINTED | BOUND | ABSORBED) == MINTED) {
            id = m.id;
            m.flags = flags | BOUND;
        } else {
            id = s.nextMoveId++;
        }
        s.absorbing[chain] = id;
        s.wake &= ~uint8(1 << chain);
        _request(lanes, chain, CALLBACK_GAS_LIMIT, abi.encodeCall(IGemelHook.absorbUsdc, (address(0), id)));
        _sent(o, Outbox.ABSORB, id, chain, 0, 0);
    }

    function _teleportIn(Data storage s, Outbox.Data storage o, ClearingState.Lane[2] storage lanes, Move storage m)
        private
    {
        m.phase = MOVE_LANDING;
        s.wake &= ~WAKE_TELEPORT_IN;
        (uint64 id, uint8 to, uint128 amount) = (m.id, m.to, m.amount);
        _request(lanes, to, CALLBACK_GAS_LIMIT, abi.encodeCall(IGemelHook.teleportIn, (address(0), id, amount)));
        _sent(o, Outbox.TELEPORT_IN, id, to, 0, amount);
    }

    /// @dev Mints the shares of the oldest deposit once it has matured. The first deposit sets the reserves and the
    ///      price; a later one gets `min(b·T/Rb, q·T/Rq)` shares, and the pool takes only what those are worth,
    ///      rounded up. Whatever it does not take, everything when no shares are due, is refunded on the deposit's
    ///      chain.
    // casting to 'uint128' is safe because each refund is part of a 128-bit deposit
    // forge-lint: disable-next-item(unsafe-typecast)
    function _mature(Data storage s, Ledger.Data storage l) private returns (bool) {
        uint32 pos = s.depositHead;
        if (pos == s.depositTail) return false;
        Deposit storage d = s.deposits[s.depositQueue[pos / 3][pos % 3]];
        if (block.number < uint256(d.arrivalBlock) + MATURITY_BLOCKS) return false;
        s.depositHead = pos + 1;
        d.state = DEPOSIT_MATURED;
        (address lp, uint8 chain, uint128 b, uint128 q) = (d.lp, d.chain, d.baseAmount, d.quoteAmount);

        (uint256 minted, uint256 usedB, uint256 usedQ) = _shares(l, b, q);
        if (minted != 0) {
            l.shares[lp] += minted;
            l.addReserves(int256(usedB), int256(usedQ));
            l.credit(chain, Ledger.BASE, usedB);
            l.credit(chain, Ledger.QUOTE, usedQ);
            emit IGemelClearing.SharesMinted(lp, minted);
        }
        if (b > usedB || q > usedQ) _owe(s, lp, chain, uint128(b - usedB), uint128(q - usedQ));
        return true;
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

    /// @dev Sends the oldest LP payout its chain can cover: one owing nothing of either asset it pays. A chain
    ///      that owes has its inventory on the way (a deficit always calls for a move).
    function _payLp(Data storage s, Ledger.Data storage l, Outbox.Data storage o, ClearingState.Lane[2] storage lanes)
        private
        returns (bool)
    {
        if (s.lpQueued == 0) return false;
        _advanceLpHead(s);
        uint64 id = s.lpHead;
        uint64 end = s.nextLpOp;
        uint64 payer = s.quotePayer;
        for (uint256 k = 0; k < LP_SCAN && id < end; ++k) {
            LpOp storage op = s.lpOps[id];
            // A payout a USDC move is bringing USDC for waits for it: the move's fee comes out of it.
            if (op.state == LP_QUEUED && id != payer && _covered(l, op)) {
                _sendPayout(s, o, lanes, op, id);
                return true;
            }
            ++id;
        }
        return false;
    }

    /// @dev Moves the LP head past payouts already paid or given up, a bounded number at a time.
    function _advanceLpHead(Data storage s) private {
        uint64 head = s.lpHead;
        uint64 end = s.nextLpOp;
        uint64 id = head;
        for (uint256 k = 0; k < LP_SCAN && id < end; ++k) {
            uint8 state = s.lpOps[id].state;
            if (state != LP_PAID && state != LP_STUCK) break;
            ++id;
        }
        if (id != head) s.lpHead = id;
    }

    function _covered(Ledger.Data storage l, LpOp storage op) private view returns (bool) {
        uint128[2] storage owed = l.deficit[op.chain];
        return (op.baseAmount == 0 || owed[Ledger.BASE] == 0) && (op.quoteAmount == 0 || owed[Ledger.QUOTE] == 0);
    }

    function _sendPayout(
        Data storage s,
        Outbox.Data storage o,
        ClearingState.Lane[2] storage lanes,
        LpOp storage op,
        uint64 id
    ) private {
        op.state = LP_SENT;
        --s.lpQueued;
        uint8 chain = op.chain;
        _request(
            lanes,
            chain,
            CALLBACK_GAS_LIMIT,
            abi.encodeCall(IGemelHook.payLp, (address(0), id, op.lp, op.baseAmount, op.quoteAmount))
        );
        _sent(o, Outbox.PAY_LP, id, chain, 0, 0);
    }

    /// @dev The inventory policy for one asset, when no move of it is in progress. A chain that owes the asset or
    ///      was found short of it is served before one that is merely below the watermark.
    // casting to 'uint8' is safe because chain indexes are 0 and 1
    // forge-lint: disable-next-item(unsafe-typecast)
    function _rebalance(
        Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        ClearingState.Lane[2] storage lanes,
        uint256 asset
    ) private returns (bool) {
        Move storage m = s.moves[asset];
        if (m.phase != MOVE_NONE || block.number < m.readyBlock) return false;
        for (uint256 pass; pass < 2; ++pass) {
            for (uint256 to; to < 2; ++to) {
                bool forced = l.deficit[to][asset] != 0 || l.shortfall[to][asset] != 0;
                if (forced != (pass == 0)) continue;
                (uint256 amount, uint64 payer, bool dust) = _plannable(s, l, asset, to);
                if (dust) {
                    _waive(s, l, payer);
                    return true;
                }
                if (amount == 0) continue;
                _startMove(s, l, o, lanes, asset, uint8(1 - to), uint8(to), amount, payer);
                return true;
            }
        }
        return false;
    }

    /// @dev The move of `asset` to chain `to` the policy would start now, by size; 0 for none. USDC moves only
    ///      once both lanes' USDC is known, and never for an amount CCTP would refuse (its fee not below it).
    ///      A chain that owes USDC to a queued payout gets a move of just what it owes, paid for by that payout
    ///      (`payer`), which must cover the move's `maxFee`; a payout too small for that is `dust`, and gives up
    ///      what its chain owes it instead. Any other USDC move is the pool's, and its `maxFee` must not exceed
    ///      the USDC reserve.
    function _plannable(Data storage s, Ledger.Data storage l, uint256 asset, uint256 to)
        private
        view
        returns (uint256 amount, uint64 payer, bool dust)
    {
        if (asset == Ledger.BASE) {
            amount = _moveSize(l, asset, to);
        } else if (s.usdc[0] != address(0) && s.usdc[1] != address(0)) {
            if (l.deficit[to][Ledger.QUOTE] != 0) payer = _quotePayer(s, to);
            if (payer != 0) {
                amount = _payerMoveSize(l, to);
                uint256 fee = _maxFee(s, amount);
                if (amount == 0) payer = 0;
                else dust = fee >= amount || fee > s.lpOps[payer].quoteAmount;
                if (dust) amount = 0;
            } else {
                amount = _moveSize(l, asset, to);
                // The pool sets the whole `maxFee` aside at once: from its reserve, and from the sending chain
                // beside the amount.
                uint256 poolFee = _maxFee(s, amount);
                uint256 source = l.custody[1 - to][Ledger.QUOTE];
                uint256 keep = l.shortfall[1 - to][Ledger.QUOTE];
                source = source > keep ? source - keep : 0;
                if (amount + poolFee > source) amount = source > poolFee ? source - poolFee : 0;
                poolFee = _maxFee(s, amount);
                if (amount < MIN_MOVE_QUOTE || poolFee >= amount || poolFee > l.reserveQuote) amount = 0;
            }
        }
    }

    /// @dev Whether a tick can act toward chain `to` for `asset`: start a move (none of that asset under way, and
    ///      one worth sending), or waive a payout too small to bring. An aborted move's pause does not count
    ///      against it; the tick waits it out.
    function _canStart(Data storage s, Ledger.Data storage l, uint256 asset, uint256 to) private view returns (bool) {
        if (s.moves[asset].phase != MOVE_NONE) return false;
        (uint256 amount,, bool dust) = _plannable(s, l, asset, to);
        return amount != 0 || dust;
    }

    /// @dev The oldest queued payout on chain `to` with a USDC leg: the one a USDC move there would be for.
    function _quotePayer(Data storage s, uint256 to) private view returns (uint64) {
        uint64 id = s.lpHead;
        uint64 end = s.nextLpOp;
        for (uint256 k = 0; k < LP_SCAN && id < end; ++k) {
            LpOp storage op = s.lpOps[id];
            if (op.state == LP_QUEUED && op.chain == to && op.quoteAmount != 0) return id;
            ++id;
        }
        return 0;
    }

    /// @dev A payout's USDC move: what chain `to` owes, at least the minimum move, at most what the other chain
    ///      holds beyond its own shortfall.
    function _payerMoveSize(Ledger.Data storage l, uint256 to) private view returns (uint256 want) {
        want = l.deficit[to][Ledger.QUOTE];
        if (want < MIN_MOVE_QUOTE) want = MIN_MOVE_QUOTE;
        uint256 source = l.custody[1 - to][Ledger.QUOTE];
        uint256 keep = l.shortfall[1 - to][Ledger.QUOTE];
        source = source > keep ? source - keep : 0;
        if (want > source) want = source < MIN_MOVE_QUOTE ? 0 : source;
    }

    /// @dev Takes `fee` out of the USDC leg of the payout the USDC move in progress was made for, as far as the leg
    ///      goes: the payout owes less, so its chain does too. Returns what was taken; the pool bears the rest.
    // casting to 'uint128' is safe because the charge is at most a 128-bit leg
    // forge-lint: disable-next-item(unsafe-typecast)
    function _chargePayer(Data storage s, Ledger.Data storage l, uint8 to, uint256 fee)
        private
        returns (uint256 charged)
    {
        uint64 payer = s.quotePayer;
        if (payer == 0) return 0;
        LpOp storage op = s.lpOps[payer];
        if (op.state != LP_QUEUED) return 0;
        uint128 leg = op.quoteAmount;
        charged = fee < leg ? fee : leg;
        if (charged == 0) return 0;
        op.quoteAmount = leg - uint128(charged);
        l.credit(to, Ledger.QUOTE, charged);
        emit IGemelClearing.LpBridgeFeeCharged(payer, uint128(charged));
    }

    /// @dev A payout whose USDC leg is too small to be worth a CCTP move gives up what its chain owes it of that
    ///      leg; the pool keeps that USDC where it is. The payout is then covered and goes out with the rest.
    // casting to 'uint128' is safe because the cut is at most a 128-bit leg
    // forge-lint: disable-next-item(unsafe-typecast)
    function _waive(Data storage s, Ledger.Data storage l, uint64 payer) private {
        LpOp storage op = s.lpOps[payer];
        uint8 chain = op.chain;
        uint128 leg = op.quoteAmount;
        uint256 owed = l.deficit[chain][Ledger.QUOTE];
        uint256 cut = owed < leg ? owed : leg;
        op.quoteAmount = leg - uint128(cut);
        l.credit(chain, Ledger.QUOTE, cut);
        l.addReserves(0, int256(cut));
        emit IGemelClearing.LpBridgeFeeCharged(payer, uint128(cut));
    }

    /// @dev The CCTP `maxFee` offered for a burn of `amount`, at most what an outbox entry can hold.
    function _maxFee(Data storage s, uint256 amount) private view returns (uint256 fee) {
        fee = amount * s.bridgeFeeBps / 10_000 + s.bridgeFeeFlat;
        if (fee > type(uint64).max) fee = type(uint64).max;
    }

    /// @dev How much of `asset` chain `to` should get from the other chain now; 0 for none. A chain below the
    ///      watermark (a quarter of the asset's inventory across both chains, net of what they owe), one that owes
    ///      the asset, or one found short of it, gets enough to repay what it owes and reach its target share, and
    ///      at least what it was found short. The sending chain gives only what it holds beyond its own shortfall.
    ///      A chain that owes or is short gets at least the minimum move; a watermark move smaller than that waits.
    function _moveSize(Ledger.Data storage l, uint256 asset, uint256 to) private view returns (uint256 want) {
        uint256 have = l.custody[to][asset];
        uint256 source = l.custody[1 - to][asset];
        uint256 owed = l.deficit[to][asset];
        uint256 short = l.shortfall[to][asset];
        bool forced = owed != 0 || short != 0;
        uint256 total = have + source;
        uint256 debts = owed + l.deficit[1 - to][asset];
        total = total > debts ? total - debts : 0;
        if (!forced && have * 4 >= total) return 0;
        uint256 keep = l.shortfall[1 - to][asset];
        source = source > keep ? source - keep : 0;
        if (source == 0) return 0;
        want = _target(l, to, asset, total) + owed;
        want = want > have ? want - have : 0;
        if (short > want) want = short;
        uint256 least = asset == Ledger.BASE ? MIN_MOVE_BASE : MIN_MOVE_QUOTE;
        if (want < least) {
            if (!forced) return 0;
            want = least;
        }
        if (want > source) want = source < least ? 0 : source;
    }

    /// @dev `to`'s target share of `total`: its share of the payout averages, clamped to [25%, 75%].
    function _target(Ledger.Data storage l, uint256 to, uint256 asset, uint256 total) private view returns (uint256) {
        uint256 mine = l.demand[to][asset];
        uint256 theirs = l.demand[1 - to][asset];
        uint256 t = FullMath.mulDiv(total, mine, mine + theirs);
        uint256 low = total / 4;
        uint256 high = total - low;
        return t < low ? low : t > high ? high : t;
    }

    // casting to 'uint128' is safe because the amount is at most a 128-bit custody; to 'uint64', because it is capped
    // forge-lint: disable-next-item(unsafe-typecast)
    function _startMove(
        Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        ClearingState.Lane[2] storage lanes,
        uint256 asset,
        uint8 from,
        uint8 to,
        uint256 amount,
        uint64 payer
    ) private {
        // The policy has acted on what the receiving chain was found short; batches still short record it again.
        // The sending chain keeps its own shortfall, and with it what it holds against that need.
        l.shortfall[to][asset] = 0;
        uint64 id = s.nextMoveId++;
        s.moves[asset] = Move(uint128(amount), id, 0, from, to, MOVE_SENT, 0);
        if (asset == Ledger.BASE) {
            _request(
                lanes,
                from,
                CALLBACK_GAS_LIMIT,
                abi.encodeCall(IGemelHook.teleportOut, (address(0), id, uint128(amount)))
            );
            _sent(o, Outbox.TELEPORT_OUT, id, from, 0, amount);
        } else {
            uint256 maxFee = _maxFee(s, amount);
            s.quoteMaxFee = uint64(maxFee);
            s.quotePayer = payer;
            if (payer == 0) {
                // A move the pool pays for sets its whole fee aside now, off the sending chain and the reserve.
                l.debit(from, Ledger.QUOTE, maxFee);
                l.addReserves(0, -int256(maxFee));
            }
            _request(
                lanes,
                from,
                BRIDGE_GAS_LIMIT,
                abi.encodeCall(IGemelHook.bridgeUsdcOut, (address(0), id, uint128(amount), uint128(maxFee)))
            );
            _sent(o, Outbox.BRIDGE_OUT, id, from, uint64(maxFee), amount);
        }
        emit IGemelClearing.InventoryMove(uint8(asset), from, to, uint128(amount), id);
    }

    // ---------------------------------------------------------------- helpers

    function _owe(Data storage s, address lp, uint8 chain, uint128 baseAmount, uint128 quoteAmount)
        private
        returns (uint64 opId)
    {
        opId = s.nextLpOp++;
        s.lpOps[opId] = LpOp(lp, chain, LP_QUEUED, baseAmount, quoteAmount);
        ++s.lpQueued;
        emit IGemelClearing.LpPayoutQueued(opId, lp, chain, baseAmount, quoteAmount);
    }

    /// @dev Closes the entry an acknowledgement answers, if it is ours: present and sent to that chain.
    function _ack(Outbox.Data storage o, uint8 kind, uint64 id, uint8 chain) private returns (bool) {
        Outbox.Entry storage e = o.get(kind, id);
        if (e.kind == 0 || e.chain != chain) return false;
        o.close(kind, id);
        return true;
    }

    /// @dev Drops move `id` if it is in `phase`, and holds the asset's next move back for a while.
    // A Reactive block number fits 32 bits for well over a century.
    // forge-lint: disable-next-item(unsafe-typecast)
    function _abort(Data storage s, uint256 asset, uint64 id, uint8 phase) private {
        Move storage m = s.moves[asset];
        if (m.id != id || m.phase != phase) return;
        s.moves[asset] = Move(0, 0, uint32(block.number + MOVE_RETRY_BLOCKS), 0, 0, MOVE_NONE, 0);
        if (asset == Ledger.QUOTE) s.quotePayer = 0;
    }

    /// @dev A move has landed on `chain`: the shortfall it answered is cleared and the asset may move again.
    function _landed(Data storage s, Ledger.Data storage l, uint256 asset, uint8 chain) private {
        l.shortfall[chain][asset] = 0;
        delete s.moves[asset];
        if (asset == Ledger.QUOTE) s.quotePayer = 0;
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
