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
import {LpOps} from "./LpOps.sol";
import {Outbox} from "./Outbox.sol";

/// @title Gemel operations
/// @notice What a Cron1 tick does besides clearing orders: sending lost callbacks again, minting LP shares for
///         matured deposits, paying LPs out, and moving inventory between the two chains to wherever trading needs
///         it (gETH by teleport, USDC over CCTP v2).
/// @dev A linked library: the clearing contract runs these functions on its own storage and under its own address,
///      so every event and callback request comes from the clearing contract, while this code does not count
///      against the clearing contract's size.
///
///      Books. A deposit is credited to its chain's inventory and the reserves when it matures, by what the pool
///      takes; the part it does not take stays out of the books until it is refunded. A withdrawal is valued only
///      while no settlement is open, so no fill it was valued with can be undone after it; it then comes out of the
///      reserves and is paid from what the asked chain holds, the rest from what the other chain holds, to the same
///      LP. It never moves inventory and never pays a bridge fee. A move takes its amount off the sending chain when
///      it is planned and puts it on the receiving chain when it lands; in between it is in flight. A USDC move also
///      sets its whole CCTP `maxFee` aside from the reserve when it is planned, and what CCTP does not take comes
///      back when it lands. So across the chains, inventory less deficits plus what is in flight always equals the
///      reserves, and no fee or payout can take a reserve below zero.
// The only external call anywhere below is the system contract's callback request, which never calls back.
// forge-lint: disable-start(reentrancy-events)
library Operations {
    using Book for Book.Data;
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

    /// @notice A payout owed to an LP on one chain: (part of) a withdrawal, or the part of a deposit the pool did not
    ///         take. Its id is the `opId` of its `payLp` callback.
    struct LpOp {
        address lp;
        uint8 chain;
        uint8 state;
        uint128 baseAmount;
        uint128 quoteAmount;
    }

    /// @notice A withdraw request waiting for the open settlements to close before it is valued.
    struct Exit {
        address lp;
        uint8 chain;
        uint64 withdrawId;
        uint128 shares;
        uint128 minBase;
        uint128 minQuote;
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
        // One slot: what keeps Cron1 on besides orders and callbacks.
        uint32 depositHead;
        uint32 depositTail;
        uint32 lpQueued;
        uint8 wake;
        uint64 nextLpOp;
        uint32 exitHead;
        uint32 exitTail;
        // One slot.
        /// @dev Positions in `sentQueue`: the oldest sent payout not yet known paid or Stuck, and the next free.
        uint32 sentHead;
        uint32 sentTail;
        /// @dev The payout class `_payLp` looks at first: the one after the class it served last.
        uint8 payNext;
        /// @dev Bit `chain` set once a deposit has joined the pool there. Until both are, the pool is still being
        ///      seeded and no watermark move is made. The bits are never cleared: should every LP leave and the pool
        ///      be seeded again chain by chain, watermark moves may start before the second chain's deposit lands.
        uint8 seeded;
        uint16 bridgeFeeBps;
        uint32 bridgeFeeFlat;
        /// @dev The `maxFee` offered with the USDC move in progress, fixed and set aside from the reserve when it
        ///      was planned: what its own mint's fee is held to and what an absorb that lands it is measured against.
        uint64 quoteMaxFee;
        uint64 nextMoveId;
        /// @dev Per chain, the absorb waiting for its acknowledgement there; 0 for none.
        uint64[2] absorbing;
        /// @dev Per asset (as in `Asset`), its move in progress.
        Move[2] moves;
        /// @dev Deposits in arrival order: position `p` at `depositQueue[p / 3][p % 3]`, three keys per slot.
        mapping(uint256 word => uint72[3]) depositQueue;
        mapping(uint256 key => Deposit) deposits;
        mapping(uint64 opId => LpOp) lpOps;
        /// @dev Withdraw request (by chain and the hook's id) to the first payout it became, `WAITING` while it is
        ///      queued, or `REJECTED`.
        mapping(uint256 key => uint64) withdrawals;
        /// @dev Per chain, the USDC its CCTP messenger mints. Mints of anything else are ignored, and no USDC
        ///      moves until both are set.
        address[2] usdc;
        /// @dev Withdraw requests waiting to be valued, in arrival order, by position.
        mapping(uint32 pos => Exit) exits;
        /// @dev Queued payouts by class `chain * 4 + legs` (legs: bit 0 gETH, bit 1 USDC), one queue per class: its
        ///      head at `payEnds[2 * class]`, its tail at `payEnds[2 * class + 1]`; a chain's four classes share a
        ///      slot. Every payout of a class is covered or none is, so none waits behind one that cannot be paid.
        uint32[16] payEnds;
        /// @dev Position `p` of class `k` at `payQueue[k << 32 | p / 4][p % 4]`, four payout ids per slot.
        mapping(uint256 word => uint64[4]) payQueue;
        /// @dev Payouts in the order their `payLp` was first sent, for the resend scan: position `p` at
        ///      `sentQueue[p / 4][p % 4]`.
        mapping(uint256 word => uint64[4]) sentQueue;
        /// @dev While nonzero, the last block of the current LP hold: the order flow yields so the open settlements
        ///      drain and a waiting LP exit or deposit can go. See `LpOps.holdForLp`.
        uint32 lpHoldUntil;
        /// @dev Whether the next LP step tries a waiting withdraw request before a maturing deposit; flips each time
        ///      one of them goes.
        bool exitFirst;
        /// @dev Per LP, whether a withdraw request of theirs is waiting in the queue: only one may. The last field
        ///      of `_ops`, itself the last storage variable of `ClearingState`, so it only extends the layout.
        mapping(address lp => bool) exitWaiting;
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
    /// @notice Burned on `from`. gETH matures before it is minted; USDC waits for CCTP's mint.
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
    uint64 internal constant WAITING = type(uint64).max - 1;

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
    /// @notice Sent LP payouts one tick looks at for a resend, from the oldest still waiting.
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
        s.exitHead = 1;
        s.exitTail = 1;
        s.nextLpOp = 1;
        s.nextMoveId = 1;
        s.bridgeFeeBps = 2;
        s.bridgeFeeFlat = 70_000;
    }

    /// @notice Whether a deposit, a withdraw request, a queued LP payout or a step of a move is waiting, from one
    ///         slot. Cheap, and on the generous side: a payout may not be covered yet, a request may wait for open
    ///         settlements.
    function waiting(Data storage s) internal view returns (bool) {
        return s.depositHead != s.depositTail || s.lpQueued != 0 || s.wake != 0 || s.exitHead != s.exitTail;
    }

    /// @notice Whether a tick can move a queued LP payout on: a class of them is covered (its chain owes nothing
    ///         of what they pay), or a move that would repay what such a chain owes can be planned (if only after a
    ///         failed move's pause). Payouts waiting on a move already under way need no tick: the landing arrives
    ///         in a reaction of its own. Exact, at a bounded cost: it looks at the eight classes, not the payouts.
    function payoutsCanMove(Data storage s, Ledger.Data storage l) external view returns (bool) {
        for (uint256 k; k < 8; ++k) {
            if (s.payEnds[2 * k] == s.payEnds[2 * k + 1]) continue;
            (uint256 chain, bool base, bool quote) = LpOps.owing(l, k);
            if (!base && !quote) return true;
            if (base && _canStart(s, l, Ledger.BASE, chain)) return true;
            if (quote && _canStart(s, l, Ledger.QUOTE, chain)) return true;
        }
        return false;
    }

    /// @notice What has left the sending chain's books and is not yet credited on the other: a move's amount from
    ///         the moment it is planned, less, for USDC, the fee set aside from the reserve.
    function inFlight(Data storage s, uint256 asset) internal view returns (uint256) {
        Move storage m = s.moves[asset];
        uint8 phase = m.phase;
        if (phase == MOVE_NONE || m.flags & ABSORBED != 0) return 0;
        return asset == Ledger.QUOTE ? m.amount - s.quoteMaxFee : m.amount;
    }

    // ---------------------------------------------------------------- inventory events

    /// @notice The gETH is burned on the sending chain (it left that chain's books when the move was planned); it
    ///         is minted on the other once the burn has matured.
    // A Reactive block number fits 32 bits for well over a century.
    // forge-lint: disable-next-item(unsafe-typecast)
    function onTeleportedOut(Data storage s, Outbox.Data storage o, uint8 chain, uint64 id) external {
        if (!_ack(o, Outbox.TELEPORT_OUT, id, chain)) return;
        Move storage m = s.moves[Ledger.BASE];
        if (m.id != id || m.phase != MOVE_SENT) return;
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

    /// @notice The sending chain refused the teleport and burned nothing: its gETH is back on its books, and the
    ///         move is dropped, to be planned again later under a new id.
    function onTeleportFailed(Data storage s, Ledger.Data storage l, Outbox.Data storage o, uint8 chain, uint64 id)
        external
    {
        if (!_ack(o, Outbox.TELEPORT_OUT, id, chain)) return;
        Move storage m = s.moves[Ledger.BASE];
        if (m.id != id || m.phase != MOVE_SENT) return;
        l.credit(chain, Ledger.BASE, m.amount);
        _abort(s, Ledger.BASE);
    }

    /// @notice The USDC is burned on the sending chain for CCTP (it left that chain's books when the move was
    ///         planned). If its mint already landed, the move is done.
    function onUsdcBridgedOut(Data storage s, Ledger.Data storage l, Outbox.Data storage o, uint8 chain, uint64 id)
        external
    {
        if (!_ack(o, Outbox.BRIDGE_OUT, id, chain)) return;
        Move storage m = s.moves[Ledger.QUOTE];
        if (m.id != id || m.phase != MOVE_SENT) return;
        if (m.flags & ABSORBED != 0) return _landed(s, l, Ledger.QUOTE, m.to);
        m.phase = MOVE_BURNED;
    }

    /// @notice The sending chain refused the CCTP burn and its custody is unchanged: its USDC is back on its books
    ///         and the fee set aside returns to the reserve; the move is dropped, to be planned again later under a
    ///         new id. Should its "own" mint have landed already (someone else's CCTP transfer of exactly its gross),
    ///         that USDC stays as found inventory.
    function onBridgeFailed(Data storage s, Ledger.Data storage l, Outbox.Data storage o, uint8 chain, uint64 id)
        external
    {
        if (!_ack(o, Outbox.BRIDGE_OUT, id, chain)) return;
        Move storage m = s.moves[Ledger.QUOTE];
        if (m.id != id || m.phase != MOVE_SENT) return;
        uint128 amount = m.amount;
        l.credit(chain, Ledger.QUOTE, amount);
        // casting to 'int256' is safe because both amounts are 128-bit
        // forge-lint: disable-next-line(unsafe-typecast)
        l.addReserves(0, int256(m.flags & ABSORBED != 0 ? uint256(amount) : s.quoteMaxFee));
        _abort(s, Ledger.QUOTE);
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

    /// @notice The hook absorbed `amount` USDC, its whole balance: the authoritative credit to its chain. It lands
    ///         the USDC move headed there if it was requested for that move (same id; move and absorb ids share one
    ///         counter), or if the move's own mint was seen, and either way only if it took at least the burn less
    ///         its `maxFee`. Then what CCTP kept comes out of the fee set aside at planning and the rest of that
    ///         returns; the move lands once, even before its burn is reported. Any other USDC arriving this way is
    ///         added to the reserve.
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
        uint256 sent = m.amount;
        uint256 held = s.quoteMaxFee;
        if (
            m.phase != MOVE_NONE && m.to == chain && flags & ABSORBED == 0 && (m.id == id || flags & MINTED != 0)
                && uint256(amount) + held >= sent
        ) {
            // casting to 'int256' is safe because every term is 128-bit
            // forge-lint: disable-next-line(unsafe-typecast)
            l.addReserves(0, int256(uint256(amount) + held) - int256(sent));
            if (m.phase == MOVE_BURNED) _landed(s, l, Ledger.QUOTE, chain);
            else m.flags = flags | ABSORBED;
            return;
        }
        l.addReserves(0, int256(uint256(amount)));
    }

    // ---------------------------------------------------------------- tick

    /// @notice One tick's work besides clearing: the callbacks due for a resend if there are any, otherwise one
    ///         step: an absorb, a matured teleport, a deposit, a withdraw request, an LP payout or a new inventory
    ///         move. `owner` is the address whose deposits repay reserve debt.
    function work(
        Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        Book.Data storage b,
        ClearingState.Lane[2] storage lanes,
        address owner
    ) external {
        if (o.live != 0 && block.number >= o.resendAt && _resend(s, o, b, lanes)) return;
        _step(s, l, o, lanes, owner);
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

    /// @notice A settlement none of whose orders still waits on it (their traders reclaimed them) is closed, Stuck
    ///         or not: nothing it could still do would change the books, so it no longer holds back LP exits. Should
    ///         its hook apply it after all, each item finds its order gone and is skipped, and the acknowledgement
    ///         finds no entry.
    function retireSettlement(Outbox.Data storage o, Book.Data storage b, uint64 settleId) external {
        Outbox.Entry storage e = o.get(Outbox.SETTLE, settleId);
        if (e.kind == 0) return;
        uint8 chain = e.chain;
        uint256 count = e.count;
        Outbox.SettleItems storage items = o.settles[settleId];
        for (uint256 i; i < count; ++i) {
            Book.Rec storage r = b.recs[Book.keyOf(chain, items.orderIds[i])];
            if (r.state == Book.SETTLING && r.settleId == settleId) return;
        }
        o.close(Outbox.SETTLE, settleId);
    }

    /// @notice A chain applied settlement `settleId` and paid `paid` of its items: every item still waiting on it
    ///         is done, and the outbox entry closes. Items the chain skipped have normally been handled by their
    ///         `FillSkipped` already; should this acknowledgement come first, the items it did not pay are marked
    ///         done with the rest, and the settlement still counts as open until their skips (or their traders'
    ///         reclaims) have undone them, so no LP leaves in between. A replay, or an acknowledgement from another
    ///         chain, finds no entry and changes nothing.
    function settlementApplied(Outbox.Data storage o, Book.Data storage b, uint8 chain, uint64 settleId, uint256 paid)
        external
    {
        Outbox.Entry storage e = o.get(Outbox.SETTLE, settleId);
        if (e.kind == 0 || e.chain != chain) return;
        uint256 count = e.count;
        Outbox.SettleItems storage items = o.settles[settleId];
        uint256 open = 0;
        for (uint256 i; i < count; ++i) {
            uint256 key = Book.keyOf(chain, items.orderIds[i]);
            Book.Rec storage r = b.recs[key];
            if (r.state == Book.SETTLING && r.settleId == settleId) {
                b.setState(key, Book.DONE);
                ++open;
            }
        }
        o.closeSettle(settleId, open > paid ? open - paid : 0);
    }

    /// @notice Writes off a move whose landing never came: burned on its sending chain, never credited on the
    ///         other. Its in-flight amount leaves the reserve, and the asset may move again after a pause. Should
    ///         it land after all, it is credited as found inventory (a late absorb or teleport is still applied).
    ///         Only a move nothing else will land: gETH once its `teleportIn` was sent (while the burn matures,
    ///         the next ticks send it), USDC once its burn was reported. Refused if the reserve cannot bear it: after
    ///         a large LP exit, part of what is in flight may be owed to that LP's payout (its remainder lands with
    ///         the move), and the reserve left can be smaller than the move. Writing it off then takes deposits that
    ///         raise the reserve first (the owner's included, which mint shares as any other).
    function abort(Data storage s, Ledger.Data storage l, Outbox.Data storage o, uint256 asset) external {
        Move storage m = s.moves[asset];
        uint8 phase = m.phase;
        if (phase != (asset == Ledger.BASE ? MOVE_LANDING : MOVE_BURNED)) revert NotInFlight();
        (uint64 id, uint128 amount) = (m.id, m.amount);
        uint256 lost = inFlight(s, asset);
        if (lost > (asset == Ledger.BASE ? l.reserveBase : l.reserveQuote)) revert ReserveTooSmall();
        // casting to 'int256' is safe because an in-flight amount is 128-bit
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 cut = -int256(lost);
        if (asset == Ledger.BASE) {
            // Stop waiting for the teleportIn; a late acknowledgement is still applied.
            Outbox.Entry storage e = o.get(Outbox.TELEPORT_IN, id);
            if (Outbox.isLive(e)) o.markStuck(e);
            l.addReserves(cut, 0);
        } else {
            l.addReserves(0, cut);
        }
        _abort(s, asset);
        // casting to 'uint8' is safe because an asset index is 0 or 1
        // forge-lint: disable-next-line(unsafe-typecast)
        emit IGemelClearing.MoveAborted(uint8(asset), id, amount);
    }

    /// @notice Undoes one fill on the books (see `Ledger.reverseFill`) and says whether the pool now owes reserve
    ///         debt. Here rather than in the clearing contract only to keep that contract's size down.
    function undoFill(Ledger.Data storage l, uint8 chain, bool isBuy, uint128 amountIn, uint128 amountOut)
        external
        returns (bool indebted)
    {
        l.reverseFill(chain, isBuy, amountIn, amountOut);
        return l.indebted();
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

        // Sent payouts, oldest first: a queued payout that cannot be paid yet is never in the way.
        LpOps.advanceSent(s);
        uint32 pos = s.sentHead;
        uint32 last = s.sentTail;
        for (uint256 k = 0; k < LP_SCAN && pos < last; ++k) {
            id = s.sentQueue[pos >> 2][pos & 3];
            if (s.lpOps[id].state == LP_SENT) _visitId(s, o, b, lanes, sc, Outbox.PAY_LP, id);
            ++pos;
        }
        if (pos < last) sc.next = block.number + 1;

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
    ///      deposit, value a waiting withdraw request, pay an LP, start an inventory move.
    function _step(
        Data storage s,
        Ledger.Data storage l,
        Outbox.Data storage o,
        ClearingState.Lane[2] storage lanes,
        address owner
    ) private {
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
        if (LpOps.step(s, l, o, lanes, owner)) return;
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

    /// @dev The inventory policy for one asset, when no move of it is in progress. A chain that owes the asset or
    ///      was found short of it is served before one that is merely below the watermark. Only those needs, or a
    ///      chain falling below the watermark, start a move; the demand averages only size it.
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
                // No watermark move while a deposit is pending or before both chains have been seeded: the deposits
                // on their way balance the pool themselves.
                if (!forced && (s.depositHead != s.depositTail || s.seeded != 3)) continue;
                uint256 amount = _plannable(s, l, asset, to);
                if (amount == 0) continue;
                _startMove(s, l, o, lanes, asset, uint8(1 - to), uint8(to), amount);
                return true;
            }
        }
        return false;
    }

    /// @dev The move of `asset` to chain `to` the policy would start now, by size; 0 for none. USDC moves only once
    ///      both lanes' USDC is known, never for an amount CCTP would refuse (its fee not below it), and only if the
    ///      reserve can set the move's whole `maxFee` aside.
    function _plannable(Data storage s, Ledger.Data storage l, uint256 asset, uint256 to)
        private
        view
        returns (uint256 amount)
    {
        amount = _moveSize(l, asset, to);
        if (amount == 0 || asset == Ledger.BASE) return amount;
        uint256 fee = _maxFee(s, amount);
        if (s.usdc[0] == address(0) || s.usdc[1] == address(0) || fee >= amount || fee > l.reserveQuote) return 0;
    }

    /// @dev Whether a tick can start a move of `asset` to chain `to`: none of that asset under way, and one worth
    ///      sending. A failed move's pause does not count against it; the tick waits it out.
    function _canStart(Data storage s, Ledger.Data storage l, uint256 asset, uint256 to) private view returns (bool) {
        return s.moves[asset].phase == MOVE_NONE && _plannable(s, l, asset, to) != 0;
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
    ///      A watermark move aims at a target kept within [37.5%, 62.5%], so it leaves the sending chain well above
    ///      the watermark: the next one-sided trade there does not send the inventory straight back.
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
        want = _target(l, to, asset, total, forced) + owed;
        want = want > have ? want - have : 0;
        if (short > want) want = short;
        uint256 least = asset == Ledger.BASE ? MIN_MOVE_BASE : MIN_MOVE_QUOTE;
        if (want < least) {
            if (!forced) return 0;
            want = least;
        }
        if (want > source) want = source < least ? 0 : source;
    }

    /// @dev `to`'s target share of `total`: its share of the payout averages, clamped to [25%, 75%] for a chain that
    ///      owes or is short, and to [37.5%, 62.5%] for a watermark move.
    function _target(Ledger.Data storage l, uint256 to, uint256 asset, uint256 total, bool forced)
        private
        view
        returns (uint256)
    {
        uint256 mine = l.demand[to][asset];
        uint256 theirs = l.demand[1 - to][asset];
        uint256 t = FullMath.mulDiv(total, mine, mine + theirs);
        uint256 low = forced ? total / 4 : total * 3 / 8;
        uint256 high = total - low;
        return t < low ? low : t > high ? high : t;
    }

    /// @dev Starts a move: its amount leaves the sending chain's books at once, so no clearing can spend it while
    ///      the burn is on its way; for USDC, the whole `maxFee` also leaves the reserve now, to be settled when the
    ///      move lands.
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
        uint256 amount
    ) private {
        // The policy has acted on what the receiving chain was found short; batches still short record it again.
        // The sending chain keeps its own shortfall, and with it what it holds against that need.
        l.shortfall[to][asset] = 0;
        l.debit(from, asset, amount);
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
            l.addReserves(0, -int256(maxFee));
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

    /// @dev Closes the entry an acknowledgement answers, if it is ours: present and sent to that chain.
    function _ack(Outbox.Data storage o, uint8 kind, uint64 id, uint8 chain) private returns (bool) {
        Outbox.Entry storage e = o.get(kind, id);
        if (e.kind == 0 || e.chain != chain) return false;
        o.close(kind, id);
        return true;
    }

    /// @dev Drops the asset's move and holds its next move back for a while.
    // A Reactive block number fits 32 bits for well over a century.
    // forge-lint: disable-next-item(unsafe-typecast)
    function _abort(Data storage s, uint256 asset) private {
        s.moves[asset] = Move(0, 0, uint32(block.number + MOVE_RETRY_BLOCKS), 0, 0, MOVE_NONE, 0);
    }

    /// @dev A move has landed on `chain`: the shortfall it answered is cleared and the asset may move again.
    function _landed(Data storage s, Ledger.Data storage l, uint256 asset, uint8 chain) private {
        l.shortfall[chain][asset] = 0;
        delete s.moves[asset];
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
}
// forge-lint: disable-end(reentrancy-events)
