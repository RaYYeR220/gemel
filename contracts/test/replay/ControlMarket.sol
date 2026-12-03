// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {LiquidityAmounts} from "@uniswap/v4-periphery/src/libraries/LiquidityAmounts.sol";

import {LoopHarness} from "../utils/LoopHarness.sol";
import {ArbMath} from "./ArbMath.sol";

/// @notice A plain token for the control pools, open mint, any decimals.
contract ControlToken is ERC20 {
    uint8 private immutable _decimals;

    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice A cross-chain arbitrageur holding inventory on both chains: buys base on the cheaper pool, sells the
///         same base into the richer one, both legs at once. A round that would not earn is undone.
contract ControlArbitrageur {
    error NotProfitable(uint256 quoteIn, uint256 quoteOut);

    uint160 internal constant MIN_PRICE_LIMIT = TickMath.MIN_SQRT_PRICE + 1;
    uint160 internal constant MAX_PRICE_LIMIT = TickMath.MAX_SQRT_PRICE - 1;

    function approve(ERC20 token, address spender) external {
        token.approve(spender, type(uint256).max);
    }

    /// @dev Base is currency0 on both pools: buying it is one-for-zero, exact output; selling it zero-for-one,
    ///      exact input.
    function arb(
        PoolSwapTest buyRouter,
        PoolKey calldata buyKey,
        PoolSwapTest sellRouter,
        PoolKey calldata sellKey,
        uint256 baseSize
    ) external returns (uint256 quoteIn, uint256 quoteOut) {
        PoolSwapTest.TestSettings memory s = PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false});
        BalanceDelta b = buyRouter.swap(buyKey, SwapParams(false, int256(baseSize), MAX_PRICE_LIMIT), s, "");
        require(uint256(int256(b.amount0())) == baseSize, "partial buy");
        quoteIn = uint256(-int256(b.amount1()));
        BalanceDelta d = sellRouter.swap(sellKey, SwapParams(true, -int256(baseSize), MIN_PRICE_LIMIT), s, "");
        quoteOut = uint256(int256(d.amount1()));
        if (quoteOut <= quoteIn) revert NotProfitable(quoteIn, quoteOut);
    }
}

