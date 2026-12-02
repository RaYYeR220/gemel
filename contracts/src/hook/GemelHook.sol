// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {BaseAsyncSwap} from "@openzeppelin/uniswap-hooks/base/BaseAsyncSwap.sol";
import {BaseHook} from "@openzeppelin/uniswap-hooks/base/BaseHook.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {SafeCast} from "@uniswap/v4-core/src/libraries/SafeCast.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {AbstractCallback} from "@reactive/src/base/AbstractCallback.sol";
import {IPayable} from "@reactive/src/interfaces/IPayable.sol";

import {Asset, Fill} from "../GemelTypes.sol";
import {IGemelHook} from "../interfaces/IGemelHook.sol";
import {GemelToken} from "../token/GemelToken.sol";

/// @title Gemel hook
/// @notice The Uniswap v4 hook behind the single gETH/USDC Gemel pool on each chain. It never prices a
///         swap: it takes the exact input as ERC-6909 claims held inside the PoolManager, records an order
///         and emits `OrderPlaced`. The clearing contract on Reactive clears the orders from both chains at
///         one price and calls back into this hook to pay them out.
/// @dev The pool has no native liquidity; the AMM inventory lives in the hook's claims. Swaps must be
///      exact-input and carry `abi.encode(address recipient, uint128 minOut, uint40 deadline)` as hook data.
contract GemelHook is BaseAsyncSwap, AbstractCallback, Ownable, IGemelHook {
    using SafeCast for uint256;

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
    /// @dev Three ABI words: recipient, minOut, deadline.
    uint256 internal constant HOOK_DATA_LENGTH = 96;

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

    bool internal _poolInitialized;
    mapping(uint64 orderId => Order) internal _orders;

    error WrongPool();
    error NoNativeLiquidity();
    error ExactOutputNotSupported();
    error MissingHookData();
    error BadRecipient();
    error BadDeadline();
    error BadTokens();
    error ZeroAddress();
    error RemoteHookAlreadySet();
    error NotYetSupported();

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

    // ------------------------------------------------------------------ views

    function orders(uint64 orderId) external view returns (Order memory) {
        return _orders[orderId];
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
        return poolManager.balanceOf(address(this), currencyFor(a).toId());
    }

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
    ///      order. Hook data is validated before any claim is minted.
    function _beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata hookData)
        internal
        override
        returns (bytes4 selector, BeforeSwapDelta delta, uint24 lpFeeOverride)
    {
        // BaseAsyncSwap would hand exact-output swaps to the AMM; this pool has none.
        if (params.amountSpecified >= 0) revert ExactOutputNotSupported();
        (address recipient, uint128 minOut, uint40 deadline) = _decodeHookData(hookData);

        (selector, delta, lpFeeOverride) = super._beforeSwap(sender, key, params, hookData);

        Currency input = params.zeroForOne ? key.currency0 : key.currency1;
        // casting to 'uint256' is safe because amountSpecified is negative here
        // forge-lint: disable-next-line(unsafe-typecast)
        uint128 amountIn = uint256(-params.amountSpecified).toUint128();
        _recordOrder(recipient, Currency.unwrap(input) == address(usdc), amountIn, minOut, deadline);
    }

    function _decodeHookData(bytes calldata hookData)
        internal
        view
        returns (address recipient, uint128 minOut, uint40 deadline)
    {
        if (hookData.length != HOOK_DATA_LENGTH) revert MissingHookData();
        (recipient, minOut, deadline) = abi.decode(hookData, (address, uint128, uint40));
        if (recipient == address(0)) revert BadRecipient();
        if (deadline != 0 && (deadline <= block.timestamp || deadline > block.timestamp + LIMIT_MAX_TTL)) {
            revert BadDeadline();
        }
    }

    function _recordOrder(address recipient, bool isBuy, uint128 amountIn, uint128 minOut, uint40 deadline) internal {
        uint64 orderId = nextOrderId++;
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

    // ------------------------------------------------------------------ clearing callbacks

    // Settlement, LP payouts and inventory moves are not accepted by this version of the hook.

    function settle(address, uint64, uint64, uint256, Fill[] calldata) external pure {
        revert NotYetSupported();
    }

    function payLp(address, uint64, address, uint128, uint128) external pure {
        revert NotYetSupported();
    }

    function teleportOut(address, uint64, uint128) external pure {
        revert NotYetSupported();
    }

    function teleportIn(address, uint64, uint128) external pure {
        revert NotYetSupported();
    }

    function bridgeUsdcOut(address, uint64, uint128, uint128) external pure {
        revert NotYetSupported();
    }

    function absorbUsdc(address, uint64) external pure {
        revert NotYetSupported();
    }
}
