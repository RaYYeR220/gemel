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

/// @notice The control markets beside Gemel. Each is one plain Uniswap v4 pool per chain (no hook, a single
///         full-range position) on that chain's PoolManager, with tokens of its own so its books never touch Gemel's
///         or another control's, and a perfect cross-chain arbitrageur between its two pools. Several run side by
///         side on the same tape, differing in fee tier and in how their depth is split between the chains.
abstract contract ControlMarket is LoopHarness {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    /// @notice Smallest arbitrage the arbitrageur bothers with: 0.0001 base, the hook's smallest sell.
    uint256 internal constant MIN_ARB_BASE = 1e14;

    /// @notice One control market as configured: fee, tick spacing and each chain's pool funding.
    struct ControlSpec {
        string label;
        uint24 fee;
        int24 spacing;
        uint256[2] base;
        uint256[2] quote;
    }

    struct ControlPool {
        PoolSwapTest swapRouter;
        PoolModifyLiquidityTest lpRouter;
        IPoolManager manager;
        PoolKey key;
        PoolId id;
        uint128 liquidity;
        uint256 depositedBase;
        uint256 depositedQuote;
    }

    struct Control {
        string label;
        uint24 fee;
        int24 spacing;
        ControlPool[2] pools;
        /// @dev Rounds the closed form sized but the pools' rounding made unprofitable, so not traded.
        uint256 arbsUnprofitable;
    }

    Control[] internal ctl;
    address internal ctlTrader;
    address internal ctlLp;
    ControlArbitrageur internal arber;

    /// @dev Every control market, each pool at `sqrtPriceX96` and funded as its spec says (or as much of it as the
    ///      price takes), on the same PoolManagers and routers as the Gemel chains.
    function _deployControls(ControlSpec[] memory specs, uint160 sqrtPriceX96) internal {
        ctlTrader = makeAddr("controlTrader");
        ctlLp = makeAddr("controlLp");
        arber = new ControlArbitrageur();
        for (uint256 v; v < specs.length; ++v) {
            Control storage m = ctl.push();
            m.label = specs[v].label;
            m.fee = specs[v].fee;
            m.spacing = specs[v].spacing;
            for (uint8 c; c < 2; ++c) {
                _deployControlPool(v, c, specs[v].base[c], specs[v].quote[c], sqrtPriceX96);
            }
        }
    }

    function _deployControlPool(uint256 v, uint8 c, uint256 baseAmount, uint256 quoteAmount, uint160 sqrtPriceX96)
        internal
    {
        Control storage m = ctl[v];
        ControlPool storage p = m.pools[c];
        p.manager = ch[c].manager;
        p.swapRouter = ch[c].swapRouter;
        p.lpRouter = ch[c].lpRouter;
        // Base below quote in address order, so base is currency0 as gETH is on the Gemel pools.
        // casting to 'uint160' is safe because a replay runs a handful of controls
        // forge-lint: disable-next-line(unsafe-typecast)
        uint160 tag = uint160(v << 8 | c);
        address baseAt = address((uint160(0x2000) << 144) | tag);
        address quoteAt = address((uint160(0xE000) << 144) | tag);
        deployCodeTo("ControlMarket.sol:ControlToken", abi.encode("Control ETH", "cETH", uint8(18)), baseAt);
        deployCodeTo("ControlMarket.sol:ControlToken", abi.encode("Control USDC", "cUSDC", uint8(6)), quoteAt);
        p.key = PoolKey({
            currency0: Currency.wrap(baseAt),
            currency1: Currency.wrap(quoteAt),
            fee: m.fee,
            tickSpacing: m.spacing,
            hooks: IHooks(address(0))
        });
        p.id = p.key.toId();
        p.manager.initialize(p.key, sqrtPriceX96);
        _fundControlPool(p, ControlToken(baseAt), ControlToken(quoteAt), m.spacing, baseAmount, quoteAmount);
    }

    function _fundControlPool(
        ControlPool storage p,
        ControlToken base,
        ControlToken quote,
        int24 spacing,
        uint256 baseAmount,
        uint256 quoteAmount
    ) internal {
        (uint160 sqrtPriceX96,,,) = p.manager.getSlot0(p.id);
        int24 lo = TickMath.minUsableTick(spacing);
        int24 hi = TickMath.maxUsableTick(spacing);
        uint128 l = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPriceX96, TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), baseAmount, quoteAmount
        );
        base.mint(ctlLp, baseAmount);
        quote.mint(ctlLp, quoteAmount);
        vm.startPrank(ctlLp);
        base.approve(address(p.lpRouter), type(uint256).max);
        quote.approve(address(p.lpRouter), type(uint256).max);
        BalanceDelta d = p.lpRouter.modifyLiquidity(p.key, ModifyLiquidityParams(lo, hi, int256(uint256(l)), 0), "");
        vm.stopPrank();
        p.liquidity = l;
        p.depositedBase = uint256(-int256(d.amount0()));
        p.depositedQuote = uint256(-int256(d.amount1()));

        // The trader and the arbitrageur hold more than they will ever need.
        base.mint(ctlTrader, 1e40);
        quote.mint(ctlTrader, 1e40);
        vm.startPrank(ctlTrader);
        base.approve(address(p.swapRouter), type(uint256).max);
        quote.approve(address(p.swapRouter), type(uint256).max);
        vm.stopPrank();
        base.mint(address(arber), 1e40);
        quote.mint(address(arber), 1e40);
        arber.approve(base, address(p.swapRouter));
        arber.approve(quote, address(p.swapRouter));
    }

    /// @dev The same trade as a tape order, exact input on chain `c`'s pool of control `v`, filled at once.
    function _controlSwap(uint256 v, uint8 c, bool isBuy, uint256 amountIn) internal returns (uint256 amountOut) {
        ControlPool storage p = ctl[v].pools[c];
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

    function _controlPrice(uint256 v, uint8 c) internal view returns (uint160 sqrtPriceX96) {
        ControlPool storage p = ctl[v].pools[c];
        (sqrtPriceX96,,,) = p.manager.getSlot0(p.id);
    }

    /// @dev One arbitrage round across control `v`'s two pools: sized by `ArbMath.arbSize` on each pool's liquidity
    ///      and virtual base reserve, traded when at least `MIN_ARB_BASE` and profitable.
    function _controlArb(uint256 v)
        internal
        returns (bool traded, uint8 cheap, uint256 baseSize, uint256 quoteIn, uint256 quoteOut)
    {
        (cheap, baseSize) = _arbSizeNow(v);
        if (baseSize < MIN_ARB_BASE) return (false, cheap, baseSize, 0, 0);
        ControlPool storage pc = ctl[v].pools[cheap];
        ControlPool storage pr = ctl[v].pools[1 - cheap];
        try arber.arb(pc.swapRouter, pc.key, pr.swapRouter, pr.key, baseSize) returns (uint256 qi, uint256 qo) {
            return (true, cheap, baseSize, qi, qo);
        } catch {
            ++ctl[v].arbsUnprofitable;
            return (false, cheap, baseSize, 0, 0);
        }
    }

    /// @dev The cheaper pool of control `v` and the arbitrage size between its two pools as they stand.
    function _arbSizeNow(uint256 v) internal view returns (uint8 cheap, uint256 baseSize) {
        uint160 p0 = _controlPrice(v, 0);
        uint160 p1 = _controlPrice(v, 1);
        if (p0 == p1) return (0, 0);
        cheap = p0 < p1 ? 0 : 1;
        (uint256 lc, uint256 xc) = _curve(v, cheap, cheap == 0 ? p0 : p1);
        (uint256 lr, uint256 xr) = _curve(v, 1 - cheap, cheap == 0 ? p1 : p0);
        baseSize = ArbMath.arbSize(lc, xc, lr, xr, ctl[v].fee);
    }

    /// @dev Liquidity and virtual base reserve of chain `c`'s pool of control `v` at its price.
    function _curve(uint256 v, uint8 c, uint160 sqrtPriceX96) internal view returns (uint256 l, uint256 x) {
        ControlPool storage p = ctl[v].pools[c];
        l = p.manager.getLiquidity(p.id);
        x = ArbMath.virtualBase(l, sqrtPriceX96);
    }

    /// @dev The control LP takes its whole position out of chain `c`'s pool of control `v`, fees included.
    function _controlExit(uint256 v, uint8 c) internal returns (uint256 baseOut, uint256 quoteOut) {
        ControlPool storage p = ctl[v].pools[c];
        int24 lo = TickMath.minUsableTick(ctl[v].spacing);
        int24 hi = TickMath.maxUsableTick(ctl[v].spacing);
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