/// @notice The control market beside Gemel: one plain Uniswap v4 pool per chain (no hook, 0.30% fee, tick spacing
///         60, a single full-range position), each on that chain's PoolManager with tokens of its own, so its books
///         never touch Gemel's; and a perfect cross-chain arbitrageur between the two.
abstract contract ControlMarket is LoopHarness {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    uint24 internal constant CONTROL_FEE = 3000;
    int24 internal constant CONTROL_SPACING = 60;
    /// @notice Smallest arbitrage the arbitrageur bothers with: 0.0001 base, the hook's smallest sell.
    uint256 internal constant MIN_ARB_BASE = 1e14;

    struct ControlPool {
        IPoolManager manager;
        PoolSwapTest swapRouter;
        PoolModifyLiquidityTest lpRouter;
        ControlToken base;
        ControlToken quote;
        PoolKey key;
        PoolId id;
        uint128 liquidity;
        uint256 depositedBase;
        uint256 depositedQuote;
    }

    ControlPool[2] internal ctl;
    address internal ctlTrader;
    address internal ctlLp;
    ControlArbitrageur internal arber;
    /// @notice Arbitrage rounds the closed form sized but the pools' rounding made unprofitable, so not traded.
    uint256 internal arbsUnprofitable;

    /// @dev Both control pools at `sqrtPriceX96`, each funded with `baseAmount` and `quoteAmount` (or as much of them
    ///      as the price takes), on the same PoolManagers and routers as the Gemel chains.
    function _deployControl(uint256 baseAmount, uint256 quoteAmount, uint160 sqrtPriceX96) internal {
        ctlTrader = makeAddr("controlTrader");
        ctlLp = makeAddr("controlLp");
        arber = new ControlArbitrageur();
        for (uint8 c; c < 2; ++c) {
            _deployControlPool(c, baseAmount, quoteAmount, sqrtPriceX96);
        }
    }

    function _deployControlPool(uint8 c, uint256 baseAmount, uint256 quoteAmount, uint160 sqrtPriceX96) internal {
        ControlPool storage p = ctl[c];
        p.manager = ch[c].manager;
        p.swapRouter = ch[c].swapRouter;
        p.lpRouter = ch[c].lpRouter;
        // Base below quote in address order, so base is currency0 as gETH is on the Gemel pools.
        address baseAt = address((uint160(0x2000) << 144) | c);
        address quoteAt = address((uint160(0xE000) << 144) | c);
        deployCodeTo("ControlMarket.sol:ControlToken", abi.encode("Control ETH", "cETH", uint8(18)), baseAt);
        deployCodeTo("ControlMarket.sol:ControlToken", abi.encode("Control USDC", "cUSDC", uint8(6)), quoteAt);
        p.base = ControlToken(baseAt);
        p.quote = ControlToken(quoteAt);
        p.key = PoolKey({
            currency0: Currency.wrap(baseAt),
            currency1: Currency.wrap(quoteAt),
            fee: CONTROL_FEE,
            tickSpacing: CONTROL_SPACING,
            hooks: IHooks(address(0))
        });
        p.id = p.key.toId();
        p.manager.initialize(p.key, sqrtPriceX96);

        int24 lo = TickMath.minUsableTick(CONTROL_SPACING);
        int24 hi = TickMath.maxUsableTick(CONTROL_SPACING);
        uint128 l = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPriceX96, TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), baseAmount, quoteAmount
        );
        p.base.mint(ctlLp, baseAmount);
        p.quote.mint(ctlLp, quoteAmount);
        vm.startPrank(ctlLp);
        p.base.approve(address(p.lpRouter), type(uint256).max);
        p.quote.approve(address(p.lpRouter), type(uint256).max);
        BalanceDelta d = p.lpRouter.modifyLiquidity(p.key, ModifyLiquidityParams(lo, hi, int256(uint256(l)), 0), "");
        vm.stopPrank();
        p.liquidity = l;
        p.depositedBase = uint256(-int256(d.amount0()));
        p.depositedQuote = uint256(-int256(d.amount1()));

        // The trader and the arbitrageur hold more than they will ever need.
        p.base.mint(ctlTrader, 1e40);
        p.quote.mint(ctlTrader, 1e40);
        vm.startPrank(ctlTrader);
        p.base.approve(address(p.swapRouter), type(uint256).max);
        p.quote.approve(address(p.swapRouter), type(uint256).max);
        vm.stopPrank();
        p.base.mint(address(arber), 1e40);
        p.quote.mint(address(arber), 1e40);
        arber.approve(p.base, address(p.swapRouter));
        arber.approve(p.quote, address(p.swapRouter));
    }

    /// @dev The same trade as a tape order, exact input on chain `c`'s control pool, filled at once.
    function _controlSwap(uint8 c, bool isBuy, uint256 amountIn) internal returns (uint256 amountOut) {
        ControlPool storage p = ctl[c];
        // Base is currency0: a buy pays currency1 (one-for-zero), a sell pays currency0.
        bool zeroForOne = !isBuy;
        SwapParams memory params = SwapParams({
            zeroForOne: zeroForOne,
            amountSpecified: -int256(amountIn),
            sqrtPriceLimitX96: zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT
        });
        vm.prank(ctlTrader);
        BalanceDelta d = p.swapRouter
            .swap(p.key, params, PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), "");
        int128 out = zeroForOne ? d.amount1() : d.amount0();
        amountOut = uint256(int256(out));
    }

    function _controlPrice(uint8 c) internal view returns (uint160 sqrtPriceX96) {
        (sqrtPriceX96,,,) = ctl[c].manager.getSlot0(ctl[c].id);
    }

    /// @dev One arbitrage round across the two control pools: sized by `ArbMath.arbSize` on each pool's liquidity
    ///      and virtual base reserve, traded when at least `MIN_ARB_BASE` and profitable.
    function _controlArb()
        internal
        returns (bool traded, uint8 cheap, uint256 baseSize, uint256 quoteIn, uint256 quoteOut)
    {
        (cheap, baseSize) = _arbSizeNow();
        if (baseSize < MIN_ARB_BASE) return (false, cheap, baseSize, 0, 0);
        ControlPool storage pc = ctl[cheap];
        ControlPool storage pr = ctl[1 - cheap];
        try arber.arb(pc.swapRouter, pc.key, pr.swapRouter, pr.key, baseSize) returns (uint256 qi, uint256 qo) {
            return (true, cheap, baseSize, qi, qo);
        } catch {
            ++arbsUnprofitable;
            return (false, cheap, baseSize, 0, 0);
        }
    }

    /// @dev The cheaper pool and the arbitrage size between the two pools as they stand.
    function _arbSizeNow() internal view returns (uint8 cheap, uint256 baseSize) {
        uint160 p0 = _controlPrice(0);
        uint160 p1 = _controlPrice(1);
        if (p0 == p1) return (0, 0);
        cheap = p0 < p1 ? 0 : 1;
        (uint160 pc, uint160 pr) = cheap == 0 ? (p0, p1) : (p1, p0);
        uint256 lc = ctl[cheap].manager.getLiquidity(ctl[cheap].id);
        uint256 lr = ctl[1 - cheap].manager.getLiquidity(ctl[1 - cheap].id);
        baseSize =
            ArbMath.arbSize(lc, ArbMath.virtualBase(lc, pc), lr, ArbMath.virtualBase(lr, pr), CONTROL_FEE);
    }

    /// @dev The control LP takes its whole position out of chain `c`'s pool, fees included.
    function _controlExit(uint8 c) internal returns (uint256 baseOut, uint256 quoteOut) {
        ControlPool storage p = ctl[c];
        int24 lo = TickMath.minUsableTick(CONTROL_SPACING);
        int24 hi = TickMath.maxUsableTick(CONTROL_SPACING);
        vm.prank(ctlLp);
        BalanceDelta d =
            p.lpRouter.modifyLiquidity(p.key, ModifyLiquidityParams(lo, hi, -int256(uint256(p.liquidity)), 0), "");
        baseOut = uint256(int256(d.amount0()));
        quoteOut = uint256(int256(d.amount1()));
    }

    /// @dev √(quote/base)·2^96 for raw amounts, rounded down.
    function _sqrtPriceX96Of(uint256 base, uint256 quote) internal pure returns (uint160) {
        return uint160(_sqrt(FullMath.mulDiv(quote, 1 << 192, base)));
    }

    function _sqrt(uint256 a) internal pure returns (uint256 z) {
        if (a == 0) return 0;
        z = a;
        uint256 y = a / 2 + 1;
        while (y < z) {
            z = y;
            y = (a / y + y) / 2;
        }
    }
}
