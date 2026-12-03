// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";

import {GemelHook} from "../../src/hook/GemelHook.sol";
import {IGemelClearing} from "../../src/interfaces/IGemelClearing.sol";
import {LpOps} from "../../src/clearing/LpOps.sol";
import {LoopHarness} from "../utils/LoopHarness.sol";

/// @notice The pre-launch self-audit's exploits (F2, F4), run end to end through the real hooks and the clearing
///         contract, now failing. F1 (the public gETH faucet) is covered by `GemelTokenTest.test_noPublicMint`.
contract AuditRegressions is LoopHarness {
    // The live-like seed the audit used: chain 0 0.006 gETH / 9.8 USDC, chain 1 0.0064 gETH / 10.453 USDC.
    uint128 internal constant B0 = 0.006e18;
    uint128 internal constant Q0 = 9_800_000;
    uint128 internal constant B1 = 0.0064e18;
    uint128 internal constant Q1 = 10_453_333;

    function setUp() public {
        _deployLoop(false);
    }

    /// @dev A funded trader on chain `c` tries to swap `amountIn` naming `recipient`; the hook must refuse it.
    function _swapToUnpayable(uint8 c, bool isBuy, uint128 amountIn, address recipient) internal {
        GemelChain memory chain = ch[c];
        address trader = _fresh("trader");
        if (isBuy) {
            // The refused trader keeps the USDC: it still counts toward what was funded.
            usdcFunded += amountIn;
            _fund(chain, trader, 0, amountIn);
        } else {
            _fund(chain, trader, amountIn, 0);
        }
        _expectHookRevert(
            chain, IHooks.beforeSwap.selector, abi.encodeWithSelector(GemelHook.UnpayableRecipient.selector)
        );
        _swapExactIn(chain, trader, isBuy, amountIn, _hookData(recipient, 0, 0));
    }

    // ------------------------------------------------------------------ F2 (R46)

    /// @dev F2: a sell paid to the USDC contract (which FiatToken blacklists) could never be paid; paired with a
    ///      crossing buy it forced reserve debt and paused the pool. Now it is refused at placement, as is one paid
    ///      to the gETH contract or to an address USDC blacklists. The crossing buy alone then trades normally.
    function test_F2_unpayableRecipientRefusedAtPlacement() public {
        _seedPool(B0, Q0, B1, Q1);
        ch[0].usdc.blacklist(address(ch[0].usdc));
        (uint256 rb, uint256 rq) = rc.reserves();
        uint128 s = uint128(rb * 16 / 10);
        uint128 b = uint128(uint256(s) * rq / rb);

        _collect();
        _swapToUnpayable(0, false, s, address(ch[0].usdc));
        _swapToUnpayable(0, false, s, address(ch[0].gEth));
        address listed = makeAddr("blacklisted");
        ch[0].usdc.blacklist(listed);
        _swapToUnpayable(0, true, b, listed);
        _collect();

        _buy(0, uint128(b), 0, 0);
        _pump();
        (uint256 debtB, uint256 debtQ) = rc.reserveDebt();
        assertEq(debtB + debtQ, 0);
        assertFalse(rc.paused());
        _assertQuietAndSound();
    }

    /// @dev The token contracts are refused as recipients on their own, with nothing blacklisted anywhere.
    function test_F2_tokenContractsRefusedWithoutBlacklist() public {
        _seedPool(1e18, 2000e6, 1e18, 2000e6);
        assertFalse(ch[0].usdc.isBlacklisted(address(ch[0].usdc)));
        _collect();
        _swapToUnpayable(0, false, 0.01e18, address(ch[0].usdc));
        _swapToUnpayable(0, true, 20e6, address(ch[0].gEth));
        _swapToUnpayable(1, false, 0.01e18, address(ch[1].usdc));
        _swapToUnpayable(1, true, 20e6, address(ch[1].gEth));
        _collect();
        _pump();
        _assertQuietAndSound();
    }

    /// @dev A withdraw request is refused when the requester, the address its payout goes to, is blacklisted.
    function test_F2_blacklistedRequesterRefused() public {
        _seedPool(1e18, 2000e6, 1e18, 2000e6);
        ch[0].usdc.blacklist(lp);
        uint64 next = ch[0].hook.nextWithdrawId();
        vm.prank(lp);
        vm.expectRevert(GemelHook.UnpayableRecipient.selector);
        ch[0].hook.requestWithdraw(1e6, 0, 0);
        assertEq(ch[0].hook.nextWithdrawId(), next);
    }

    /// @dev An LP deposit is refused when the depositor, the address its payouts go to, is blacklisted by USDC.
    function test_F2_blacklistedDepositorRefused() public {
        address listed = makeAddr("blacklisted-lp");
        ch[0].usdc.blacklist(listed);
        ch[0].gEth.ownerMint(listed, 1e18);
        vm.startPrank(listed);
        ch[0].gEth.approve(address(ch[0].hook), type(uint256).max);
        vm.expectRevert(GemelHook.UnpayableRecipient.selector);
        ch[0].hook.deposit(1e18, 0);
        vm.stopPrank();
    }

    /// @dev A USDC without `isBlacklisted` (the call reverts, or answers nothing) blocks nobody: orders still place.
    function test_F2_nonFiatTokenUsdcStillPlaces() public {
        _seedPool(1e18, 2000e6, 1e18, 2000e6);
        vm.mockCallRevert(address(ch[0].usdc), abi.encodeWithSignature("isBlacklisted(address)"), "");
        _sell(0, 0.01e18, 0, 0);
        vm.clearMockedCalls();
        vm.mockCall(address(ch[0].usdc), abi.encodeWithSignature("isBlacklisted(address)"), "");
        _sell(0, 0.01e18, 0, 0);
        vm.clearMockedCalls();
        _pump();
        _assertQuietAndSound();
    }

    // ------------------------------------------------------------------ F4 (R47)

    /// @dev F4: an LP holding the smallest deposit's shares sent 40 one-share withdraw requests while a settlement
    ///      was open; each became a dust payout and a real LP's exit waited behind all of them (50 ticks). Now only
    ///      one request per LP may wait, so the other 39 are refused on arrival (reason 4), and the waiting one is
    ///      refused as dust (reason 3) when its turn comes: no dust payout, and the real exit waits at most one
    ///      LP hold.
    function test_F4_oneShareExitSpamNoLongerStarvesARealExit() public {
        _seedPool(1e18, 2000e6, 1e18, 2000e6);
        address griefer = makeAddr("griefer");
        _deposit(0, griefer, 1e15, 2e6);
        _pump();
        uint256 gShares = rc.sharesOf(griefer);
        assertGt(gShares, 100);

        _failNextDelivery(0);
        _buy(0, 100e6, 0, 0);
        _reactOrigins();
        _rounds(2);
        assertGt(rc.outboxLive(), 0, "a settlement should be open");

        uint64 first = ch[0].hook.nextWithdrawId();
        for (uint256 i; i < 40; ++i) {
            _withdraw(0, griefer, 1, 0, 0);
        }
        uint256 lpShares = rc.sharesOf(lp);
        _withdraw(0, lp, uint128(lpShares / 2), 0, 0);
        _reactOrigins();
        uint64 realId = ch[0].hook.nextWithdrawId() - 1;
        for (uint64 id = first + 1; id < realId; ++id) {
            assertEq(rc.withdrawalOf(0, id), type(uint64).max, "a second waiting request was not refused");
        }

        uint256 ticks;
        while (rc.withdrawalOf(0, realId) == type(uint64).max - 1) {
            require(ticks < 1000, "real exit never valued");
            _round();
            ++ticks;
        }
        _pump();
        assertEq(rc.withdrawalOf(0, first), type(uint64).max, "the one-share request was not refused as dust");
        assertEq(rc.sharesOf(griefer), gShares);
        assertLt(ticks, 20, "the real exit waited behind the spam");
        emit log_named_uint("ticks before the real exit was valued (was 50)", ticks);
        _assertQuietAndSound();
    }
}
