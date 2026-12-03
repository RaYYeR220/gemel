// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";

import {Asset} from "../../src/GemelTypes.sol";
import {Book} from "../../src/clearing/Book.sol";
import {GemelHook} from "../../src/hook/GemelHook.sol";
import {Operations} from "../../src/clearing/Operations.sol";
import {Outbox} from "../../src/clearing/Outbox.sol";
import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";
import {IGemelHook} from "../../src/interfaces/IGemelHook.sol";
import {GemelClearingHarness} from "../utils/GemelClearingHarness.sol";
import {LoopHarness} from "../utils/LoopHarness.sol";

/// @notice Gemel end to end: both chains and the clearing contract running together, every log a reaction of its
///         own, every callback through its chain's proxy, CCTP minting a few blocks after each burn.
contract LoopTest is LoopHarness {
    uint256 internal constant Q96 = 1 << 96;

    // 2,500 USDC per gETH. At this price sqrt(gETH * USDC) of any deposit is exact, so a second deposit at the same
    // ratio is taken whole and nothing is refunded.
    uint128 internal constant HALF_B = 50e18;
    uint128 internal constant HALF_Q = 125_000e6;

    function setUp() public {
        _deployLoop(false);
    }

    // ---------------------------------------------------------------- one chain

    /// @dev A market buy on Base is cleared in the next block, paid on Base, and acknowledged.
    function test_e2e_buyOnBase_filledOnBase() public {
        _seedPool(HALF_B, HALF_Q, HALF_B, HALF_Q);
        (uint64 id, address recipient) = _buy(0, 2500e6, 0, 0);
        uint256 placedBlock = vm.getBlockNumber();
        _pump();

        assertEq(_status(0, id), STATUS_FILLED);
        uint256 out = rc.settledOut(0, id);
        assertGt(out, 0.98e18);
        assertLt(out, 1e18);
        assertEq(ch[0].gEth.balanceOf(recipient), out);
        assertEq(ch[0].usdc.balanceOf(recipient), 0);
        assertEq(rc.orderOf(0, id).state, Book.DONE);

        // One batch, one block after the order arrived, priced as the hook now shows it; Unichain was not involved.
        assertEq(batches, 1);
        assertEq(batchBlock[lastBatch], placedBlock + 1);
        assertEq(ch[0].hook.lastBatchId(), lastBatch);
        assertEq(ch[0].hook.lastPriceX96(), batchPrice[lastBatch]);
        assertEq(ch[1].hook.lastBatchId(), 0);
        assertEq(batchChains[lastBatch], 1);
        assertApproxEqRel(out * batchPrice[lastBatch] / Q96, 2500e6, 1e9);

        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    // ---------------------------------------------------------------- across chains

    /// @dev A buy on Base and a sell on Unichain that arrive in the same block clear in one batch at one price, and
    ///      match each other whole: the buyer gets exactly the seller's gETH, the seller exactly the buyer's USDC,
    ///      and the curve does not trade at all.
    function test_e2e_buyOnBase_sellOnUnichain_samePriceSameBatch() public {
        _seedPool(HALF_B, HALF_Q, HALF_B, HALF_Q);
        (uint256 rb0, uint256 rq0) = rc.reserves();
        (uint64 buyId, address buyer) = _buy(0, 2500e6, 0, 0);
        (uint64 sellId, address seller) = _sell(1, 1e18, 0, 0);
        _pump();

        assertEq(batches, 1);
        uint64 batch = lastBatch;
        SettleCall[] memory s = _settlesOf(batch);
        assertEq(s.length, 2);
        assertEq(s[0].chain, 0);
        assertEq(s[1].chain, 1);
        assertEq(s[0].priceX96, s[1].priceX96);
        assertEq(s[0].priceX96, batchPrice[batch]);
        assertEq(batchChains[batch], 3);
        assertEq(ch[0].hook.lastPriceX96(), ch[1].hook.lastPriceX96());
        assertEq(ch[0].hook.lastBatchId(), ch[1].hook.lastBatchId());

        // A pure coincidence of wants: 2,500 USDC for 1 gETH, the curve untouched.
        assertEq(batchPrice[batch], uint256(2500e6) * Q96 / 1e18);
        assertEq(ch[0].gEth.balanceOf(buyer), 1e18);
        assertEq(ch[1].usdc.balanceOf(seller), 2500e6);
        (uint256 rb, uint256 rq) = rc.reserves();
        assertEq(rb, rb0);
        assertEq(rq, rq0);
        // Base paid out gETH and took in USDC; Unichain the other way round.
        assertEq(rc.custodyOf(0, Asset.Base), HALF_B - 1e18);
        assertEq(rc.custodyOf(0, Asset.Quote), HALF_Q + 2500e6);
        assertEq(rc.custodyOf(1, Asset.Base), HALF_B + 1e18);
        assertEq(rc.custodyOf(1, Asset.Quote), HALF_Q - 2500e6);
        assertEq(_status(0, buyId), STATUS_FILLED);
        assertEq(_status(1, sellId), STATUS_FILLED);

        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    /// @dev Ten orders, buys and sells, market and limit, on both chains in one block: one batch, one price for all
    ///      of them, carried by both chains' settlements.
    function test_e2e_burst10_acrossChains_onePrice() public {
        _seedPool(HALF_B, HALF_Q, HALF_B, HALF_Q);
        assertEq(rc.MAX_OPEN_PER_CLEAR(), 10);
        uint40 deadline = uint40(vm.getBlockTimestamp() + 600);
        _buy(0, 1000e6, 0, 0);
        _buy(0, 2000e6, 0.7e18, deadline);
        _sell(0, 0.5e18, 0, 0);
        _sell(0, 1e18, 2000e6, deadline);
        _buy(0, 500e6, 0, 0);
        _buy(1, 3000e6, 0, 0);
        _sell(1, 0.8e18, 0, 0);
        _sell(1, 0.3e18, 600e6, deadline);
        _buy(1, 1500e6, 0.5e18, deadline);
        _sell(1, 1.2e18, 0, 0);
        _pump();

        assertEq(batches, 1);
        uint64 batch = lastBatch;
        assertEq(batchFilled[batch], 10);
        uint256 price = batchPrice[batch];
        SettleCall[] memory s = _settlesOf(batch);
        assertEq(s.length, 2);
        assertEq(s[0].items + s[1].items, 10);
        assertEq(s[0].priceX96, price);
        assertEq(s[1].priceX96, price);
        assertEq(ch[0].hook.lastPriceX96(), price);
        assertEq(ch[1].hook.lastPriceX96(), price);

        // Every order traded at that one price: a buy got its USDC's worth of gETH, a sell its gETH's worth of USDC.
        for (uint256 i; i < orders.length; ++i) {
            OrderInfo storage o = orders[i];
            assertEq(_status(o.chain, o.id), STATUS_FILLED);
            uint256 out = rc.settledOut(o.chain, o.id);
            uint256 worth = o.isBuy ? FullMath.mulDiv(out, price, Q96) : FullMath.mulDiv(o.amountIn, price, Q96);
            // Both amounts are rounded down, the price to X96 precision: a unit or two apart at most.
            if (o.isBuy) assertApproxEqAbs(worth, o.amountIn, 2);
            else assertApproxEqAbs(out, worth, 2);
        }

        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    // ---------------------------------------------------------------- inventory moves

    /// @dev Base holds a quarter of the gETH and a buy there asks for more than that. The batch defers it and notes
    ///      Base short; a tick between batches teleports gETH from Unichain (burned there, minted on Base once the
    ///      burn has matured), and the buy fills on Base within its 30 seconds.
    function test_e2e_drainBaseGeth_teleportThenFill() public {
        _seedPool(25e18, 62_500e6, 75e18, 187_500e6);
        uint256 supply0 = _gEthSupply();
        (uint64 id, address recipient) = _buy(0, 100_000e6, 0, 0);
        uint256 placedAt = vm.getBlockTimestamp();
        _pump();

        // The first clearing could not pay it on Base.
        assertGt(batches, 1);
        assertEq(batchFilled[1], 0);

        assertEq(movesSeen.length, 1);
        MoveSeen memory m = movesSeen[0];
        assertEq(m.asset, uint8(Asset.Base));
        assertEq(m.from, 1);
        assertEq(m.to, 0);
        assertGt(m.amount, 4e18);
        (bool burned,, uint128 burnedAmount) = ch[1].hook.teleportsOut(m.id);
        (bool landed,, uint128 landedAmount) = ch[0].hook.teleportsIn(m.id);
        assertTrue(burned && landed);
        assertEq(burnedAmount, m.amount);
        assertEq(landedAmount, m.amount);

        assertEq(_status(0, id), STATUS_FILLED);
        uint256 out = rc.settledOut(0, id);
        assertGt(out, 25e18);
        assertEq(ch[0].gEth.balanceOf(recipient), out);
        assertLe(_fillTime(0), placedAt + rc.MARKET_MAX_WAIT());

        // Teleports move gETH between the chains; they never make or lose any.
        assertEq(_gEthSupply(), supply0);
        assertEq(rc.custodyOf(0, Asset.Base), 25e18 + m.amount - out);
        assertEq(rc.custodyOf(1, Asset.Base), 75e18 - m.amount);

        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    /// @dev Unichain holds a quarter of the USDC and a sell there asks for more than that. A tick between batches
    ///      burns USDC on Base over CCTP; four blocks later it is minted to Unichain's hook net of the 1.3 bps fee,
    ///      the clearing contract binds the mint to its move by the exact gross, has the hook absorb it, and the sell
    ///      fills on Unichain within its 30 seconds. The fee comes out of the pool's USDC reserve.
    function test_e2e_usdcShortOnUnichain_cctpThenFill() public {
        _seedPool(75e18, 187_500e6, 25e18, 62_500e6);
        (uint64 id, address recipient) = _sell(1, 40e18, 0, 0);
        uint256 placedAt = vm.getBlockTimestamp();
        _pump();

        assertEq(batchFilled[1], 0);
        assertEq(movesSeen.length, 1);
        MoveSeen memory m = movesSeen[0];
        assertEq(m.asset, uint8(Asset.Quote));
        assertEq(m.from, 0);
        assertEq(m.to, 1);
        assertEq(cctpMints, 1);
        uint256 fee = uint256(m.amount) * CCTP_FEE_PER_100K / 100_000;
        assertEq(cctpFees, fee);
        (bool absorbed,, uint128 absorbedAmount) = ch[1].hook.usdcAbsorbs(m.id);
        assertTrue(absorbed);
        assertEq(absorbedAmount, m.amount - fee);

        assertEq(_status(1, id), STATUS_FILLED);
        uint256 out = rc.settledOut(1, id);
        assertGt(out, 62_500e6);
        assertEq(ch[1].usdc.balanceOf(recipient), out);
        assertLe(_fillTime(1), placedAt + rc.MARKET_MAX_WAIT());

        // The pool paid CCTP's fee: the reserve is what the two deposits put in, plus what the trade added, less it.
        (, uint256 rq) = rc.reserves();
        assertEq(rq, 250_000e6 - out - fee);

        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    /// @dev The same USDC move with CCTP keeping the burn's whole `maxFee` (amount * 2 / 10_000 + 70_000), as Circle's
    ///      forwarder does live. The mint still binds to its move (its fee equals the `maxFee` it is held to), the
    ///      fee set aside at planning is used up to the unit at landing, and the books, the reserve and the fill all
    ///      come out exact.
    function test_e2e_cctpKeepsTheWholeMaxFee() public {
        _seedPool(75e18, 187_500e6, 25e18, 62_500e6);
        _cctpFeeAtMax = true;
        (uint64 id, address recipient) = _sell(1, 40e18, 0, 0);
        _pump();

        assertEq(movesSeen.length, 1);
        MoveSeen memory m = movesSeen[0];
        assertEq(m.asset, uint8(Asset.Quote));
        (uint16 bps, uint32 flat) = rc.bridgeFee();
        assertEq(bps, 2);
        assertEq(flat, 70_000);
        uint256 maxFee = uint256(m.amount) * 2 / 10_000 + 70_000;
        assertEq(cctpFees, maxFee);
        (bool absorbed,, uint128 absorbedAmount) = ch[1].hook.usdcAbsorbs(m.id);
        assertTrue(absorbed);
        assertEq(absorbedAmount, m.amount - maxFee);
        assertEq(rc.inFlightOf(Asset.Quote), 0);

        assertEq(_status(1, id), STATUS_FILLED);
        uint256 out = rc.settledOut(1, id);
        assertEq(ch[1].usdc.balanceOf(recipient), out);
        // The pool paid exactly the whole maxFee for the move: set aside when planned, none of it returned.
        (, uint256 rq) = rc.reserves();
        assertEq(rq, 250_000e6 - out - maxFee);

        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    // ---------------------------------------------------------------- LPs

    /// @dev An LP deposits on Base and withdraws everything on Unichain, which holds less than that. Nothing is bridged
    ///      for it and no fee is taken: Unichain pays what it holds, Base pays the rest to the same LP, and the two
    ///      payouts add up exactly to the LP's share.
    function test_e2e_depositBase_withdrawUnichain() public {
        _seedPool(HALF_B, HALF_Q, HALF_B, HALF_Q);
        address lp2 = makeAddr("lp2");
        _deposit(0, lp2, 60e18, 150_000e6);
        _pump();
        // The pool holds 100 gETH for 5e15 shares; 60 gETH more is worth 3e15.
        uint256 shares = rc.sharesOf(lp2);
        assertEq(shares, 3e15);
        assertEq(rc.custodyOf(0, Asset.Base), 110e18);

        // casting to 'uint128' is safe because the shares are 3e15
        // forge-lint: disable-next-line(unsafe-typecast)
        _withdraw(1, lp2, uint128(shares), 60e18, 150_000e6);
        _pump();

        // Unichain paid all it held, Base the rest.
        assertEq(ch[1].gEth.balanceOf(lp2), HALF_B);
        assertEq(ch[1].usdc.balanceOf(lp2), HALF_Q);
        assertEq(ch[0].gEth.balanceOf(lp2), 60e18 - HALF_B);
        assertEq(ch[0].usdc.balanceOf(lp2), 150_000e6 - HALF_Q);
        assertEq(rc.sharesOf(lp2), 0);
        uint64 first = rc.withdrawalOf(1, 1);
        assertEq(rc.lpPayoutOf(first).state, Operations.LP_PAID);
        assertEq(rc.lpPayoutOf(first).chain, 1);
        assertEq(rc.lpPayoutOf(first + 1).state, Operations.LP_PAID);
        assertEq(rc.lpPayoutOf(first + 1).chain, 0);
        // No move, no CCTP fee, nothing owed.
        assertEq(movesSeen.length, 0);
        assertEq(cctpFees, 0);
        for (uint8 c; c < 2; ++c) {
            assertEq(rc.deficitOf(c, Asset.Base) + rc.deficitOf(c, Asset.Quote), 0);
        }
        assertEq(rc.totalShares(), rc.sharesOf(lp) + rc.MINIMUM_LIQUIDITY());

        _assertQuietAndSound();
    }

    /// @dev The only LP withdraws everything on Unichain, which holds half the pool. Unichain pays its half and Base
    ///      the other, with nothing bridged: the LP gets exactly its share across the two chains, no fee is taken, and
    ///      the books still add up.
    function test_e2e_lastLpWithdrawsOnOtherChain_paidInFull() public {
        _seedPool(HALF_B, HALF_Q, HALF_B, HALF_Q);
        uint256 shares = rc.sharesOf(lp);
        (uint256 rb, uint256 rq) = rc.reserves();
        uint256 total = rc.totalShares();
        // casting to 'uint128' is safe because the shares are 5e15 less the locked minimum
        // forge-lint: disable-next-line(unsafe-typecast)
        _withdraw(1, lp, uint128(shares), 0, 0);
        _pump();

        uint64 first = rc.withdrawalOf(1, 1);
        assertEq(rc.lpPayoutOf(first).state, Operations.LP_PAID, "withdrawal never paid");
        assertEq(rc.lpPayoutOf(first + 1).state, Operations.LP_PAID, "remainder never paid");
        assertEq(ch[0].gEth.balanceOf(lp) + ch[1].gEth.balanceOf(lp), FullMath.mulDiv(rb, shares, total));
        assertEq(ch[0].usdc.balanceOf(lp) + ch[1].usdc.balanceOf(lp), FullMath.mulDiv(rq, shares, total));
        assertEq(ch[1].gEth.balanceOf(lp), HALF_B);
        assertEq(ch[1].usdc.balanceOf(lp), HALF_Q);
        assertEq(movesSeen.length, 0);
        assertEq(cctpFees, 0);
        _assertQuietAndSound();
    }

    /// @dev A gETH teleport out of Unichain is planned and then delayed on its way; meanwhile a batch fills a buy on
    ///      Unichain against the same gETH, because the clearing contract takes it off Unichain's books only when the
    ///      burn is reported. The burn lands first, then the fill, and the fill is paid out of a resting sell's
    ///      reserved input. That sell must still be refundable in full: no order's input is ever spent on another.
    function test_e2e_teleportAndFillNeverSpendAPendingInput() public {
        _seedPool(25e18, 62_500e6, 75e18, 187_500e6);
        uint40 deadline = uint40(vm.getBlockTimestamp() + 3000);
        (uint64 restingSell,) = _sell(1, 20e18, 1_000_000e6, deadline);
        _pump();
        assertEq(rc.orderOf(1, restingSell).state, Book.RESTING);

        // Base cannot pay this buy: after four batches it waits on, a tick plans 50 gETH out of Unichain. That
        // teleport is delayed.
        _failNextDelivery(1);
        _buy(0, 100_000e6, 0, 0);
        while (movesSeen.length == 0) {
            _round();
        }
        assertEq(movesSeen[0].from, 1);
        assertEq(movesSeen[0].amount, 50e18);
        // A buy on Unichain now clears with it in the next batch; its settlement is delayed too.
        _failNextDelivery(1);
        _buy(1, 150_000e6, 0, 0);
        _pump();

        GemelHook uni = ch[1].hook;
        assertGe(uni.custody(Asset.Base), uni.owed(Asset.Base), "a pending order's gETH was paid to another");
        vm.warp(uni.reclaimAt(restingSell));
        _reclaim(1, restingSell);
        _pump();
        assertEq(_status(1, restingSell), STATUS_RECLAIMED);
        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    /// @dev A buy and a sell cross on Base, which holds little USDC, and their settlement is lost. The buyer
    ///      reclaims; the clearing contract undoes the buy, and Base owes the USDC its sell can no longer get from the
    ///      buy. When the settlement is sent again before any inventory reaches Base, the sell must not be paid out of
    ///      another order's input: a limit buy resting on Base must still be refundable in full.
    function test_e2e_reclaimedCrossNeverSpendsAnotherOrdersInput() public {
        _seedPool(1e18, 2500e6, 99e18, 247_500e6);
        uint40 deadline = uint40(vm.getBlockTimestamp() + 3000);
        (uint64 resting,) = _buy(0, 3000e6, 100e18, deadline);
        _pump();
        assertEq(rc.orderOf(0, resting).state, Book.RESTING);

        // The settlement to Base is lost, and so are the first sends of the moves that would refill Base (both
        // leave from Unichain): Base holds no more USDC when the settlement is sent again.
        _failNextDelivery(0);
        _failNextDelivery(1);
        _failNextDelivery(1);
        (uint64 sellId,) = _sell(0, 2e18, 0, 0);
        (uint64 buyId,) = _buy(0, 5000e6, 0, 0);
        _rounds(2);
        assertGe(dropped, 1);
        assertEq(rc.orderOf(0, sellId).state, Book.SETTLING);

        // Before the settlement is sent again, the buyer's reclaim window opens and it takes its USDC back.
        vm.warp(ch[0].hook.reclaimAt(buyId));
        _reclaim(0, buyId);
        // Until the settlement has been sent again, and right after it lands.
        while (settleCalls.length < 2) {
            _round();
        }
        GemelHook base = ch[0].hook;
        assertGe(base.custody(Asset.Quote), base.owed(Asset.Quote), "a pending order's USDC was paid to another");
        _pump();
        vm.warp(base.reclaimAt(resting));
        _reclaim(0, resting);
        _pump();
        assertEq(_status(0, resting), STATUS_RECLAIMED);
        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    // ---------------------------------------------------------------- limit orders

    /// @dev A limit buy that does not cross rests, and Cron1 goes off while it does. When a sell on Unichain comes, the
    ///      clearing it starts takes the resting buy along, and both fill in that batch at one price.
    function test_e2e_limitOrderRestsThenFills() public {
        _seedPool(HALF_B, HALF_Q, HALF_B, HALF_Q);
        uint40 deadline = uint40(vm.getBlockTimestamp() + 600);
        (uint64 buyId, address buyer) = _buy(0, 2400e6, 1e18, deadline);
        _pump();

        assertEq(batches, 1);
        assertEq(batchFilled[1], 0);
        assertEq(rc.orderOf(0, buyId).state, Book.RESTING);
        assertEq(rc.restingCount(), 1);
        assertEq(_status(0, buyId), STATUS_PENDING);
        assertFalse(_cronOn());

        // A while later, still before the deadline.
        _rounds(20);
        assertEq(rc.orderOf(0, buyId).state, Book.RESTING);
        (uint64 sellId, address seller) = _sell(1, 8e18, 0, 0);
        _pump();

        assertEq(batches, 2);
        uint64 batch = lastBatch;
        assertEq(batchFilled[batch], 2);
        SettleCall[] memory s = _settlesOf(batch);
        assertEq(s.length, 2);
        assertEq(s[0].priceX96, s[1].priceX96);
        assertEq(_status(0, buyId), STATUS_FILLED);
        assertEq(_status(1, sellId), STATUS_FILLED);
        uint256 bought = ch[0].gEth.balanceOf(buyer);
        assertGe(bought, 1e18);
        assertApproxEqRel(FullMath.mulDiv(bought, batchPrice[batch], Q96), 2400e6, 1e9);
        assertApproxEqRel(ch[1].usdc.balanceOf(seller), FullMath.mulDiv(8e18, batchPrice[batch], Q96), 1e9);

        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    // ---------------------------------------------------------------- lost callbacks

    /// @dev The settlement to Base is lost. Ten blocks later the clearing contract sends it again, rebuilt from its
    ///      books, and the buy is paid once.
    function test_lostSettlement_resendDelivers() public {
        _seedPool(HALF_B, HALF_Q, HALF_B, HALF_Q);
        _failNextDelivery(0);
        (uint64 id, address recipient) = _buy(0, 2500e6, 0, 0);
        _pump();

        assertEq(dropped, 1);
        assertEq(settleCalls.length, 2);
        SettleCall memory first = settleCalls[0];
        SettleCall memory again = settleCalls[1];
        assertTrue(first.dropped);
        assertFalse(again.dropped);
        assertEq(again.settleId, first.settleId);
        assertEq(again.batchId, first.batchId);
        assertEq(again.priceX96, first.priceX96);
        assertEq(again.items, 1);
        assertEq(again.atBlock, first.atBlock + rc.ACK_TIMEOUT_BLOCKS());

        assertEq(_status(0, id), STATUS_FILLED);
        assertEq(ch[0].gEth.balanceOf(recipient), rc.settledOut(0, id));
        assertEq(rc.outboxOf(Outbox.SETTLE, first.settleId).kind, 0);

        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    /// @dev Every send of the settlement to Base is lost, so it goes Stuck and Cron1 stops. Once the reclaim window
    ///      opens the trader takes the USDC back on Base; the clearing contract undoes the fill at the batch price,
    ///      which puts the reserves back exactly, and closes the Stuck settlement its only order has left.
    function test_lostSettlement_reclaimAndReverse() public {
        _seedPool(HALF_B, HALF_Q, HALF_B, HALF_Q);
        (uint256 rb0, uint256 rq0) = rc.reserves();
        for (uint256 i; i <= rc.MAX_RESENDS(); ++i) {
            _failNextDelivery(0);
        }
        (uint64 id, address recipient) = _buy(0, 2500e6, 0, 0);
        _pump();

        assertEq(dropped, 1 + rc.MAX_RESENDS());
        assertEq(stuckCallbacks, 1);
        uint64 settleId = settleCalls[0].settleId;
        assertEq(rc.outboxOf(Outbox.SETTLE, settleId).attempts & Outbox.STUCK, Outbox.STUCK);
        assertEq(rc.outboxLive(), 0);
        assertFalse(_cronOn());
        assertEq(rc.orderOf(0, id).state, Book.SETTLING);
        assertEq(_status(0, id), STATUS_PENDING);
        (uint256 rb, uint256 rq) = rc.reserves();
        assertLt(rb, rb0);

        vm.warp(ch[0].hook.reclaimAt(id));
        _reclaim(0, id);
        _pump();

        assertEq(_status(0, id), STATUS_RECLAIMED);
        assertEq(rc.orderOf(0, id).state, Book.REVERSED);
        assertEq(ch[0].usdc.balanceOf(recipient), 2500e6);
        assertEq(ch[0].gEth.balanceOf(recipient), 0);
        (rb, rq) = rc.reserves();
        assertEq(rb, rb0);
        assertEq(rq, rq0);

        // The reclaim resolved the settlement's only order, so it closed the Stuck settlement: nothing is left to
        // send again, and nothing holds back an LP's exit.
        assertEq(rc.outboxOf(Outbox.SETTLE, settleId).kind, 0);
        assertEq(settleCalls.length, 1 + rc.MAX_RESENDS());

        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    // ---------------------------------------------------------------- batch window

    /// @dev The same orders, sent at once, clear at the same price whether a batch waits one block or seven; the
    ///      longer window only clears them six blocks later.
    function test_e2e_batchBlocks7_samePricesSlower() public {
        _seedPool(HALF_B, HALF_Q, HALF_B, HALF_Q);
        uint256 startBlock = vm.getBlockNumber();
        uint256 startTime = vm.getBlockTimestamp();
        uint256 snap = vm.snapshotState();

        (uint256 price1, uint256 wait1, uint256[] memory fills1) = _sameBurst();
        assertEq(wait1, 1);

        vm.revertToState(snap);
        vm.roll(startBlock);
        vm.warp(startTime);
        rc.setBatchBlocks(7);
        (uint256 price7, uint256 wait7, uint256[] memory fills7) = _sameBurst();

        assertEq(wait7, 7);
        assertEq(price7, price1);
        assertEq(fills7.length, fills1.length);
        for (uint256 i; i < fills1.length; ++i) {
            assertEq(fills7[i], fills1[i]);
        }
    }

    /// @dev Four orders across both chains in one block, cleared and settled: the batch price, how many blocks the
    ///      batch waited, and each order's fill.
    function _sameBurst() internal returns (uint256 price, uint256 waited, uint256[] memory fills) {
        uint40 deadline = uint40(vm.getBlockTimestamp() + 600);
        _buy(0, 2000e6, 0, 0);
        _sell(0, 0.5e18, 1000e6, deadline);
        _sell(1, 1e18, 0, 0);
        _buy(1, 1000e6, 0, 0);
        uint256 arrival = vm.getBlockNumber();
        _pump();
        assertEq(batches, 1);
        assertEq(batchFilled[lastBatch], 4);
        price = batchPrice[lastBatch];
        waited = batchBlock[lastBatch] - arrival;
        fills = new uint256[](orders.length);
        for (uint256 i; i < orders.length; ++i) {
            fills[i] = rc.settledOut(orders[i].chain, orders[i].id);
            assertGt(fills[i], 0);
        }
        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    // ---------------------------------------------------------------- helpers

    /// @dev Timestamp of the first settlement request on `chain` that carried a fill of a nonzero batch.
    function _fillTime(uint8 chain) internal view returns (uint256) {
        for (uint256 i; i < settleCalls.length; ++i) {
            SettleCall storage s = settleCalls[i];
            if (s.chain == chain && s.batchId != 0 && s.items != 0) {
                return s.atTime;
            }
        }
        return type(uint256).max;
    }
}

/// @notice The clearing contract alone, driven by its hooks' logs, with its books set directly where a scenario needs
///         a state the loop takes long to reach.
contract LoopRcStateTest is LoopHarness {
    function setUp() public {
        _deployLoop(true);
    }

    /// @dev The largest settlement a clearing sends, delivered on its first send: fourteen fills on Base (four resting
    ///      limit orders and ten queued), every recipient fresh so each payout creates a token balance. Its gas limit
    ///      is 300k + 110k per item; the hook gets what Lasna's callback path leaves of it, (limit - 176k) * 63/64. It
    ///      must apply every item.
    function test_fullSizeSettle_fourteenFreshFills_firstSend() public {
        GemelClearingHarness h = GemelClearingHarness(payable(address(rc)));
        _seedPool(50e18, 125_000e6, 50e18, 125_000e6);
        uint40 deadline = uint40(vm.getBlockTimestamp() + 600);
        uint64[4] memory resting;
        (resting[0],) = _buy(0, 100e6, 0.01e18, deadline);
        (resting[1],) = _buy(0, 100e6, 0.01e18, deadline);
        (resting[2],) = _sell(0, 0.05e18, 50e6, deadline);
        (resting[3],) = _sell(0, 0.05e18, 50e6, deadline);
        _reactOrigins();
        for (uint256 i; i < 4; ++i) {
            h.rest(0, resting[i]);
        }
        // A tick passes their queue entries, as the clearing that rested them would have.
        _round();
        assertEq(rc.restingCount(), 4);
        for (uint256 i; i < 10; ++i) {
            if (i % 2 == 0) _buy(0, 100e6, 0, 0);
            else _sell(0, 0.05e18, 0, 0);
        }
        uint256 settlesBefore = settleCalls.length;
        _round();

        assertEq(settleCalls.length, settlesBefore + 1, "one settlement for the batch");
        SettleCall memory sc = settleCalls[settlesBefore];
        assertFalse(sc.dropped);
        assertEq(sc.items, rc.MAX_ITEMS_PER_CALLBACK());
        assertEq(lastSettleItems, 14);
        assertEq(lastSettleLimit, 300_000 + 110_000 * 14);
        assertEq(lastSettleBudget, (lastSettleLimit - CALLBACK_OVERHEAD) * 63 / 64);
        assertEq(deliveryFailures, 0);
        (bool applied, uint8 filled,, uint8 skipped) = ch[0].hook.settlements(sc.settleId);
        assertTrue(applied);
        assertEq(filled, 14);
        assertEq(skipped, 0);
        for (uint256 i; i < orders.length; ++i) {
            assertEq(_status(orders[i].chain, orders[i].id), STATUS_FILLED);
        }
        emit log_named_uint("14-item settle: gas limit", lastSettleLimit);
        emit log_named_uint("14-item settle: receiver budget", lastSettleBudget);
        emit log_named_uint("14-item settle: delivery gas (proxy and hook, fresh tx)", lastSettleGas);
        assertLt(lastSettleGas, lastSettleBudget);

        _pump();
        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    /// @dev LP payouts are paid however many sit behind one that waits. The oldest payout here waits on a debt nothing
    ///      can repay yet (Base owes gETH; Unichain keeps its gETH for a need of its own); five later refunds on
    ///      Unichain, which owes nothing, must all be paid. Each payout's `payLp` is acknowledged as soon as it is sent.
    function test_payoutsBehindAWaitingOne_allPaid() public {
        GemelClearingHarness h = GemelClearingHarness(payable(address(rc)));
        _depositLog(0, 1, lp, 50e18, 125_000e6);
        _depositLog(1, 1, lp, 50e18, 125_000e6);
        for (uint256 i; i < 8; ++i) {
            _tick();
        }
        assertGt(rc.sharesOf(lp), 0);
        h.seedPool(49e18, 250_000e6, 0, 125_000e6, 50e18, 125_000e6);
        h.setDeficit(0, Asset.Base, 1e18);
        h.setShortfall(1, Asset.Base, 1000e18);

        // The oldest payout: a deposit on Base with more gETH than the pool takes; its refund waits on Base's debt.
        _depositLog(0, 2, makeAddr("lp2"), 2e18, 1000e6);
        // Five deposits on Unichain with more USDC than the pool takes, each refunded there.
        for (uint64 id = 2; id <= 6; ++id) {
            _depositLog(1, id, makeAddr("lp3"), 0.1e18, 1000e6);
        }
        for (uint256 i; i < 60; ++i) {
            uint64[] memory sent = _tick();
            for (uint256 j; j < sent.length; ++j) {
                _lpPaidLog(1, sent[j]);
            }
        }
        assertEq(rc.lpPayoutOf(1).state, Operations.LP_QUEUED);
        for (uint64 id = 2; id <= 6; ++id) {
            assertEq(rc.lpPayoutOf(id).state, Operations.LP_PAID, "a payout behind a waiting one is never sent");
        }
    }

    /// @dev One Cron1 tick, no callback delivered: returns the op ids of the `payLp` callbacks it asked for.
    function _tick() internal returns (uint64[] memory ops) {
        _reactOrigins();
        uint256 n = vm.getBlockNumber();
        vm.roll(n + 1);
        vm.warp(vm.getBlockTimestamp() + 1);
        if (_cronOn()) _react(_cronLog(n));
        ISystemContract.CallbackConfiguration_V_1_0[] memory q = sys.drain();
        ops = new uint64[](q.length);
        uint256 k;
        for (uint256 i; i < q.length; ++i) {
            if (bytes4(q[i].payload) != IGemelHook.payLp.selector) continue;
            (, uint64 opId) = abi.decode(_args(q[i].payload), (address, uint64));
            ops[k++] = opId;
        }
        assembly ("memory-safe") {
            mstore(ops, k)
        }
    }

    function _depositLog(uint8 c, uint64 id, address who, uint128 b, uint128 q) internal {
        IReactive.LogRecord memory l = _hookLog(c, IGemelHook.LiquidityDeposited.selector, id, uint160(who));
        l.data = abi.encode(b, q);
        _react(l);
    }

    function _lpPaidLog(uint8 c, uint64 opId) internal {
        Operations.LpOp memory op = rc.lpPayoutOf(opId);
        IReactive.LogRecord memory l = _hookLog(c, IGemelHook.LpPaid.selector, opId, uint160(op.lp));
        l.data = abi.encode(op.baseAmount, op.quoteAmount);
        _react(l);
    }

    function _hookLog(uint8 c, bytes32 topic0, uint256 topic1, uint256 topic2)
        internal
        view
        returns (IReactive.LogRecord memory l)
    {
        l.chainId = _chainIdOf(c);
        l.contractAddress = address(ch[c].hook);
        l.topic0 = uint256(topic0);
        l.topic1 = topic1;
        l.topic2 = topic2;
        l.blockNumber = vm.getBlockNumber();
        l.txHash = uint256(keccak256(abi.encode(c, topic0, topic1, vm.getBlockNumber())));
    }
}
