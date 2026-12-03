// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {BaseAsyncSwap} from "@openzeppelin/uniswap-hooks/base/BaseAsyncSwap.sol";
import {BaseHook} from "@openzeppelin/uniswap-hooks/base/BaseHook.sol";
import {CurrencySettler} from "@openzeppelin/uniswap-hooks/utils/CurrencySettler.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {SafeCast} from "@uniswap/v4-core/src/libraries/SafeCast.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {AbstractCallback} from "@reactive/src/base/AbstractCallback.sol";
import {IPayable} from "@reactive/src/interfaces/IPayable.sol";

import {Asset, Fill, MIN_LP_BASE, MIN_LP_QUOTE, MoveFailure, SkipReason} from "../GemelTypes.sol";
import {IGemelHook} from "../interfaces/IGemelHook.sol";
import {GemelToken} from "../token/GemelToken.sol";

/// @notice The CCTP v2 TokenMessenger entrypoint used to send USDC to the other chain.
interface ITokenMessengerV2 {
    function depositForBurnWithHook(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData
    ) external;
}

/// @title Gemel hook
/// @notice The Uniswap v4 hook behind the single gETH/USDC Gemel pool on each chain. It never prices a
///         swap: it takes the exact input as ERC-6909 claims held inside the PoolManager, records an order
///         and emits `OrderPlaced`. The clearing contract on Reactive clears the orders from both chains at
///         one price and calls back into this hook to pay them out, pay LPs and move inventory between chains.
/// @dev The pool has no native liquidity; the AMM inventory lives in the hook's claims. Swaps must be
///      exact-input and carry `abi.encode(address recipient, uint128 minOut, uint40 deadline)` as hook data.
///      Every callback is idempotent by its id and keeps a receipt, so a resend only repeats the acknowledgement.
///      The inputs of pending orders are reserved (`owed`): inventory moves and LP payouts only ever use the
///      custody above them, so every pending order can always be refunded or reclaimed.
///      A bad item or an aborted move never reverts a callback. What still can: a deploy misconfiguration (gETH
///      bound to another hook, a wrong proxy or clearing address), a token that refuses every transfer (a
///      paused USDC) and a delivery starved of gas. The clearing contract then resends the same id, and flags it
///      Stuck after its last try.
contract GemelHook is BaseAsyncSwap, AbstractCallback, Ownable, Pausable, IUnlockCallback, IGemelHook {
    using SafeCast for uint256;
    using SafeERC20 for IERC20;
    using CurrencySettler for Currency;

    /// @notice One swap waiting for the next clearing.
    /// @dev `isBuy` means the trader paid USDC (quote) and receives gETH (base). `deadline` 0 is a market
    ///      order; otherwise it is a limit order that may rest until `deadline`.
    ///      Packed into two slots: recipient, isBuy, deadline, placedAt, status | amountIn, minOut.
    struct Order {
        address recipient;
        bool isBuy;
        uint40 deadline;
        uint40 placedAt;
        uint8 status;
        uint128 amountIn;
        uint128 minOut;
    }

    /// @notice What a settlement did, so a resend of the same settle id is acknowledged without paying twice.
    struct SettleReceipt {
        bool applied;
        uint8 filled;
        uint8 refunded;
        uint8 skipped;
    }

    /// @notice What an LP payout paid.
    struct LpReceipt {
        bool paid;
        address lp;
        uint128 baseAmount;
        uint128 quoteAmount;
    }

    /// @notice A closed inventory move (teleport, CCTP burn or USDC absorb): how it ended and the amount it
    ///         moved, which is 0 when it was aborted.
    struct MoveReceipt {
        bool done;
        MoveFailure failure;
        uint128 amount;
    }

    /// @dev What one PoolManager unlock does with the hook's claims, for both assets at once.
    enum CustodyAction {
        // Burn claims and send the tokens to a recipient.
        Pay,
        // Move the hook's own tokens into the PoolManager as claims.
        Absorb,
        // Burn claims and send the tokens to the hook itself, to burn or bridge them.
        TakeToSelf
    }

    uint8 public constant STATUS_NONE = 0;
    uint8 public constant STATUS_PENDING = 1;
    uint8 public constant STATUS_FILLED = 2;
    uint8 public constant STATUS_REFUNDED = 3;
    uint8 public constant STATUS_RECLAIMED = 4;

    /// @notice The pool is fee-less and priced off-pool; tick spacing is irrelevant and pinned to 1.
    uint24 public constant POOL_FEE = 0;
    int24 public constant POOL_TICK_SPACING = 1;
    /// @notice Longest a limit order may rest, in seconds.
    uint256 public constant LIMIT_MAX_TTL = 3600;
    /// @notice Smallest buy (0.1 USDC) and smallest sell (0.0001 gETH). Dust would only crowd the clearing
    ///         contract's bounded queue.
    uint256 public constant MIN_BUY_IN = 0.1e6;
    uint256 public constant MIN_SELL_IN = 1e14;
    /// @notice Smallest nonzero leg of an LP deposit: 0.001 gETH and 1 USDC. Each deposit is work for the
    ///         clearing contract, and a dust one would only be refunded.
    uint256 public constant MIN_DEPOSIT_BASE = MIN_LP_BASE;
    uint256 public constant MIN_DEPOSIT_QUOTE = MIN_LP_QUOTE;
    /// @notice `reclaim` opens at `max(placedAt + RECLAIM_DELAY, deadline) + RECLAIM_GRACE`. The clearing
    ///         contract stops filling an order well before that, so a reclaim never races a fill.
    uint256 public constant RECLAIM_DELAY = 300;
    uint256 public constant RECLAIM_GRACE = 120;
    /// @notice CCTP v2 finality threshold for a Fast Transfer.
    uint32 public constant CCTP_MIN_FINALITY = 1000;
    /// @notice Hook data asking Circle's Forwarding Service to complete the mint on the destination chain.
    bytes public constant FORWARD_HOOK = hex"636374702d666f72776172640000000000000000000000000000000000000000";
    /// @dev Three ABI words: recipient, minOut, deadline.
    uint256 internal constant HOOK_DATA_LENGTH = 96;
    /// @dev Below this much gas after a failed payout, the payout most likely ran out of gas rather than being
    ///      refused, so the whole settlement reverts instead of recording a skip.
    uint256 internal constant ITEM_GAS_FLOOR = 30_000;

    /// @notice Base asset (18 decimals).
    GemelToken public immutable gEth;
    /// @notice Quote asset (6 decimals).
    IERC20 public immutable usdc;
    /// @notice CCTP v2 TokenMessenger used to move USDC to the other chain.
    address public immutable tokenMessenger;
    /// @notice CCTP domain of the other chain.
    uint32 public immutable remoteDomain;

    Currency internal immutable _currency0;
    Currency internal immutable _currency1;

    /// @notice The Gemel hook on the other chain, the CCTP mint recipient for USDC sent there. Set once.
    address public remoteHook;
    /// @notice Id the next order will get. Ids start at 1; 0 means none.
    uint64 public nextOrderId = 1;
    /// @notice Id the next deposit will get, from 1.
    uint64 public nextDepositId = 1;
    /// @notice Id the next withdraw request will get, from 1.
    uint64 public nextWithdrawId = 1;
    /// @notice Newest batch settled here. Both chains show the same batch and price.
    uint64 public lastBatchId;
    bool internal _poolInitialized;
    /// @notice Clearing price of `lastBatchId`: raw USDC units per raw gETH unit, times 2**96.
    uint256 public lastPriceX96;
    /// @dev Inputs of pending orders, per input asset (indexed by `Asset`), in one slot.
    uint128[2] internal _owed;

    mapping(uint64 orderId => Order) internal _orders;
    mapping(uint64 settleId => SettleReceipt) public settlements;
    mapping(uint64 opId => LpReceipt) public lpPayouts;
    mapping(uint64 teleportId => MoveReceipt) public teleportsOut;
    mapping(uint64 teleportId => MoveReceipt) public teleportsIn;
    mapping(uint64 bridgeId => MoveReceipt) public usdcBridgesOut;
    mapping(uint64 bridgeId => MoveReceipt) public usdcAbsorbs;

    error WrongPool();
    error NoNativeLiquidity();
    error ExactOutputNotSupported();
    error MissingHookData();
    error BadRecipient();
    error BadDeadline();
    error BadTokens();
    error ZeroAddress();
    error RemoteHookAlreadySet();
    error OrderTooSmall();
    error NotPending();
    error TooEarly();
    error ZeroDeposit();
    error DepositTooSmall();
    error UnpayableRecipient();
    error ZeroShares();
    error TooManyFills();
    error OutOfGasForItem();

    event RemoteHookSet(address remoteHook);

    constructor(
        IPoolManager pm,
        address callbackProxy,
        address rc,
        GemelToken gEth_,
        IERC20 usdc_,
        address tokenMessenger_,
        uint32 remoteDomain_,
        address owner_
    ) BaseHook(pm) AbstractCallback(IPayable(payable(callbackProxy)), rc) Ownable(owner_) {
        if (address(gEth_) == address(0) || address(usdc_) == address(0) || address(gEth_) == address(usdc_)) {
            revert BadTokens();
        }
        if (tokenMessenger_ == address(0)) revert ZeroAddress();
        gEth = gEth_;
        usdc = usdc_;
        tokenMessenger = tokenMessenger_;
        remoteDomain = remoteDomain_;

        // v4 orders currencies by address; base/quote semantics never depend on that order.
        bool gEthFirst = address(gEth_) < address(usdc_);
        _currency0 = Currency.wrap(gEthFirst ? address(gEth_) : address(usdc_));
        _currency1 = Currency.wrap(gEthFirst ? address(usdc_) : address(gEth_));
    }

    // ------------------------------------------------------------------ admin

    /// @notice Bind the Gemel hook on the other chain. Owner only, once.
    function setRemoteHook(address remoteHook_) external onlyOwner {
        if (remoteHook != address(0)) revert RemoteHookAlreadySet();
        if (remoteHook_ == address(0)) revert ZeroAddress();
        remoteHook = remoteHook_;
        emit RemoteHookSet(remoteHook_);
    }

    /// @notice Stop new swaps and deposits. Reclaims, withdraw requests and callbacks keep working.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Pay what the hook owes the callback proxy for delivered callbacks, out of the hook's ETH.
    ///         Anyone may trigger it; fund the hook with a plain ETH transfer.
    function coverDebt() external {
        _coverDebt();
    }

    // ------------------------------------------------------------------ views

    function orders(uint64 orderId) external view returns (Order memory) {
        return _orders[orderId];
    }

    /// @notice When `reclaim` opens for an order: `max(placedAt + 300, deadline) + 120`.
    function reclaimAt(uint64 orderId) external view returns (uint256) {
        return _reclaimAt(_orders[orderId]);
    }

    /// @notice The one pool this hook serves.
    function poolKey() public view returns (PoolKey memory) {
        return PoolKey({
            currency0: _currency0,
            currency1: _currency1,
            fee: POOL_FEE,
            tickSpacing: POOL_TICK_SPACING,
            hooks: IHooks(address(this))
        });
    }

    function currencyFor(Asset a) public view returns (Currency) {
        return Currency.wrap(a == Asset.Base ? address(gEth) : address(usdc));
    }

    /// @notice The hook's ERC-6909 claim balance for `a`: pending order inputs plus pool inventory.
    function custody(Asset a) external view returns (uint256) {
        return _custody(a);
    }

    /// @notice The inputs of all pending orders paid in `a`: custody reserved for their refunds.
    function owed(Asset a) external view returns (uint256) {
        return _owed[uint8(a)];
    }

    // ------------------------------------------------------------------ traders and LPs

    // From here to the v4 hook section, external calls go only to the PoolManager, gETH, USDC and the CCTP
    // messenger. None of them calls back into the hook except through `unlockCallback`, and the PoolManager
    // refuses a nested unlock, so no custody can move while another move is in flight. Each callback item makes
    // its own payout on purpose, so one bad recipient cannot sink the batch, and the one revert in that loop is
    // deliberate: a delivery starved of gas must fail as a whole. `unlock` returns nothing we use.
    // forge-lint: disable-start(reentrancy-events, reentrancy-no-eth, calls-loop, unused-return, boolean-cst, require-revert-in-loop)

    /// @notice Return an order's input to its recipient once the clearing contract can no longer fill it.
    ///         Anyone may call it; the input always goes to the order's recipient.
    function reclaim(uint64 orderId) external {
        Order storage o = _orders[orderId];
        if (o.status != STATUS_PENDING) revert NotPending();
        if (block.timestamp < _reclaimAt(o)) revert TooEarly();
        o.status = STATUS_RECLAIMED;
        _owed[uint8(_inputAsset(o.isBuy))] -= o.amountIn;
        (uint256 baseAmount, uint256 quoteAmount) = _legs(!o.isBuy, o.amountIn);
        _payOut(o.recipient, baseAmount, quoteAmount);
        emit OrderReclaimed(orderId);
    }

    /// @notice Add liquidity on this chain; one side may be zero. The tokens become pool inventory at once,
    ///         and the clearing contract on Reactive mints the shares once the deposit has matured.
    function deposit(uint128 baseAmount, uint128 quoteAmount) external whenNotPaused {
        if (baseAmount == 0 && quoteAmount == 0) revert ZeroDeposit();
        if ((baseAmount != 0 && baseAmount < MIN_DEPOSIT_BASE) || (quoteAmount != 0 && quoteAmount < MIN_DEPOSIT_QUOTE))
        {
            revert DepositTooSmall();
        }
        // LP payouts go to the depositor; USDC would refuse to pay a blacklisted one.
        if (_blacklisted(msg.sender)) revert UnpayableRecipient();
        uint64 depositId = nextDepositId++;
        if (baseAmount > 0) IERC20(address(gEth)).safeTransferFrom(msg.sender, address(this), baseAmount);
        if (quoteAmount > 0) usdc.safeTransferFrom(msg.sender, address(this), quoteAmount);
        _absorb(baseAmount, quoteAmount);
        emit LiquidityDeposited(depositId, msg.sender, baseAmount, quoteAmount);
    }

    /// @notice Ask to redeem `shares` for both assets on this chain, at no less than the given minimums.
    ///         Shares live on Reactive, so this only records the request; the payout arrives as `LpPaid`.
    function requestWithdraw(uint128 shares, uint128 minBase, uint128 minQuote) external {
        if (shares == 0) revert ZeroShares();
        // The payout goes to the requester; USDC would refuse to pay a blacklisted one.
        if (_blacklisted(msg.sender)) revert UnpayableRecipient();
        uint64 withdrawId = nextWithdrawId++;
        emit WithdrawRequested(withdrawId, msg.sender, shares, minBase, minQuote);
    }

    // ------------------------------------------------------------------ clearing callbacks

    /// @notice Pay out one batch's fills and refunds on this chain. Each item stands alone: one that cannot be
    ///         paid is skipped with `FillSkipped` and its order stays Pending, while the rest go through.
    function settle(address rc, uint64 settleId, uint64 batchId, uint256 priceX96, Fill[] calldata fills)
        external
        onlyServiceProvider
        onlyCallbackSender(rc)
    {
        SettleReceipt memory receipt = settlements[settleId];
        if (receipt.applied) {
            emit SettlementApplied(settleId, receipt.filled, receipt.refunded, receipt.skipped);
            return;
        }
        if (fills.length > type(uint8).max) revert TooManyFills();
        settlements[settleId].applied = true;

        receipt.applied = true;
        bool[] memory funded = _planFills(fills);
        for (uint256 i; i < fills.length; ++i) {
            Fill calldata fill = fills[i];
            (bool paid, SkipReason reason) = _applyFill(fill, funded[i]);
            if (!paid) {
                ++receipt.skipped;
                emit FillSkipped(fill.orderId, settleId, uint8(reason));
            } else if (fill.refund) {
                ++receipt.refunded;
            } else {
                ++receipt.filled;
            }
        }
        settlements[settleId] = receipt;

        // A late resend of an older batch never rolls the shown price back.
        if (batchId >= lastBatchId) {
            lastBatchId = batchId;
            lastPriceX96 = priceX96;
        }
        emit SettlementApplied(settleId, receipt.filled, receipt.refunded, receipt.skipped);
    }

    /// @notice Pay an LP: a withdrawal, or the unused part of a deposit. A payout that fails, or that either
    ///         leg of the free custody cannot cover, emits `LpPayFailed` and leaves the op open for a resend.
    function payLp(address rc, uint64 opId, address lp, uint128 baseAmount, uint128 quoteAmount)
        external
        onlyServiceProvider
        onlyCallbackSender(rc)
    {
        LpReceipt memory receipt = lpPayouts[opId];
        if (receipt.paid) {
            emit LpPaid(opId, receipt.lp, receipt.baseAmount, receipt.quoteAmount);
            return;
        }
        if (baseAmount > _free(Asset.Base) || quoteAmount > _free(Asset.Quote)) {
            emit LpPayFailed(opId);
            return;
        }
        lpPayouts[opId] = LpReceipt({paid: true, lp: lp, baseAmount: baseAmount, quoteAmount: quoteAmount});
        try poolManager.unlock(_payCall(lp, baseAmount, quoteAmount)) {
            emit LpPaid(opId, lp, baseAmount, quoteAmount);
        } catch {
            delete lpPayouts[opId];
            emit LpPayFailed(opId);
        }
    }

    /// @notice Send gETH inventory to the other chain: burn it here; `teleportIn` mints it there. Only free
    ///         custody may go; if it cannot cover the amount, nothing moves and `TeleportFailed` closes the id, so
    ///         the clearing contract re-plans the move under a new one.
    function teleportOut(address rc, uint64 teleportId, uint128 amount)
        external
        onlyServiceProvider
        onlyCallbackSender(rc)
    {
        MoveReceipt memory receipt = teleportsOut[teleportId];
        if (receipt.done) {
            if (receipt.failure == MoveFailure.None) emit TeleportedOut(teleportId, receipt.amount);
            else emit TeleportFailed(teleportId, uint8(receipt.failure));
            return;
        }
        if (_free(Asset.Base) < amount) {
            teleportsOut[teleportId] = MoveReceipt({done: true, failure: MoveFailure.InsufficientCustody, amount: 0});
            emit TeleportFailed(teleportId, uint8(MoveFailure.InsufficientCustody));
            return;
        }
        teleportsOut[teleportId] = MoveReceipt({done: true, failure: MoveFailure.None, amount: amount});
        _takeToSelf(amount, 0);
        gEth.burn(address(this), amount);
        emit TeleportedOut(teleportId, amount);
    }

    /// @notice Receive gETH inventory burned on the other chain.
    function teleportIn(address rc, uint64 teleportId, uint128 amount)
        external
        onlyServiceProvider
        onlyCallbackSender(rc)
    {
        MoveReceipt memory receipt = teleportsIn[teleportId];
        if (receipt.done) {
            emit TeleportedIn(teleportId, receipt.amount);
            return;
        }
        teleportsIn[teleportId] = MoveReceipt({done: true, failure: MoveFailure.None, amount: amount});
        gEth.mint(address(this), amount);
        _absorb(amount, 0);
        emit TeleportedIn(teleportId, amount);
    }

    /// @notice Send USDC inventory to the other chain's hook over CCTP v2 (Fast Transfer, forwarded mint).
    ///         When the remote hook is unbound, free custody cannot cover the amount or the messenger refuses the
    ///         burn, custody is left as it was and `BridgeFailed` closes the id, so the clearing contract
    ///         re-plans the move under a new one.
    function bridgeUsdcOut(address rc, uint64 bridgeId, uint128 amount, uint128 maxFee)
        external
        onlyServiceProvider
        onlyCallbackSender(rc)
    {
        MoveReceipt memory receipt = usdcBridgesOut[bridgeId];
        if (receipt.done) {
            if (receipt.failure == MoveFailure.None) emit UsdcBridgedOut(bridgeId, receipt.amount);
            else emit BridgeFailed(bridgeId, uint8(receipt.failure));
            return;
        }
        address remote = remoteHook;
        if (remote == address(0)) {
            _bridgeFailed(bridgeId, MoveFailure.NoRemoteHook);
            return;
        }
        if (_free(Asset.Quote) < amount) {
            _bridgeFailed(bridgeId, MoveFailure.InsufficientCustody);
            return;
        }

        usdcBridgesOut[bridgeId] = MoveReceipt({done: true, failure: MoveFailure.None, amount: amount});
        _takeToSelf(0, amount);
        usdc.forceApprove(tokenMessenger, amount);
        try ITokenMessengerV2(tokenMessenger)
            .depositForBurnWithHook(
                amount,
                remoteDomain,
                bytes32(uint256(uint160(remote))),
                address(usdc),
                bytes32(0),
                maxFee,
                CCTP_MIN_FINALITY,
                FORWARD_HOOK
            ) {
            emit UsdcBridgedOut(bridgeId, amount);
        } catch {
            usdc.forceApprove(tokenMessenger, 0);
            _absorb(0, amount);
            _bridgeFailed(bridgeId, MoveFailure.MessengerReverted);
        }
    }

    /// @notice Bring USDC that CCTP minted to this hook into custody: the whole ERC-20 balance, which may be
    ///         zero. `UsdcAbsorbed` is the amount the clearing contract credits.
    function absorbUsdc(address rc, uint64 bridgeId) external onlyServiceProvider onlyCallbackSender(rc) {
        MoveReceipt memory receipt = usdcAbsorbs[bridgeId];
        if (receipt.done) {
            emit UsdcAbsorbed(bridgeId, receipt.amount);
            return;
        }
        uint128 amount = usdc.balanceOf(address(this)).toUint128();
        usdcAbsorbs[bridgeId] = MoveReceipt({done: true, failure: MoveFailure.None, amount: amount});
        _absorb(0, amount);
        emit UsdcAbsorbed(bridgeId, amount);
    }

    // ------------------------------------------------------------------ custody

    /// @notice Moves custody inside a PoolManager unlock. Every action nets the hook's deltas to zero.
    /// @dev Data is `(CustodyAction, address to, uint256 baseAmount, uint256 quoteAmount)`; only `Pay` uses `to`.
    function unlockCallback(bytes calldata data) external onlyPoolManager returns (bytes memory) {
        (CustodyAction action, address to, uint256 baseAmount, uint256 quoteAmount) =
            abi.decode(data, (CustodyAction, address, uint256, uint256));
        _move(currencyFor(Asset.Base), action, to, baseAmount);
        _move(currencyFor(Asset.Quote), action, to, quoteAmount);
        return "";
    }

    function _move(Currency currency, CustodyAction action, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (action == CustodyAction.Absorb) {
            currency.settle(poolManager, address(this), amount, false);
            currency.take(poolManager, address(this), amount, true);
        } else {
            currency.settle(poolManager, address(this), amount, true);
            currency.take(poolManager, action == CustodyAction.Pay ? to : address(this), amount, false);
        }
    }

    /// @dev Closes a bridge id as aborted; a resend repeats `BridgeFailed` with the same reason.
    function _bridgeFailed(uint64 bridgeId, MoveFailure reason) internal {
        usdcBridgesOut[bridgeId] = MoveReceipt({done: true, failure: reason, amount: 0});
        emit BridgeFailed(bridgeId, uint8(reason));
    }

    /// @dev Burns claims and sends the tokens to `to`.
    function _payOut(address to, uint256 baseAmount, uint256 quoteAmount) internal {
        poolManager.unlock(_payCall(to, baseAmount, quoteAmount));
    }

    /// @dev Moves the hook's own tokens into custody as claims.
    function _absorb(uint256 baseAmount, uint256 quoteAmount) internal {
        if (baseAmount == 0 && quoteAmount == 0) return;
        poolManager.unlock(abi.encode(CustodyAction.Absorb, address(0), baseAmount, quoteAmount));
    }

    /// @dev Burns claims and sends the tokens to the hook.
    function _takeToSelf(uint256 baseAmount, uint256 quoteAmount) internal {
        poolManager.unlock(abi.encode(CustodyAction.TakeToSelf, address(0), baseAmount, quoteAmount));
    }

    function _payCall(address to, uint256 baseAmount, uint256 quoteAmount) internal pure returns (bytes memory) {
        return abi.encode(CustodyAction.Pay, to, baseAmount, quoteAmount);
    }

    /// @dev Chooses the fills this settlement pays. A fill may only use free custody plus the inputs of the
    ///      other fills paid in this same call, the batch's own counterparties; any other pending order's input
    ///      stays untouched. Refunds return the order's own escrow and need no budget.
    ///      Every pending fill that meets its limit is counted first; while an asset's payouts exceed its
    ///      budget, the last fill paying that asset is dropped together with its input. All drops happen before
    ///      any payout, so no dropped order's input is ever spent.
    function _planFills(Fill[] calldata fills) internal view returns (bool[] memory funded) {
        uint256 n = fills.length;
        funded = new bool[](n);
        uint64[] memory ids = new uint64[](n);
        uint256[2] memory budget = [_free(Asset.Base), _free(Asset.Quote)];
        uint256[2] memory spend;
        for (uint256 i; i < n; ++i) {
            Fill calldata fill = fills[i];
            uint64 orderId = fill.orderId;
            ids[i] = orderId;
            if (fill.refund || _seenBefore(ids, i)) continue;
            Order storage o = _orders[orderId];
            if (o.status != STATUS_PENDING || fill.amountOut < o.minOut) continue;
            funded[i] = true;
            budget[uint8(_inputAsset(o.isBuy))] += o.amountIn;
            spend[uint8(_outputAsset(o.isBuy))] += fill.amountOut;
        }

        // Check gETH (0), then USDC (1); a drop sends the check back to gETH.
        uint256 a = 0;
        while (a < 2) {
            if (spend[a] <= budget[a]) {
                ++a;
                continue;
            }
            // Some funded fill pays this asset, or its spend would be zero.
            uint256 j = n;
            do {
                --j;
            } while (!funded[j] || uint8(_outputAsset(_orders[ids[j]].isBuy)) != a);
            Order storage dropped = _orders[ids[j]];
            funded[j] = false;
            spend[a] -= fills[j].amountOut;
            budget[uint8(_inputAsset(dropped.isBuy))] -= dropped.amountIn;
            // Its input no longer funds the other asset either: check both again.
            a = 0;
        }
    }

    /// @dev Whether an earlier item of the same settlement names the same order, so its input counts once.
    function _seenBefore(uint64[] memory ids, uint256 i) internal pure returns (bool) {
        uint64 orderId = ids[i];
        for (uint256 j; j < i; ++j) {
            if (ids[j] == orderId) return true;
        }
        return false;
    }

    /// @dev Pays one settlement item. The order leaves Pending (and its input stops being owed) before the
    ///      payout; if the payout fails, both are put back, so a skipped item never changes the order. A payout
    ///      that fails for lack of gas reverts the whole call instead, so the resend finds nothing recorded.
    function _applyFill(Fill calldata fill, bool funded) internal returns (bool paid, SkipReason reason) {
        Order storage o = _orders[fill.orderId];
        if (o.status != STATUS_PENDING) return (false, SkipReason.NotPending);

        uint256 amount = fill.refund ? o.amountIn : fill.amountOut;
        if (!fill.refund && amount < o.minOut) return (false, SkipReason.BelowMinOut);

        // A buy is paid in gETH and refunded in USDC; a sell the other way round. A fill needs its place in
        // the settlement's budget (`_planFills`); either way the custody itself must hold the amount.
        bool paysBase = o.isBuy != fill.refund;
        if ((!fill.refund && !funded) || _custody(paysBase ? Asset.Base : Asset.Quote) < amount) {
            return (false, SkipReason.InsufficientCustody);
        }

        uint8 input = uint8(_inputAsset(o.isBuy));
        o.status = fill.refund ? STATUS_REFUNDED : STATUS_FILLED;
        _owed[input] -= o.amountIn;
        (uint256 baseAmount, uint256 quoteAmount) = _legs(paysBase, amount);
        try poolManager.unlock(_payCall(o.recipient, baseAmount, quoteAmount)) {
            paid = true;
        } catch {
            if (gasleft() < ITEM_GAS_FLOOR) revert OutOfGasForItem();
            o.status = STATUS_PENDING;
            _owed[input] += o.amountIn;
            reason = SkipReason.PayoutFailed;
        }
    }

    function _legs(bool paysBase, uint256 amount) internal pure returns (uint256 baseAmount, uint256 quoteAmount) {
        return paysBase ? (amount, uint256(0)) : (uint256(0), amount);
    }

    /// @dev A buy pays USDC in, a sell pays gETH in.
    function _inputAsset(bool isBuy) internal pure returns (Asset) {
        return isBuy ? Asset.Quote : Asset.Base;
    }

    /// @dev A filled buy is paid in gETH, a filled sell in USDC.
    function _outputAsset(bool isBuy) internal pure returns (Asset) {
        return isBuy ? Asset.Base : Asset.Quote;
    }

    function _custody(Asset a) internal view returns (uint256) {
        return poolManager.balanceOf(address(this), currencyFor(a).toId());
    }

    /// @dev Custody above what pending orders are owed: all that inventory moves and LP payouts may use.
    ///      Settlement can spend pending inputs on the batch's fills, so this floors at zero.
    function _free(Asset a) internal view returns (uint256) {
        uint256 held = _custody(a);
        uint256 reserved = _owed[uint8(a)];
        return held > reserved ? held - reserved : 0;
    }

    function _reclaimAt(Order storage o) internal view returns (uint256) {
        uint256 earliest = uint256(o.placedAt) + RECLAIM_DELAY;
        return (o.deadline > earliest ? o.deadline : earliest) + RECLAIM_GRACE;
    }

    // forge-lint: disable-end(reentrancy-events, reentrancy-no-eth, calls-loop, unused-return, boolean-cst, require-revert-in-loop)

    // ------------------------------------------------------------------ v4 hook

    /// @dev Async swap intake plus a single-pool guard and a block on native liquidity.
    function getHookPermissions() public pure override returns (Hooks.Permissions memory permissions) {
        permissions = super.getHookPermissions();
        permissions.beforeInitialize = true;
        permissions.beforeAddLiquidity = true;
    }

    /// @dev Only the gETH/USDC key with fee 0, tick spacing 1 and this hook, and only once. Claims are keyed by
    ///      currency alone, so a second pool on this hook could reach the same custody.
    function _beforeInitialize(address, PoolKey calldata key, uint160) internal override returns (bytes4) {
        if (_poolInitialized || PoolId.unwrap(key.toId()) != PoolId.unwrap(poolKey().toId())) revert WrongPool();
        _poolInitialized = true;
        return IHooks.beforeInitialize.selector;
    }

    /// @dev Liquidity is provided through the hook and tracked on Reactive, never as v4 positions.
    function _beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        internal
        pure
        override
        returns (bytes4)
    {
        revert NoNativeLiquidity();
    }

    /// @dev Takes the exact input as claims (via `BaseAsyncSwap`), leaving the AMM untouched, and records the
    ///      order. Hook data and order size are validated before any claim is minted.
    function _beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata hookData)
        internal
        override
        whenNotPaused
        returns (bytes4 selector, BeforeSwapDelta delta, uint24 lpFeeOverride)
    {
        // BaseAsyncSwap would hand exact-output swaps to the AMM; this pool has none.
        if (params.amountSpecified >= 0) revert ExactOutputNotSupported();
        (address recipient, uint128 minOut, uint40 deadline) = _decodeHookData(hookData);

        Currency input = params.zeroForOne ? key.currency0 : key.currency1;
        bool isBuy = Currency.unwrap(input) == address(usdc);
        // casting to 'uint256' is safe because amountSpecified is negative here
        // forge-lint: disable-next-line(unsafe-typecast)
        uint128 amountIn = uint256(-params.amountSpecified).toUint128();
        if (amountIn < (isBuy ? MIN_BUY_IN : MIN_SELL_IN)) revert OrderTooSmall();

        (selector, delta, lpFeeOverride) = super._beforeSwap(sender, key, params, hookData);
        _recordOrder(recipient, isBuy, amountIn, minOut, deadline);
    }

    function _decodeHookData(bytes calldata hookData)
        internal
        view
        returns (address recipient, uint128 minOut, uint40 deadline)
    {
        if (hookData.length != HOOK_DATA_LENGTH) revert MissingHookData();
        (recipient, minOut, deadline) = abi.decode(hookData, (address, uint128, uint40));
        // Tokens sent to the hook or the PoolManager would land outside custody and be lost to the trader.
        if (recipient == address(0) || recipient == address(this) || recipient == address(poolManager)) {
            revert BadRecipient();
        }
        // The recipient takes both the fill and any refund. One the tokens cannot be paid to (a token contract, or
        // an address USDC blacklists, as Circle's FiatToken does its own) would make a fill fail after its input
        // had paid others in the batch, so it is refused here. One blacklisted after placement is not caught.
        if (recipient == address(usdc) || recipient == address(gEth) || _blacklisted(recipient)) {
            revert UnpayableRecipient();
        }
        if (deadline != 0 && (deadline <= block.timestamp || deadline > block.timestamp + LIMIT_MAX_TTL)) {
            revert BadDeadline();
        }
    }

    /// @dev Whether USDC reports `who` blacklisted. A token without `isBlacklisted`, or an answer too short to read,
    ///      counts as no.
    function _blacklisted(address who) internal view returns (bool blacklisted) {
        address token = address(usdc);
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            // isBlacklisted(address)
            mstore(ptr, shl(224, 0xfe575a87))
            mstore(add(ptr, 4), who)
            let ok := staticcall(gas(), token, ptr, 0x24, 0x00, 0x20)
            blacklisted := and(and(ok, gt(returndatasize(), 31)), iszero(iszero(mload(0x00))))
        }
    }

    function _recordOrder(address recipient, bool isBuy, uint128 amountIn, uint128 minOut, uint40 deadline) internal {
        uint64 orderId = nextOrderId++;
        _owed[uint8(_inputAsset(isBuy))] += amountIn;
        // casting to 'uint40' is safe because timestamps fit in 40 bits for the next ~34,000 years
        // forge-lint: disable-next-line(unsafe-typecast)
        uint40 placedAt = uint40(block.timestamp);
        _orders[orderId] = Order({
            recipient: recipient,
            isBuy: isBuy,
            deadline: deadline,
            placedAt: placedAt,
            status: STATUS_PENDING,
            amountIn: amountIn,
            minOut: minOut
        });
        // The only external call before this is the PoolManager minting claims to this hook.
        // forge-lint: disable-next-line(reentrancy-events)
        emit OrderPlaced(orderId, recipient, isBuy, amountIn, minOut, deadline, placedAt);
    }
}
