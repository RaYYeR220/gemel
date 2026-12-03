// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Asset} from "../../src/GemelTypes.sol";
import {IGemelHook} from "../../src/interfaces/IGemelHook.sol";
import {Book} from "../../src/clearing/Book.sol";
import {Operations} from "../../src/clearing/Operations.sol";
import {Outbox} from "../../src/clearing/Outbox.sol";
import {LoopHarness} from "../utils/LoopHarness.sol";

/// @notice What the fuzzer calls. Every call goes to the test contract, which owns both chains and the clearing
///         contract and runs the loop.
contract GemelHandler {
    GemelInvariantTest internal immutable _t;

    constructor(GemelInvariantTest t) {
        _t = t;
    }

    /// @notice A trader buys or sells on either chain: market, a limit that likely crosses, or one that may rest.
    function swap(uint256 chainSeed, bool isBuy, uint256 amountSeed, uint256 limitSeed) external {
        _t.actSwap(chainSeed, isBuy, amountSeed, limitSeed);
    }

    /// @notice A trade, then a few Lasna blocks: most orders are cleared before time runs on.
    function swapThenPump(uint256 chainSeed, bool isBuy, uint256 amountSeed, uint256 limitSeed) external {
        _t.actSwap(chainSeed, isBuy, amountSeed, limitSeed);
        _t.actPump(limitSeed >> 128);
    }

    /// @notice An LP deposits on either chain, at the pool's ratio, a little off it, or one-sided.
    function deposit(uint256 chainSeed, uint256 lpSeed, uint256 sizeSeed, uint256 shapeSeed) external {
        _t.actDeposit(chainSeed, lpSeed, sizeSeed, shapeSeed);
    }

    /// @notice An LP asks to withdraw part of its shares on either chain, sometimes with minimums it cannot meet.
    function withdraw(uint256 chainSeed, uint256 lpSeed, uint256 fractionSeed, uint256 minSeed) external {
        _t.actWithdraw(chainSeed, lpSeed, fractionSeed, minSeed);
    }

    /// @notice Time runs on to some pending order's reclaim window and its trader takes the input back.
    function reclaim(uint256 orderSeed) external {
        _t.actReclaim(orderSeed);
    }

    /// @notice The next callback to either chain is lost.
    function dropDelivery(uint256 chainSeed) external {
        _t.actDrop(chainSeed);
    }

    /// @notice A few Lasna blocks go by.
    function pump(uint256 roundsSeed) external {
        _t.actPump(roundsSeed);
    }
}

