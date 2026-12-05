// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";

import {GemelToken} from "../src/token/GemelToken.sol";
import {Networks} from "./Networks.sol";

/// @title Deploy a control pool
/// @notice A plain Uniswap v4 gETH/USDC pool with no hook: fee 3000, tick spacing 60, full-range liquidity. It holds
///         half of Gemel's reserves, so two of them (one per chain) hold the same depth Gemel pools into one.
///         Run it on Base Sepolia and on Unichain Sepolia.
/// @dev Env: `GEMEL_DEPLOYER_KEY` (the gETH owner and the LP), `GEMEL_GETH` (this chain's gETH), `CONTROL_SQRT_PRICE_X96`
///      (the initial price, from the clearing contract's mid), `CONTROL_RESERVE_BASE` and `CONTROL_RESERVE_QUOTE` (Gemel's
///      total reserves in raw units: L = sqrt((base/2) * (quote/2))), `CONTROL_MODIFY_LIQUIDITY_TEST` (Uniswap's
///      router). Writes `deployments/control/<chainId>.json`.
contract DeployControl is Script {
    using PoolIdLibrary for PoolKey;

    int24 internal constant MIN_TICK = -887220;
    int24 internal constant MAX_TICK = 887220;
    uint24 internal constant FEE = 3000;
    int24 internal constant TICK_SPACING = 60;

    /// @dev Integer square root, rounded down.
    function _sqrt(uint256 x) internal pure returns (uint256 z) {
        if (x == 0) return 0;
        z = x;
        uint256 y = (x + 1) / 2;
        while (y < z) {
            z = y;
            y = (x / y + y) / 2;
        }
    }

    function run() external {
        Networks.Chain memory net = Networks.hookChain(block.chainid);
        uint256 key = vm.envUint("GEMEL_DEPLOYER_KEY");
        address lp = vm.addr(key);
        GemelToken gEth = GemelToken(vm.envAddress("GEMEL_GETH"));
        uint160 sqrtPriceX96 = uint160(vm.envUint("CONTROL_SQRT_PRICE_X96"));
        uint256 liquidity =
            _sqrt((vm.envUint("CONTROL_RESERVE_BASE") / 2) * (vm.envUint("CONTROL_RESERVE_QUOTE") / 2));
        PoolModifyLiquidityTest router = PoolModifyLiquidityTest(payable(vm.envAddress("CONTROL_MODIFY_LIQUIDITY_TEST")));
        IPoolManager manager = IPoolManager(net.poolManager);

        (address c0, address c1) = net.usdc < address(gEth) ? (net.usdc, address(gEth)) : (address(gEth), net.usdc);
        PoolKey memory poolKey = PoolKey({
            currency0: Currency.wrap(c0),
            currency1: Currency.wrap(c1),
            fee: FEE,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(0))
        });

        // Half the base reserve, with a little headroom for rounding at the price.
        uint256 gEthNeeded = vm.envUint("CONTROL_RESERVE_BASE") / 2 * 101 / 100;

        vm.startBroadcast(key);
        manager.initialize(poolKey, sqrtPriceX96);
        uint256 held = gEth.balanceOf(lp);
        if (held < gEthNeeded) gEth.ownerMint(lp, gEthNeeded - held);
        IERC20(address(gEth)).approve(address(router), type(uint256).max);
        IERC20(net.usdc).approve(address(router), type(uint256).max);
        // casting to 'int256' is safe because the liquidity is the root of two token amounts, far below 2^255
        // forge-lint: disable-next-line(unsafe-typecast)
        router.modifyLiquidity(
            poolKey,
            ModifyLiquidityParams({tickLower: MIN_TICK, tickUpper: MAX_TICK, liquidityDelta: int256(liquidity), salt: 0}),
            ""
        );
        vm.stopBroadcast();

        _record(poolKey, net.usdc, address(gEth), address(router), liquidity, sqrtPriceX96);

        console.log("pool id", vm.toString(PoolId.unwrap(poolKey.toId())));
        console.log("liquidity", liquidity);
    }

    function _record(
        PoolKey memory poolKey,
        address usdc,
        address gEth,
        address router,
        uint256 liquidity,
        uint160 sqrtPriceX96
    ) internal {
        string memory poolKeyJson = string.concat(
            '{"currency0":"',
            vm.toString(Currency.unwrap(poolKey.currency0)),
            '","currency1":"',
            vm.toString(Currency.unwrap(poolKey.currency1)),
            '","fee":',
            vm.toString(uint256(FEE)),
            ',"tickSpacing":',
            vm.toString(uint256(uint24(TICK_SPACING))),
            ',"hooks":"',
            vm.toString(address(0)),
            '"}'
        );
        string memory json = string.concat(
            '{"chainId":',
            vm.toString(block.chainid),
            ',"gEth":"',
            vm.toString(gEth),
            '","usdc":"',
            vm.toString(usdc),
            '","modifyLiquidityRouter":"',
            vm.toString(router),
            '","poolKey":',
            poolKeyJson,
            ',"poolId":"',
            vm.toString(PoolId.unwrap(poolKey.toId())),
            '","liquidity":"',
            vm.toString(liquidity)
        );
        json = string.concat(
            json, '","sqrtPriceX96":"', vm.toString(uint256(sqrtPriceX96)), '","deployBlock":', vm.toString(block.number), "}"
        );
        vm.writeJson(json, string.concat("deployments/control/", vm.toString(block.chainid), ".json"));
    }
}