/// @notice The whole system under random flow: swaps on both chains, LP deposits and withdrawals, reclaims after
///         time has run on, lost callbacks, and Lasna blocks going by. After every call the books, supplies,
///         custody and every order's payouts must hold; after every run the loop is driven to rest, Stuck callbacks
///         sent once more by the owner and every reclaim window opened, and then every order must have ended exactly
///         once.
/// forge-config: default.invariant.runs = 256
/// forge-config: default.invariant.depth = 64
/// forge-config: default.invariant.shrink-run-limit = 0
contract GemelInvariantTest is LoopHarness {
    GemelHandler internal handler;
    address[3] internal lps;
    /// @dev Reclaims of an order its hook owed back that still failed; must stay 0.
    uint256 internal reclaimFailuresOwedBack;
    /// @dev Reclaims of an order on its way to a fill that failed because its input already paid that fill's batch.
    uint256 internal reclaimFailuresInFill;
    /// @dev Total LP shares once the pool is seeded.
    uint256 internal seedShares;
    /// @dev Mid-run mirror checks made (the loop quiet, no settlement open) and those that failed.
    uint256 internal mirrorChecks;
    uint256 internal mirrorViolations;
    /// @dev Repairs the end of a run needed: Stuck callbacks sent again, and owner repayments of reserve debt.
    uint256 internal retriesNeeded;
    uint256 internal repaymentsNeeded;

    function setUp() public {
        _deployLoop(false);
        _seedPool(50e18, 125_000e6, 50e18, 125_000e6);
        seedShares = rc.totalShares();
        // Exits are measured from the seeded pool, not from the empty one before the seed matured.
        minTotalShares = seedShares;
        lps = [lp, makeAddr("lp2"), makeAddr("lp3")];
        handler = new GemelHandler(this);
        targetContract(address(handler));
    }

    modifier onlyHandler() {
        require(msg.sender == address(handler), "handler only");
        _;
    }

    // ---------------------------------------------------------------- actions

    function actSwap(uint256 chainSeed, bool isBuy, uint256 amountSeed, uint256 limitSeed) external onlyHandler {
        uint8 c = uint8(chainSeed % 2);
        (uint256 rb, uint256 rq) = rc.reserves();
        uint256 amountIn = isBuy ? bound(amountSeed, 0.1e6, 5000e6) : bound(amountSeed, 1e14, 2e18);
        if (!isBuy && !_canMint(c, amountIn)) return;
        uint256 expected = rb == 0 || rq == 0 ? 0 : isBuy ? amountIn * rb / rq : amountIn * rq / rb;
        uint256 kind = limitSeed % 3;
        uint128 minOut;
        uint40 deadline;
        if (kind != 0 && expected != 0) {
            // A limit that likely crosses (90-99% of the curve's price) or one that likely rests (100-109%).
            uint256 pct = (kind == 1 ? 90 : 100) + (limitSeed / 3) % 10;
            // casting to 'uint128' is safe because the expected output is at most a 128-bit reserve
            // forge-lint: disable-next-line(unsafe-typecast)
            minOut = uint128(expected * pct / 100);
            // casting to 'uint40' is safe because it is a timestamp at most an hour away
            // forge-lint: disable-next-line(unsafe-typecast)
            deadline = uint40(vm.getBlockTimestamp() + bound(limitSeed >> 8, 60, 3600));
        }
        // casting to 'uint128' is safe because the amount is bounded above
        // forge-lint: disable-next-line(unsafe-typecast)
        _place(c, isBuy, uint128(amountIn), minOut, deadline);
    }

    function actDeposit(uint256 chainSeed, uint256 lpSeed, uint256 sizeSeed, uint256 shapeSeed) external onlyHandler {
        uint8 c = uint8(chainSeed % 2);
        (uint256 rb, uint256 rq) = rc.reserves();
        uint256 b = bound(sizeSeed, 1e15, 5e18);
        uint256 q = rb == 0 ? b * 2500e6 / 1e18 : b * rq / rb;
        uint256 shape = shapeSeed % 5;
        if (shape == 1) q = q * 95 / 100;
        else if (shape == 2) q = q * 105 / 100;
        else if (shape == 3) q = 0;
        else if (shape == 4) b = 0;
        // Deposits stay within what a tester could fund: once exits leave the curve at an extreme price, its ratio
        // would ask for more USDC than exists, so the USDC side is capped (the pool refunds what it does not take).
        if (q > 1_000_000e6) q = 1_000_000e6;
        if (b == 0 && q == 0) return;
        if (!_canMint(c, b)) return;
        // casting to 'uint128' is safe because both amounts are bounded well below 2^128
        // forge-lint: disable-next-line(unsafe-typecast)
        _deposit(c, lps[lpSeed % 3], uint128(b), uint128(q));
    }

    function actWithdraw(uint256 chainSeed, uint256 lpSeed, uint256 fractionSeed, uint256 minSeed)
        external
        onlyHandler
    {
        uint8 c = uint8(chainSeed % 2);
        address who = lps[lpSeed % 3];
        uint256 shares = rc.sharesOf(who) * bound(fractionSeed, 1, 100) / 100;
        if (shares == 0) shares = 1;
        uint128 high = minSeed % 4 == 0 ? type(uint128).max : 0;
        // casting to 'uint128' is safe because shares are a part of a 128-bit pool's supply
        // forge-lint: disable-next-line(unsafe-typecast)
        _withdraw(c, who, uint128(shares), high, 0);
    }

    function actReclaim(uint256 orderSeed) external onlyHandler {
        if (orders.length == 0) return;
        OrderInfo storage o = orders[orderSeed % orders.length];
        if (_status(o.chain, o.id) != STATUS_PENDING) return;
        uint256 opens = ch[o.chain].hook.reclaimAt(o.id);
        if (vm.getBlockTimestamp() < opens) vm.warp(opens);
        _tryReclaim(o);
    }

    function actDrop(uint256 chainSeed) external onlyHandler {
        uint8 c = uint8(chainSeed % 2);
        if (_drop[c] < 4) _failNextDelivery(c);
    }

    function actPump(uint256 roundsSeed) external onlyHandler {
        _rounds(bound(roundsSeed, 1, 8));
        _checkMirrorMidRun();
    }

    /// @dev Once the loop has gone quiet with no settlement open, the hooks and the clearing contract agree.
    function _checkMirrorMidRun() internal {
        if (!_quiet() || !_noSettleOpen()) return;
        ++mirrorChecks;
        if (!_mirrorExplained()) ++mirrorViolations;
    }

    // ---------------------------------------------------------------- invariants

    /// @dev gETH only moves between the chains: what exists on both, plus what a hook burned for a teleport and the
    ///      other has not yet minted, is exactly what the owner and the faucet minted.
    function invariant_gEthSupplyConserved() public view {
        assertEq(_gEthSupply() + gEthInTransit, _gEthMinted());
    }

    /// @dev USDC on both chains, plus CCTP burns on their way and CCTP's fees, is exactly what was funded.
    function invariant_usdcConserved() public view {
        assertEq(_usdcSupply() + usdcInFlight + cctpFees, usdcFunded);
    }

    /// @dev Each hook holds at least the inputs of its pending orders that it owes back: every one the clearing
    ///      contract has not sent out as a fill.
    function invariant_custodyCoversOwed() public view {
        for (uint8 c; c < 2; ++c) {
            assertGe(ch[c].hook.custody(Asset.Base), _owedBack(c, Asset.Base), "gETH custody below what is owed back");
            assertGe(ch[c].hook.custody(Asset.Quote), _owedBack(c, Asset.Quote), "USDC custody below what is owed back");
        }
        assertEq(reclaimFailuresOwedBack, 0, "a reclaim of an order owed back failed");
        assertEq(reclaimFailuresInFill, 0, "a reclaim of an order on its way to a fill failed");
    }

    /// @dev No order is ever paid twice or paid other than its status says. That every order ends is checked at
    ///      the end of each run, in `afterInvariant`.
    function invariant_everyOrderTerminatesOnce() public view {
        for (uint256 i; i < orders.length; ++i) {
            assertEq(_paidOnce(i), 0, "order paid other than its status says");
        }
    }

    /// @dev Across every clearing, the curve's k never shrinks; only withdrawals, CCTP's fee and undone fills may
    ///      lower it.
    function invariant_kNonDecreasingExceptLpFlows() public view {
        assertEq(kViolations, 0);
    }

    /// @dev Every fill the clearing contract sent paid at least its order's limit, before its deadline and well
    ///      before its reclaim window.
    function invariant_noLimitViolated() public view {
        assertEq(limitViolations, 0);
    }

    /// @dev After every reaction, inventory less deficits plus what is in flight equals the reserves, and every
    ///      settlement of a batch carried that batch's one price.
    function invariant_booksBalanceAndOnePrice() public view {
        assertEq(booksViolations, 0);
        (uint256 rb, uint256 rq) = rc.reserves();
        assertTrue(_booksBalance(rb, rq));
        assertEq(priceMismatches, 0);
    }

    /// @dev No clearing or tick failed, no callback reverted, nothing went astray, and no order was given up as
    ///      stuck: with no payout ever refused for its recipient, every refused item is retried until it fills or is
    ///      refunded.
    function invariant_noFailedStep() public view {
        assertEq(clearFailures, 0, "clearing failed");
        assertEq(opsFailures, 0, "tick work failed");
        assertEq(deliveryFailures, 0, "callback reverted");
        assertEq(misroutes, 0, "callback or burn astray");
        assertEq(stuckOrders, 0, "an order was given up as stuck");
    }

    /// @dev Every reaction moved the reserves (net of debt) by exactly what its flows add up to: a clearing by the
    ///      batch's trade against the curve, a planned USDC move by its set-aside fee, a withdrawal by its shares'
    ///      part, an undone fill by that fill, a landing by what CCTP did not keep of the fee, a deposit by what the
    ///      pool takes.
    function invariant_reserveDeltasExact() public view {
        assertEq(reserveDeltaViolations, 0);
    }

    /// @dev Mid-run, whenever the loop is quiet with no settlement open, each hook's free custody is exactly the
    ///      clearing contract's count for that chain plus what the hook holds for unpaid payouts, unmatured deposits
    ///      and a move not yet burned.
    function invariant_mirrorHoldsMidRun() public view {
        assertEq(mirrorViolations, 0);
    }

    /// @dev The end of a run: lost callbacks stop, the loop runs to rest, the owner sends each Stuck callback once
    ///      more, repays any reserve debt and sends again what is still Stuck, then every reclaim window opens and
    ///      every order still pending is taken back. Every order has then
    ///      ended exactly once, every LP payout is paid, and the hooks hold exactly what the clearing contract counts.
    function afterInvariant() public {
        _drop[0] = 0;
        _drop[1] = 0;
        _pump();
        // Before any repair: the hooks and the clearing contract agree, unless a settlement is still open.
        if (_noSettleOpen()) assertTrue(_mirrorExplained(), "mirror off before repairs");
        _retryAllStuck();
        // A payout refused for lack of funds while the pool was indebted goes through once the debt is repaid.
        if (_repayReserveDebt()) {
            ++repaymentsNeeded;
            // Reserve debt needs an undone fill larger than what the pool holds: only after LPs took out more than
            // 90% of the pool.
            assertLt(minTotalShares * 10, seedShares, "reserve debt without a near-full LP exit");
        }
        _retryAllStuck();
        uint256 latest = vm.getBlockTimestamp();
        for (uint256 i; i < orders.length; ++i) {
            OrderInfo storage o = orders[i];
            if (_status(o.chain, o.id) != STATUS_PENDING) continue;
            uint256 opens = ch[o.chain].hook.reclaimAt(o.id);
            if (opens > latest) latest = opens;
        }
        vm.warp(latest);
        for (uint256 i; i < orders.length; ++i) {
            OrderInfo storage o = orders[i];
            if (_status(o.chain, o.id) == STATUS_PENDING) _tryReclaim(o);
        }
        _pump();

        _assertOrdersSettled();
        _assertQuietAndSound();
        assertEq(reclaimFailuresOwedBack, 0);
        assertEq(reclaimFailuresInFill, 0);
        assertEq(stuckOrders, 0);
        for (uint8 c; c < 2; ++c) {
            assertEq(ch[c].hook.owed(Asset.Base), 0);
            assertEq(ch[c].hook.owed(Asset.Quote), 0);
        }
        for (uint64 id = 1; rc.lpPayoutOf(id).lp != address(0); ++id) {
            assertEq(rc.lpPayoutOf(id).state, Operations.LP_PAID, "LP payout not paid");
        }
        assertEq(rc.openCount(), 0);
        assertEq(rc.restingCount(), 0);
    }

    // ---------------------------------------------------------------- helpers

    function _tryReclaim(OrderInfo storage o) internal {
        _collect();
        try ch[o.chain].hook.reclaim(o.id) {}
        catch {
            if (_isOwedBack(o)) ++reclaimFailuresOwedBack;
            else ++reclaimFailuresInFill;
        }
        _collect();
    }

    /// @dev A pending order its hook owes back: the clearing contract has not sent it out as a fill.
    function _isOwedBack(OrderInfo storage o) internal view returns (bool) {
        Book.Rec memory r = rc.orderOf(o.chain, o.id);
        return r.state != Book.SETTLING || r.flags & Book.REFUND != 0;
    }

    /// @dev A run that leaves the pool owing reserve debt (an undone fill took back more than a reserve held) ends
    ///      with the owner repaying it, the one way the pool takes: an owner's deposit, first of what each chain owes
    ///      on that chain, then of any debt left, on Base.
    function _repayReserveDebt() internal returns (bool needed) {
        (uint256 debtB, uint256 debtQ) = rc.reserveDebt();
        if (debtB + debtQ == 0) return false;
        needed = true;
        for (uint8 c; c < 2; ++c) {
            uint256 b = rc.deficitOf(c, Asset.Base);
            uint256 q = rc.deficitOf(c, Asset.Quote);
            // casting to 'uint128' is safe because a deficit is a 128-bit ledger value
            // forge-lint: disable-next-line(unsafe-typecast)
            if (b + q != 0) _deposit(c, rc.owner(), uint128(b), uint128(q));
        }
        _pump();
        (debtB, debtQ) = rc.reserveDebt();
        // casting to 'uint128' is safe because a reserve debt is a 128-bit ledger value
        // forge-lint: disable-next-line(unsafe-typecast)
        if (debtB + debtQ != 0) _deposit(0, rc.owner(), uint128(debtB), uint128(debtQ));
        _pump();
    }

    /// @dev The owner sends Stuck callbacks again, pumping after each round, until none is left (at most four rounds).
    function _retryAllStuck() internal {
        for (uint256 pass; pass < 4 && _retryStuck(); ++pass) {
            _pump();
        }
    }

    /// @dev The owner sends every Stuck callback once more. Returns whether there was any.
    function _retryStuck() internal returns (bool any) {
        uint64 lastSettle = rc.lastSettleId();
        for (uint64 id = 1; id <= lastSettle; ++id) {
            any = _retryIfStuck(Outbox.SETTLE, id) || any;
        }
        for (uint64 id = 1; rc.lpPayoutOf(id).lp != address(0); ++id) {
            any = _retryIfStuck(Outbox.PAY_LP, id) || any;
        }
        for (uint64 id = 1; id <= maxMoveId; ++id) {
            for (uint8 kind = Outbox.TELEPORT_IN; kind <= Outbox.ABSORB; ++kind) {
                any = _retryIfStuck(kind, id) || any;
            }
        }
    }

    /// @dev Sends a Stuck callback once more. A callback goes Stuck only when every one of its sends was lost on the
    ///      way or, for an LP payout, refused by its hook.
    function _retryIfStuck(uint8 kind, uint64 id) internal returns (bool) {
        Outbox.Entry memory e = rc.outboxOf(kind, id);
        if (e.kind == 0 || e.attempts & Outbox.STUCK == 0) return false;
        bytes32 key = _callbackKey(_selectorOf(kind), id);
        assertGe(lostSends[key] + refusals[key], 1 + rc.MAX_RESENDS(), "a callback went Stuck that was not lost");
        ++retriesNeeded;
        rc.retryStuck(kind, id);
        return true;
    }

    function _selectorOf(uint8 kind) internal pure returns (bytes4) {
        if (kind == Outbox.SETTLE) return IGemelHook.settle.selector;
        if (kind == Outbox.PAY_LP) return IGemelHook.payLp.selector;
        if (kind == Outbox.TELEPORT_IN) return IGemelHook.teleportIn.selector;
        if (kind == Outbox.TELEPORT_OUT) return IGemelHook.teleportOut.selector;
        if (kind == Outbox.BRIDGE_OUT) return IGemelHook.bridgeUsdcOut.selector;
        return IGemelHook.absorbUsdc.selector;
    }

    function _canMint(uint8 c, uint256 amount) internal view returns (bool) {
        return ch[c].gEth.ownerMinted() + amount <= ch[c].gEth.OWNER_MINT_CAP();
    }
}
